import {defineConfig} from '@playwright/test';
for (const key of ['MANUAL_MODEL_URL','MANUAL_MODEL_NAME','MANUAL_MODEL_KEY']) {
  if (!process.env[key]) throw new Error('Missing environment variable: ' + key);
}
const jar=process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar';
export default defineConfig({
  testDir:'./tests-live', workers:1, retries:0, timeout:180000,
  expect:{timeout:10000},
  outputDir:'./test-results/live',
  reporter:[['list'],['json',{outputFile:'test-results/live-results.json'}]],
  use:{baseURL:'http://127.0.0.1:18091',launchOptions:{executablePath:process.env.CHROME_PATH},screenshot:'only-on-failure'},
  webServer:{command:`java -jar "${jar}"`,url:'http://127.0.0.1:18091/projects.html',timeout:30000,
    env:{SERVER_PORT:'18091',SPRING_DATASOURCE_URL:'jdbc:h2:mem:manual-live',LOGGING_FILE_NAME:'target/manual-live.log',
      DELIVERY_LEGACY_URL:'jdbc:h2:mem:empty-source', DELIVERY_LEGACY_REQUIRED:'false', DELIVERY_JDBC_URL:'jdbc:h2:mem:decision-live;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
      DELIVERY_REVIEWER_PASSWORD:'live-replay-test'}},
});
