import { defineConfig } from '@playwright/test';

const port = 18081;
export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: 'http://127.0.0.1:' + port,
    launchOptions: { executablePath: process.env.CHROME_PATH },
  },
  webServer: [{
    command: 'node tests/gitlab-server.mjs',
    url: 'http://127.0.0.1:18173/health',
  }, {
    command: 'node tests/model-server.mjs',
    url: 'http://127.0.0.1:18082/health',
  }, {
    command: 'java -jar target/manual-workspace-0.1.0.jar',
    url: 'http://127.0.0.1:' + port + '/api/manuals',
    timeout: 30000,
    env: {
      SERVER_PORT: String(port),
      DELIVERY_GITLAB_URL: 'http://127.0.0.1:18173',
      DELIVERY_SYNC_PERIOD_MS: '3000',
      DELIVERY_TOKEN_KEY: Buffer.alloc(32, 47).toString('base64'),
      DELIVERY_JDBC_URL: process.env.DELIVERY_TEST_JDBC_URL || 'jdbc:h2:mem:delivery;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
      DELIVERY_DB_USER: process.env.DELIVERY_TEST_DB_USER || '',
      DELIVERY_DB_PASSWORD: process.env.DELIVERY_TEST_DB_PASSWORD || '',
      DELIVERY_REVIEWER_PASSWORD: 'full-replay-test',
      DELIVERY_SANDBOX_PASSWORD: 'limited-replay-test',
      MANUAL_MODEL_URL: 'http://127.0.0.1:18082/v1/chat/completions',
      MANUAL_MODEL_KEY: 'test-only',
      MANUAL_MODEL_NAME: 'test-model',
      SPRING_DATASOURCE_URL: 'jdbc:h2:mem:manual-test',
      SPRING_SQL_INIT_ENCODING: 'UTF-8',
      SPRING_SQL_INIT_SCHEMA_LOCATIONS: 'file:./tests/legacy-workspace.sql,classpath:schema.sql',
      SPRING_SQL_INIT_DATA_LOCATIONS: 'file:./tests/fail-first-passage.sql',
    },
  }],
});
