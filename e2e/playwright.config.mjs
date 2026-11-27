import { defineConfig } from '@playwright/test';
import { MEDIA_PORT } from './helpers/paths.mjs';

export default defineConfig({
	testDir: './tests',
	/* Every test shares one persistent profile + one media server, so run
	   strictly serially (no parallel workers, no retries hiding flakiness). */
	fullyParallel: false,
	workers: 1,
	retries: 0,
	timeout: 60_000,
	expect: { timeout: 10_000 },
	forbidOnly: !!process.env.CI,
	reporter: [['list'], ['html', { open: 'never', outputFolder: 'test-report' }]],
	globalSetup: './global-setup.mjs',

	use: {
		baseURL: `http://127.0.0.1:${MEDIA_PORT}`,
		actionTimeout: 15_000,
		navigationTimeout: 20_000,
		trace: 'retain-on-failure',
	},

	/* Start the local test-media server for the whole run. */
	webServer: {
		command: 'node helpers/server-standalone.mjs',
		url: `http://127.0.0.1:${MEDIA_PORT}/`,
		reuseExistingServer: !process.env.CI,
		timeout: 30_000,
		stdio: 'ignore',
	},
});
