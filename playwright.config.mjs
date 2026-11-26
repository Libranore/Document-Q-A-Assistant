import { defineConfig } from '@playwright/test';

const port = 18081;
export default defineConfig({
  testDir: './tests',
  use: {
    baseURL: 'http://127.0.0.1:' + port,
    launchOptions: { executablePath: process.env.CHROME_PATH },
  },
  webServer: {
    command: 'java -jar target/manual-workspace-0.1.0.jar',
    url: 'http://127.0.0.1:' + port + '/api/manuals',
    timeout: 30000,
    env: {
      SERVER_PORT: String(port),
      SPRING_DATASOURCE_URL: 'jdbc:h2:mem:manual-test',
      SPRING_SQL_INIT_DATA_LOCATIONS: 'file:./tests/fail-first-passage.sql',
    },
  },
});
