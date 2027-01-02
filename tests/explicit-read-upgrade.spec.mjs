import {test,expect} from '@playwright/test';
import {copyFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve,delimiter} from 'node:path';
import {startApp,stop} from './runtime-app.mjs';

const jar=resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar');
const port=Number(process.env.UPGRADE_TEST_PORT || 18194);
const redis=Number(process.env.UPGRADE_TEST_REDIS_PORT || 18174);

// Use the same H2 as the packaged application. Only touch closed, per-test databases.
function database(info,name='upgrade') {
  const file=info.outputPath(name);
  const url='jdbc:h2:file:'+file+';MODE=PostgreSQL;WRITE_DELAY=0';
  const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:info.outputDir,encoding:'utf8',windowsHide:true});
  const h2=run('jar','tf',jar).split(/\r?\n/).find(name=>/^BOOT-INF\/lib\/h2-.*\.jar$/.test(name));
  run('jar','xf',jar,h2,'BOOT-INF/classes/delivery');
  function sql(statement) {
    const result=run('java','-cp',h2+delimiter+'BOOT-INF/classes','org.h2.tools.Shell','-url',url,'-user','','-password','','-sql',statement);
    expect(result).not.toContain('Error:');
    return result;
  }
  const env={DELIVERY_JDBC_URL:url,DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:''};
  async function boot(request,overrides={}) {
    const app=startApp(port,redis,{...env,...overrides});
    try {
      await expect.poll(async()=>(await request.get('http://127.0.0.1:'+port+'/projects.html').catch(()=>null))?.status(),
        {timeout:30000}).toBe(200);
    } finally {await stop(app);}
  }
  async function rejectUpgrade() {
    const app=startApp(port,redis,env);
    try {
      await expect.poll(()=>app.exitCode,{timeout:30000}).toBe(1);
    } finally {await stop(app);}
  }
  return {file,sql,boot,rejectUpgrade};
}

const legacySchema="runScript from 'classpath:delivery/personal.sql'; runScript from 'classpath:delivery/schema.sql';";
const legacyTasks=`insert into delivery_account(account,salt,password_hash) values('owner','s','h');
    insert into delivery_project(id,name,creator) values('p','project','owner');
    insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,completed,cancellation_reason,viewed_revision)
    values ('open','p','repo',1,2,'prod','owner','owner',false,null,7),
    ('done','p','repo',2,2,'prod','owner','owner',true,null,8),
    ('cancel','p','repo',3,2,'prod','owner','owner',false,'withdrawn',9);
    insert into delivery_task_snapshot values('done',8,'frozen','t');
    insert into delivery_task_event values('cancel',1,'cancel','owner','owner','t');`;
const noHistory="select count(*) from information_schema.tables where lower(table_name)='delivery_flyway_history'";

test('旧库升级清除在办任务自动已读，保留已完成和取消历史，重启不撤销新阅读',async({request},info)=>{
  test.setTimeout(120000);
  const {sql,boot}=database(info);
  const previous=process.env.EXPLICIT_READ_PREVIOUS_JAR;
  if(previous) await boot(request,{MANUAL_TEST_JAR:previous});
  else {
    // A pre-Flyway schema is also available in the current package for offline CI.
    sql(legacySchema);
  }
  sql(legacyTasks+"insert into delivery_member values('p','owner',true);");
  await boot(request,{WORKBENCH_ENABLED:'true'});
  expect(sql(`select count(*) from delivery_member m left join delivery_membership_revision v
    on v.project=m.project and v.account=m.account
    where m.project='p' and m.account='owner' and m.accepted and v.revision is null`)).toMatch(/\n1\r?\n/);
  expect(sql("select viewed_revision from delivery_task where id='open'")).toContain('null');
  expect(sql(`select viewed_revision from delivery_task where id='done' and completed
    and exists(select 1 from delivery_task_snapshot where task='done' and report='frozen')`)).toMatch(/\n8\r?\n/);
  expect(sql(`select viewed_revision from delivery_task where id='cancel' and cancellation_reason='withdrawn'
    and exists(select 1 from delivery_task_event where task='cancel' and action='cancel')`)).toMatch(/\n9\r?\n/);
  sql(`insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,viewed_revision,viewed_by,viewed_at)
    values ('new','p','repo',4,3,'prod','owner','owner',10,'owner','2026-10-01T12:00:00Z')`);
  await boot(request,{WORKBENCH_ENABLED:'false'});
  expect(sql(`select count(*) from "delivery_flyway_history" where "version"='2' and "success"`)).toMatch(/\n1\r?\n/);
  expect(sql("select viewed_revision from delivery_task where id='open'")).toContain('null');
  expect(sql(`select viewed_revision from delivery_task where id='new' and viewed_by='owner'
    and viewed_at='2026-10-01T12:00:00Z' and responsibility_version=0`)).toMatch(/\n10\r?\n/);
});

