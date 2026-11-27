/* Standalone media server for Playwright's `webServer`: starts the local
   test-media HTTP server on a fixed port and stays alive until killed. */
import fs from 'node:fs';
import { paths, MEDIA_PORT } from './paths.mjs';
import { startServer } from './server.mjs';

fs.mkdirSync(paths.runDir, { recursive: true });
// Reset the flaky counter for a fresh run.
fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ remaining: 0, consumed: 0 }));

const { url, close } = await startServer({
	assetsDir: paths.assetsDir,
	stateFile: paths.flakyStateFile,
	port: MEDIA_PORT,
});
console.log(`[e2e media server] listening on ${url}`);

// Keep the process alive; shut down cleanly on signal.
for (const sig of ['SIGINT', 'SIGTERM']) {
	process.on(sig, () => { close().then(() => process.exit(0)); });
}
