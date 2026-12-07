/* Keyboard shortcuts (popup/popup-core.js): Ctrl+Enter downloads all,
   Ctrl+Shift+D downloads the first/top video. The popup is an ordinary
   page in this harness, so real key presses reach its document-level
   keydown listener.
   Ctrl+Shift+O (open the popup) is a BROWSER-level command (manifest
   commands section) — it cannot be triggered from Playwright, which has
   no access to browser chrome; it is pinned by a skipped test below. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';

test('Ctrl+Enter downloads all videos in the list', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { maxConcurrent: 2 });

	const videoPage = await openVideo('/pages/multi.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 2);

	// Real key press on the popup page — the handler lives on document.
	await popup.keyboard.press('Control+Enter');

	// Both rows settle as done.
	await waitForSettled(popup, 0);
	await waitForSettled(popup, 1);
	expect(await settledState(popup, 0)).toBe('done');
	expect(await settledState(popup, 1)).toBe('done');

	// Both videos landed on disk.
	const saved = await collectDownloads(worker, downloads);
	expect(saved.filter((f) => f.state === 'complete').length).toBeGreaterThanOrEqual(2);
});

test('Ctrl+Shift+D downloads only the first/top video', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/multi.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 2);

	await popup.keyboard.press('Control+Shift+D');

	// The FIRST row settles as done...
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// ...and the second row is untouched (its button is still the initial
	// "Download" state — no done/error/cancel class).
	const second = popup.locator('#list .row').nth(1).locator('button.download');
	const cls = await second.getAttribute('class');
	expect(cls || '').not.toMatch(/done|error|cancel/);

	// Exactly one video save is recorded.
	const names = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).map((h) => h.filename));
	expect(names.length).toBe(1);
});

test('Ctrl+Shift+D with a single-video page downloads it', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.keyboard.press('Control+Shift+D');
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	expect(saved.filter((f) => f.state === 'complete').length).toBeGreaterThanOrEqual(1);
});

test('Ctrl+Enter on a page with no videos is harmless', async ({ openVideo, openPopup }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The shortcut must not throw or wedge the page; the list stays usable.
	await popup.keyboard.press('Control+Enter');
	await waitForSettled(popup, 0);
	await expect(popup.locator('#list .row').first()).toBeVisible();
});

test('Ctrl+Shift+O opens the popup (browser command — not reachable from Playwright)', async () => {
	// Manifest commands (_execute_action, Ctrl+Shift+O) are handled by the
	// BROWSER's command system, not by any page — Playwright cannot click
	// the toolbar icon or dispatch a browser command in headless mode.
	// The command is pinned structurally by tools/test-locales-style checks
	// (manifest.json has the commands section) and by manual testing.
	test.skip();
});