test('同名列与旧结构不符时拒绝建立基线，修复后可继续已提交的部分 DDL',async({request},info)=>{
  test.setTimeout(60000);
  const {sql,boot,rejectUpgrade}=database(info);
  sql(legacySchema+`
    alter table delivery_task alter column viewed_revision varchar(40);
    alter table delivery_task add column viewed_by varchar(64);`);
  await rejectUpgrade();
  expect(sql(noHistory)).toMatch(/\n0\r?\n/);
  sql('alter table delivery_task alter column viewed_revision integer');
  await boot(request);
  expect(sql('select "version" from "delivery_flyway_history" where "success" order by "installed_rank"')).toMatch(/\n0\r?\n1\r?\n/);
});

test('回填失败保留 Flyway 失败记录，停机恢复备份后重试',async({request},info)=>{
  test.setTimeout(90000);
  const {file,sql,boot,rejectUpgrade}=database(info);
  sql(legacySchema+legacyTasks);
  const backup=info.outputPath('before.mv.db');
  copyFileSync(file+'.mv.db',backup);
  sql('alter table delivery_task add constraint interrupt_read check(viewed_revision is not null)');
  await rejectUpgrade();
  expect(sql(`select count(*) from "delivery_flyway_history" where "version"='1' and not "success"`)).toMatch(/\n1\r?\n/);
  expect(sql("select viewed_revision from delivery_task where id='open'")).toMatch(/\n7\r?\n/);
  copyFileSync(backup,file+'.mv.db');
  await boot(request);
  expect(sql("select viewed_revision from delivery_task where id='open'")).toContain('null');
});

test('单人模式不接管交付基线，空多人库启动后只迁移一次',async({request},info)=>{
  test.setTimeout(90000);
  const {file,sql,boot}=database(info);
  await boot(request,{DELIVERY_JDBC_URL:undefined,SPRING_CONFIG_LOCATION:'optional:classpath:/smoke.properties',
    SPRING_SQL_INIT_MODE:'always',SPRING_DATASOURCE_URL:'jdbc:h2:file:'+file+';WRITE_DELAY=0',
    SPRING_DATASOURCE_USERNAME:'',SPRING_DATASOURCE_PASSWORD:''});
  expect(sql(noHistory)).toMatch(/\n0\r?\n/);
  expect(sql("select count(*) from information_schema.tables where lower(table_name)='manual_version'")).toMatch(/\n1\r?\n/);
  const team=database(info,'team');
  await team.boot(request);
  await team.boot(request);
  expect(team.sql(`select count(*) from "delivery_flyway_history" where "version"='1' and "success"`)).toMatch(/\n1\r?\n/);
});

test('同步失败列归 Flyway 管理，空库与旧库重启保留失败状态',async({request},info)=>{
  test.setTimeout(150000);
  for(const kind of ['empty','old','failed']) {
    const {sql,boot}=database(info,kind);
    if(kind!=='empty') {
      sql(legacySchema+legacyTasks+`
        insert into delivery_member values('p','owner',true);
        insert into delivery_connection(project,account,credential,healthy,generation) values('p','owner','synthetic',false,'g');
        insert into delivery_repository(project,instance,repository_id,path) values('p','local',31,'team/frontend');
        insert into delivery_repository_sync(project,account,instance,repository_id,generation) values('p','owner','local',31,'g');`);
      if(kind==='failed') sql(`alter table delivery_repository_sync add column if not exists sync_failed boolean default false not null;
        update delivery_repository_sync set sync_failed=true`);
    }
    await boot(request);
    await boot(request);
    expect(sql(`select count(*) from "delivery_flyway_history" where "script"='R__repository_sync_failure.sql' and "success"`)).toMatch(/\n1\r?\n/);
    if(kind!=='empty') expect(sql('select sync_failed from delivery_repository_sync where project=\'p\''))
      .toMatch(kind==='failed'?/\nTRUE\r?\n/i:/\nFALSE\r?\n/i);
  }
});

test('同步失败列默认值错误时拒绝升级并保留原定义',async({request},info)=>{
  test.setTimeout(60000);
  const {sql,rejectUpgrade}=database(info);
  sql(legacySchema+"alter table delivery_repository_sync drop column if exists sync_failed;"+
    "alter table delivery_repository_sync add column sync_failed boolean default true not null;");
  await rejectUpgrade();
  expect(sql(noHistory)).toMatch(/\n0\r?\n/);
  expect(sql("select column_default from information_schema.columns where lower(table_name)='delivery_repository_sync' and lower(column_name)='sync_failed'")).toMatch(/\nTRUE\r?\n/i);
});
