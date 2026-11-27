/* Shared paths for the e2e suite. Everything resolves from the repo root,
   so the suite works from any CWD. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const E2E = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // .../e2e
const REPO = path.dirname(E2E);                                        // repo root (manifest.json)

export const paths = {
	e2e: E2E,
	repo: REPO,
	// Where the media server generates the test videos / playlists.
	assetsDir: path.join(E2E, '.assets'),
	// The persistent-context profile (a clean Chrome profile per run).
	profileDir: path.join(E2E, '.profile'),
	// Browser downloads land here (set via --download-default-directory).
	downloadsDir: path.join(E2E, '.downloads'),
	// Shared flaky-endpoint counter (server process <-> test process).
	flakyStateFile: path.join(E2E, '.run', 'flaky-state.json'),
	// Runtime state written by globalSetup, read by the tests.
	runDir: path.join(E2E, '.run'),
	runInfoFile: path.join(E2E, '.run', 'info.json'),
};

export const REPO_ROOT = REPO;

/** Fixed port + base URL for the media server (see playwright.config). */
export const MEDIA_PORT = Number(process.env.E2E_MEDIA_PORT || 8787);
export const MEDIA_BASE = `http://127.0.0.1:${MEDIA_PORT}`;
