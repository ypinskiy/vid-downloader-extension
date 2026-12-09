/* Completion sound: OFF by default (no ding at all); when on, the
   offscreen document — the only place in real Chrome that has Web Audio
   (the MV3 service worker has no AudioContext) — schedules the two-tone
   ding; the per-video debounce keeps an "also audio" double save at ONE
   ding. The worker logs the document's confirmation, which is what we
   assert on (the offscreen document is not enumerable as a page). */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { setSettings, collectDownloads } from '../helpers/browser.mjs';

const DING_LOG = /completion ding scheduled/;

/** Watch the worker console for the ding confirmation. */
function dingWatcher(worker) {
	const seen = [];
	const handler = (m) => { if (DING_LOG.test(m.text())) seen.push(m.text()); };
	worker.on('console', handler);
	return {
		seen,
		off: () => { try { worker.off('console', handler); } catch { } },
	};
}

async function waitUntilDing(w, timeout = 15000) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (w.seen.length > 0) return;
		await new Promise((r) => setTimeout(r, 250));
	}
}

test('off by default: a completed save dings nothing', async ({ openVideo, openPopup, worker }) => {
	const w = dingWatcher(worker);
	try {
		const videoPage = await openVideo('/pages/direct.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		await clickDownload(popup, 0);
		await waitForSettled(popup, 0);
		expect(await settledState(popup, 0)).toBe('done');

		// The ding (when it happens) is scheduled right after the save
		// settles; give it a moment, then assert it never came.
		await new Promise((r) => setTimeout(r, 3000));
		expect(w.seen, 'no ding when completionSound is off').toHaveLength(0);
	} finally {
		w.off();
	}
});

test('completionSound on: a completed save dings once', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { completionSound: true });
	const w = dingWatcher(worker);
	try {
		const videoPage = await openVideo('/pages/direct.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		await clickDownload(popup, 0);
		await waitForSettled(popup, 0);
		expect(await settledState(popup, 0)).toBe('done');

		await waitUntilDing(w);
		expect(w.seen, 'expected exactly the ding confirmation').toHaveLength(1);
	} finally {
		w.off();
	}
});

test('an "also audio" double save dings ONCE (per-video debounce)', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { completionSound: true, showAdvanced: true }); // the row's audio toggles are advanced-mode chrome
	const w = dingWatcher(worker);
	try {
		const videoPage = await openVideo('/pages/direct.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		await popup.locator('#list .row').first().locator('.also-toggle input').check();
		await clickDownload(popup, 0);
		await waitForSettled(popup, 0);
		expect(await settledState(popup, 0)).toBe('done');

		// Both files present (video primary, audio second)...
		const deadline = Date.now() + 30000;
		while (Date.now() < deadline) {
			const saved = await collectDownloads(worker, downloads);
			if (saved.some((f) => /\.mp4$/i.test(f.name)) && saved.some((f) => /\.wav$/i.test(f.name))) break;
			await new Promise((r) => setTimeout(r, 500));
		}
		// ...and past the 4 s debounce window (the second save's ding
		// attempt, if any, would have landed by now)...
		await new Promise((r) => setTimeout(r, 5000));
		expect(w.seen, 'the double save must ding exactly once').toHaveLength(1);
	} finally {
		w.off();
	}
});
