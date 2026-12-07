import {defineConfig} from '@playwright/test';

export default defineConfig({
  testDir:'./tests-release',workers:1,timeout:240000,
  use:{launchOptions:{executablePath:process.env.CHROME_PATH}},
});
