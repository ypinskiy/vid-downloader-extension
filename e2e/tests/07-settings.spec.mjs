/* Settings: the filename pattern, site folders, the download subfolder,
   and conflict handling (uniquify) all reach the save. The product's
   final name is read from the downloadHistory record — the browser's
   live target path is staged under an artifact name in this harness and
   cannot be asserted on directly. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';

async function downloadOne(popup) {
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');
}

const historyNames = (worker) => worker.evaluate(async () =>
	(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).map((h) => h.filename));

test('a filename pattern with tokens names the saved file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { filenamePattern: 'tok-{index}-{ext}' });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, JSON.stringify(saved)).toBeTruthy();
	// Row 1 -> index "01"; {ext} expands to the BARE extension and the
	// shared naming rules append the dot (tok-01-mp4 -> tok-01-mp4.mp4).
	expect(mp4.name.toLowerCase()).toBe('tok-01-mp4.mp4');
});

test('site folders puts the save under a host-named subfolder', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { siteFolders: true });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	// The requested name carries the host subfolder (the video page's
	// hostname: 127.0.0.1).
	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBeGreaterThan(0);
	expect(names[0].toLowerCase()).toContain('127.0.0.1');
});

test('the download subfolder is prefixed to the save name', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { downloadFolder: 'vid-e2e/sub' });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBeGreaterThan(0);
	const f = names[0].toLowerCase();
	expect(f).toContain('vid-e2e');
	expect(f).toContain('sub');
});

test('conflict handling (uniquify) keeps both copies of a repeated save', async ({ openVideo, openPopup, worker, downloads }) => {
	// conflictAction defaults to 'uniquify'; make it explicit.
	await setSettings(worker, { conflictAction: 'uniquify' });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// First save (the row settles to a disabled "Saved" button).
	await downloadOne(popup);

	// A FRESH VIDEO PAGE gives a fresh idle row for the same video: the
	// settled state lives in the content script (per-video, in-page), so
	// only reloading the page resets it.
	await popup.close();
	await videoPage.close();
	const videoPage2 = await openVideo('/pages/direct.html');
	const popup2 = await openPopup(videoPage2);
	await waitForRows(popup2, 1);
	await downloadOne(popup2);

	// Both saves requested the SAME name and both were kept.
	const names = await historyNames(worker);
	const same = names.filter((n) => /direct mp4\.mp4$/i.test(n));
	expect(same.length, JSON.stringify(names)).toBe(2);

	const saved = await collectDownloads(worker, downloads);
	const mp4s = saved.filter((f) => /direct mp4\.mp4/i.test(f.name));
	expect(mp4s.length, JSON.stringify(saved)).toBe(2);
	for (const f of mp4s) expect(f.state).toBe('complete');
});
