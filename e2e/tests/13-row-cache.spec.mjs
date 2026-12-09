/* The popup is a fresh document on every open, so a value it computes
   itself is gone on close and a re-opened popup re-computes it. The file
   size is one such value (the content script never probes a URL video's
   size cross-origin), so it is cached in chrome.storage.session — keyed by
   frameId:vidId and stamped with the video's src, so a re-opened popup
   paints the badge at once instead of re-probing, and a changed src
   re-probes. (The byte-prefix thumbnail is cached the same way, but in this
   harness the videos are same-origin so the content script pushes the frame
   from its own state and that path is not exercised.) */
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

const sizeBadge = (popup, i = 0) =>
	popup.locator('#list .row').nth(i).locator('.badge.size');

/** Open the extension popup as a NEW page (so we can attach a console
    listener before its scripts run) pointed at the given video page. */
async function openPopupTracked(ctx, extId, videoPage) {
	const popup = await ctx.context.newPage();
	const logs = [];
	popup.on('console', (m) => logs.push(m.text()));
	await popup.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
	await videoPage.bringToFront();
	const deadline = Date.now() + 15000;
	while (Date.now() < deadline) {
		await popup.evaluate(() => window.main()).catch(() => {});
		if (await popup.locator('#list .row').count().catch(() => 0) > 0) break;
		await new Promise((r) => setTimeout(r, 300));
	}
	return { popup, logs };
}

/** The cache write is fire-and-forget (a read-modify-write of session
    storage), so poll for it to land rather than racing it. */
async function cachedSizeEntry(worker) {
	const deadline = Date.now() + 10000;
	for (;;) {
		const sizes = await worker.evaluate(() => chrome.storage.session.get('pvRowSizes'));
		const entry = Object.values(sizes.pvRowSizes || {}).find((e) => e && e.src && e.size);
		if (entry) return entry;
		if (Date.now() > deadline) return null;
		await new Promise((r) => setTimeout(r, 200));
	}
}

test('the probed file size is written to the session cache', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true }); // the size badge is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	// Wait for the size badge (that is when the size is cached).
	await sizeBadge(popup).waitFor({ state: 'visible', timeout: 30000 });

	const entry = await cachedSizeEntry(worker);
	expect(entry, 'the probed size should be cached').toBeTruthy();
	// Stamped with the video's src, so a changed source re-probes.
	expect(entry.src).toMatch(/video-withaudio\.mp4$/);
	expect(entry.size).toBeGreaterThan(0);
});

test('a re-opened popup restores the cached size (no re-probe)', async ({ openVideo, openPopup, worker, ctx, extId }) => {
	await setSettings(worker, { showAdvanced: true }); // the size badge is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');

	// First open: the size is probed and cached.
	const popup1 = await openPopup(videoPage);
	await waitForRows(popup1, 1);
	await sizeBadge(popup1).waitFor({ state: 'visible', timeout: 30000 });
	await cachedSizeEntry(worker); // let the fire-and-forget write land
	await popup1.close();

	// Second open: a fresh popup document. The cached size must be painted
	// from session storage (the popup logs the restore) instead of being
	// re-probed (which would log a fresh probe).
	const { popup: popup2, logs } = await openPopupTracked(ctx, extId, videoPage);
	await sizeBadge(popup2).waitFor({ state: 'visible', timeout: 20000 });
	await popup2.waitForTimeout(500); // give the cache-restore log a beat to land
	expect(logs.some((t) => t.includes('restored from cache'))).toBe(true);
});
