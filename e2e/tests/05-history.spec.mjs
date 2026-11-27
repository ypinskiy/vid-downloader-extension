/* Download history: a save is listed with its live state, and the list
   can be cleared. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';

test('a completed download appears in the history as Complete, and Clear empties the list', async ({ openVideo, openPopup, worker }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The recorded entry keeps the product's filename (the history VIEW
	// shows the browser's live target path, which this harness stages
	// under an artifact name — so the name is asserted on the record).
	const names = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).map((h) => h.filename));
	expect(names.length, JSON.stringify(names)).toBeGreaterThan(0);
	expect(names[0]).toMatch(/direct mp4\.mp4$/i);

	// Open the history view (it is shown INSTEAD of the list).
	await popup.locator('#history').click();
	await popup.locator('#historyView').waitFor({ state: 'visible', timeout: 10000 });

	const entry = popup.locator('#historyList li').first();
	await entry.waitFor({ state: 'visible', timeout: 10000 });
	// The live state of the save (in this environment the file exists on
	// disk, so it is Complete).
	expect(await entry.textContent()).toMatch(/complete/i);

	// Clear the history.
	await popup.locator('#historyClear').click();
	await popup.locator('#historyEmpty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup.locator('#historyList li').count()).toBe(0);

	const after = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).length);
	expect(after).toBe(0);
});
