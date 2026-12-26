import { fixturePolicy } from './tests/model-policy.mjs'
import { defineConfig } from '@playwright/test';

const port = 18081;
const teamPort = 18085;
const teamTests = /(?:workbench|multi-repository|inquiry-runtime|private-projects|repository-upgrade|gitlab-oauth|project-evidence|legacy-import|delivery-tasks|delivery)\.spec\.mjs$/;
const jar = process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar';
export default defineConfig({
  testDir: './tests',
  projects: [{name:'workspace',testIgnore:teamTests},{name:'projects',testMatch:teamTests,use:{baseURL:'http://127.0.0.1:'+teamPort}}],
  use: {
    baseURL: 'http://127.0.0.1:' + port,
    launchOptions: { executablePath: process.env.CHROME_PATH },
  },
  webServer: [{
    command:'node tests/redis-server.mjs 18174', port:18174,
  }, {
    command: 'node tests/gitlab-server.mjs',
    url: 'http://127.0.0.1:18173/health',
  }, {
    command: 'node tests/model-server.mjs',
    url: 'http://127.0.0.1:18082/health',
  },
  // “问全部文档”会引用其他用例的手册，须与版本删除等操作隔离。
  ...[port, 18259].map(workspacePort => ({
    command: `java -jar "${jar}"`,
    url: 'http://127.0.0.1:' + workspacePort + '/api/manuals',
    timeout: 30000,
    env: {
      SERVER_PORT: String(workspacePort),
      SPRING_DATASOURCE_URL: 'jdbc:h2:mem:manual-test-' + workspacePort,
      SPRING_SQL_INIT_ENCODING: 'UTF-8',
      SPRING_SQL_INIT_SCHEMA_LOCATIONS: 'file:./tests/legacy-workspace.sql,classpath:schema.sql',
      SPRING_SQL_INIT_DATA_LOCATIONS: 'file:./tests/fail-first-passage.sql',
      DELIVERY_REDIS_URL:'redis://127.0.0.1:18174/0', DELIVERY_MODEL_LIMIT:'1000', ...fixturePolicy, MANUAL_MODEL_URL: 'http://127.0.0.1:18082/v1/chat/completions', MANUAL_MODEL_KEY:'test-only', MANUAL_MODEL_NAME:'test-model',
    }
  })), {
    command: 'java -jar "'+jar+'"',url:'http://127.0.0.1:'+teamPort+'/projects.html',timeout:30000,
    env: {
      SERVER_PORT:String(teamPort),
      // Four workers can each overlap a report refresh and a mutation. Queue saturation
      // is tested separately with one slot in delivery-tasks.spec.mjs.
      DELIVERY_TASK_CONCURRENCY:'8',
      DELIVERY_MODEL_LIMIT:'1000',
      DELIVERY_REDIS_URL:'redis://127.0.0.1:18174/0',
      DELIVERY_GITLAB_URL: 'http://127.0.0.1:18173',
      DELIVERY_OAUTH_CLIENT_ID:'test-client', DELIVERY_OAUTH_CLIENT_SECRET:'test-client-secret',
      DELIVERY_OAUTH_REDIRECT_URI:'http://127.0.0.1:18085/api/gitlab/callback',
      DELIVERY_SYNC_PERIOD_MS: '3000',
      DELIVERY_TOKEN_KEY: Buffer.alloc(32, 47).toString('base64'),
      DELIVERY_JDBC_URL: process.env.DELIVERY_TEST_JDBC_URL || 'jdbc:h2:mem:delivery;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
      DELIVERY_DB_USER: process.env.DELIVERY_TEST_DB_USER || '',
      DELIVERY_DB_PASSWORD: process.env.DELIVERY_TEST_DB_PASSWORD || '',
      DELIVERY_REVIEWER_PASSWORD: 'full-replay-test',
      DELIVERY_SANDBOX_PASSWORD: 'limited-replay-test',
      ...fixturePolicy, MANUAL_MODEL_URL: 'http://127.0.0.1:18082/v1/chat/completions',
      MANUAL_MODEL_KEY: 'test-only',
      MANUAL_MODEL_NAME: 'test-model',
      DELIVERY_LEGACY_URL:'jdbc:h2:mem:empty-source',DELIVERY_LEGACY_REQUIRED:'false',
    },
  }],
});
