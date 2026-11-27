/* Launch a real Chromium with the unpacked extension loaded.

   Confirmed working (headless, `channel: 'chromium'` full build):
   - Extensions load only via a persistent context + --load-extension.
   - The MV3 service worker is reached by polling context.serviceWorkers()
     (the 'serviceworker' event can be missed on a race at startup).
   - The manifest's host permissions are REQUIRED, so they are granted at
     install — no prompt, no profile surgery, no user gesture needed.
   - chrome.downloads saves are routed to --download-default-directory,
     where the tests inspect them on disk. */
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';

/** Poll for the extension's service worker. */
export async function waitForWorker(context, ms = 20000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const sws = context.serviceWorkers();
		if (sws.length) return sws[0];
		await new Promise((r) => setTimeout(r, 250));
	}
	return null;
}

/** @param {{ profileDir?: string, downloadsDir?: string }} [opts]
    @returns {Promise<{ context, worker, extId }>} */
export async function launchContext({ profileDir, downloadsDir } = {}) {
	const profile = profileDir || fs.mkdtempSync(path.join(paths.e2e, '.profile-'));
	const downloads = downloadsDir || fs.mkdtempSync(path.join(paths.e2e, '.downloads-'));
	fs.mkdirSync(downloads, { recursive: true });

	const context = await chromium.launchPersistentContext(profile, {
		headless: true,
		channel: 'chromium', // full build: its new headless mode loads extensions
		args: [
			`--load-extension=${paths.repo}`,
			`--disable-extensions-except=${paths.repo}`,
			'--no-first-run',
			'--no-default-browser-check',
		],
	});
	// Playwright intercepts every browser download (chrome.downloads saves
	// included) and stages it in its own artifacts dir. Redirect each one
	// into our downloads dir under its original name so tests can inspect
	// it on disk. Uniquify same-named repeats within one test.
	context.on('download', (dl) => {
		const name = dl.suggestedFilename() || 'download';
		const target = uniquify(path.join(downloads, name));
		dl.saveAs(target).catch(() => { /* settled later if needed */ });
	});
	const worker = await waitForWorker(context);
	if (!worker) throw new Error('extension service worker did not register');
	const extId = worker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1];
	return { context, worker, extId, profile, downloads };
}

/** A path that does not yet exist: name, name-1, name-2, ... (saves
    within one test can collide on the same suggested filename). */
function uniquify(target) {
	if (!fs.existsSync(target)) return target;
	const dot = target.lastIndexOf('.');
	const stem = dot > 0 ? target.slice(0, dot) : target;
	const ext = dot > 0 ? target.slice(dot) : '';
	let i = 1;
	while (fs.existsSync(`${stem}-${i}${ext}`)) i++;
	return `${stem}-${i}${ext}`;
}

/** Best-effort directory removal (Windows may still hold a handle). */
export function rmrf(dir) {
	try {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
	} catch { /* locked — leave it for the OS / next run */ }
}

/** Harvest the files the extension actually saved, into `downloadsDir`.

    Playwright intercepts browser downloads (chrome.downloads included) and
    stages each one in an internal artifacts dir under a GUID name, and the
    context 'download' event does NOT fire for these saves. So we ask the
    extension itself (chrome.downloads.search, from the service worker) for
    the real on-disk path of every save, recover the original filename from
    its downloadHistory (matched by downloads id), and copy the bytes into
    `downloadsDir` where the test asserts on them.

    @param {object} worker the extension service worker
    @param {string} downloadsDir where to copy the saved files
    @returns {Promise<Array<{ path, name, size, state, error }>>} */
export async function collectDownloads(worker, downloadsDir) {
	fs.mkdirSync(downloadsDir, { recursive: true });
	const items = await worker.evaluate(async () => {
		const dls = await chrome.downloads.search({});
		const hist = ((await chrome.storage.local.get('downloadHistory')).downloadHistory) || [];
		const byId = new Map(hist.map((h) => [String(h.id), h.filename]));
		return dls.map((d) => ({
			id: d.id,
			state: d.state,
			exists: !!d.exists,
			path: d.filename || null, // full path of the saved file
			original: byId.get(String(d.id)) || null,
			error: d.error || null,
		}));
	}).catch(() => []);
	const out = [];
	for (const it of items) {
		if (!it.exists || !it.path || !fs.existsSync(it.path)) continue;
		const name = it.original || path.basename(it.path);
		const target = uniquify(path.join(downloadsDir, name));
		fs.copyFileSync(it.path, target);
		out.push({ path: target, name, size: fs.statSync(target).size, state: it.state, error: it.error });
	}
	return out;
}

/** The browser-side view of every download (chrome.downloads.search),
    from the service worker. `filename` is the browser's FULL target path
    — including any subfolder the settings requested — which the
    Playwright-staged artifact name does not show. */
export async function downloadStates(worker) {
	return worker.evaluate(async () => {
		const dls = await chrome.downloads.search({});
		return dls.map((d) => ({
			id: d.id,
			state: d.state,
			filename: d.filename || null,
			fileSize: d.fileSize != null ? d.fileSize : null,
			exists: !!d.exists,
			error: d.error || null,
		}));
	}).catch(() => []);
}

/** Reset extension state between tests (fresh profile would make this
    unnecessary, but it guards against a shared-profile configuration). */
export async function resetState(worker, downloadsDir) {
	await worker.evaluate(async () => {
		await chrome.storage.local.set({ settings: {}, downloadHistory: [] });
	}).catch(() => {});
	rmrf(downloadsDir);
	fs.mkdirSync(downloadsDir, { recursive: true });
}

/** Set specific settings (merged over defaults by the background). */
export function setSettings(worker, settings) {
	return worker.evaluate(async (s) => {
		await chrome.storage.local.set({ settings: s });
	}, settings);
}

/** Wait until a file appears under `dir` (recursively). Returns its path. */
export async function waitForFile(dir, { timeout = 60000, minBytes = 1, nameIncludes } = {}) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		for (const f of listFiles(dir)) {
			const okSize = f.size >= minBytes;
			const okName = nameIncludes ? f.name.toLowerCase().includes(nameIncludes.toLowerCase()) : true;
			if (okSize && okName) return f;
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	return null;
}

/** Every file under `dir` (recursive). */
export function listFiles(dir) {
	const out = [];
	const walk = (d) => {
		if (!fs.existsSync(d)) return;
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else out.push({ path: p, name: e.name, size: fs.statSync(p).size });
		}
	};
	walk(dir);
	return out;
}
