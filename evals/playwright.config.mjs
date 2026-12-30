import { fixturePolicy } from '../tests/model-policy.mjs'
import {defineConfig} from '@playwright/test';
import {resolve} from 'node:path';

const live=process.env.AI_EVAL_MODE==='live';
if(!process.env.EVAL_ROWS || !process.env.EVAL_OUTPUT)
  throw Error('请通过 npm run eval:ai 或已授权的 eval:ai:live 运行');
const baseURL='http://127.0.0.1:18205';
const cwd=process.cwd();
const service=(command,port)=>({command,port,cwd,reuseExistingServer:false,timeout:45000});
const jar=resolve(process.env.MANUAL_TEST_JAR||'target/manual-workspace-0.1.0.jar');
export default defineConfig({
  testDir:'.',testMatch:'assessment.spec.mjs',workers:1,retries:0,forbidOnly:true,reporter:'line',
  outputDir:process.env.EVAL_OUTPUT,
  use:{baseURL,trace:'off',launchOptions:{executablePath:process.env.CHROME_PATH}},
  webServer:[
    service('node tests/redis-server.mjs 18206',18206),
    service('node tests/gitlab-server.mjs',18173),
    ...live?[]:[service('node tests/model-server.mjs',18082)],
    {command:'java -jar "' + jar + '"',url:baseURL+'/projects.html',cwd,timeout:45000,reuseExistingServer:false,
      env:{SERVER_ADDRESS:'127.0.0.1',SERVER_PORT:'18205',
        ...(live?{}:{...fixturePolicy, MANUAL_MODEL_URL:'http://127.0.0.1:18082/v1/chat/completions',
          MANUAL_MODEL_NAME:'test-model',MANUAL_MODEL_KEY:'test-only'}),
        SPRING_DATASOURCE_URL:'jdbc:h2:mem:eval-manual',
        DELIVERY_JDBC_URL:'jdbc:h2:mem:eval-projects;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
        DELIVERY_DB_USER:'',DELIVERY_DB_PASSWORD:'',DELIVERY_LEGACY_URL:'jdbc:h2:mem:empty-source',
        DELIVERY_LEGACY_REQUIRED:'false',DELIVERY_GITLAB_URL:'http://127.0.0.1:18173',
        DELIVERY_TOKEN_KEY:Buffer.alloc(32,37).toString('base64'),
        DELIVERY_REVIEWER_PASSWORD:'eval-reviewer',DELIVERY_SANDBOX_PASSWORD:'eval-sandbox',
        DELIVERY_REDIS_URL:'redis://127.0.0.1:18206/0',DELIVERY_MODEL_LIMIT:'100',
        DELIVERY_AGENT:resolve('agent/decision.py')}}
  ]
});
