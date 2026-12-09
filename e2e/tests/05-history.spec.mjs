/* Download history: a save is listed with its live state, the list can be
   cleared, a single record removed, and the search box filters by name. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { downloadStates, setSettings } from '../helpers/browser.mjs';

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

test('the search box filters the history by name, and a row can be removed', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true }); // the row rename control is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// Two saves with different names: the filter must separate them. The
	// second save needs a FRESH VIDEO PAGE (the row's settled state lives in
	// the content script — see the 07-settings gotcha), and it is renamed
	// through the row control so its name differs from the first.
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const videoPage2 = await openVideo('/pages/direct.html');
	const popup2 = await openPopup(videoPage2);
	await waitForRows(popup2, 1);
	// Rename the row before downloading: the saved file gets the typed name.
	await popup2.locator('#list .row .rename-open').first().click();
	await popup2.locator('#list .row .rename-input').first().fill('filter-target');
	await popup2.locator('#list .row .rename-save').first().click();
	await clickDownload(popup2, 0);
	await waitForSettled(popup2, 0);

	await popup.locator('#history').click();
	await popup.locator('#historyView').waitFor({ state: 'visible', timeout: 10000 });
	// Both records land (the second save's record arrives with its own
	// onChanged burst — the view refreshes on every downloads-API change).
	await popup.waitForFunction(
		() => document.querySelectorAll('#historyList li').length >= 2,
		undefined,
		{ timeout: 10000 },
	);

	// The history view shows basename(live chrome.downloads filename) — in
	// this harness a Playwright-staged GUID name (the artifact-path gotcha),
	// so the needle is derived from what the rows actually DISPLAY: the first
	// chars of one live name narrow the list to exactly that row. (In a real
	// browser the live name IS the product's filename, and this same needle
	// logic filters by it unchanged.)
	const states = await downloadStates(worker);
	expect(states.length).toBeGreaterThanOrEqual(2);
	const displayed = states.map((s) => String(s.filename || '').split(/[\\/]/).pop());
	const needle = (displayed.find((n) => n && !displayed.some((o) => o !== n && o.includes(n))) || displayed[0]).slice(0, 8);

	// The filter narrows the list to the matching record.
	const search = popup.locator('#historySearch');
	await search.fill(needle);
	// The input handler re-renders synchronously; give the DOM a beat.
	await popup.waitForTimeout(150);
	expect(await popup.locator('#historyList li').count(), 'the filter shows only the matching record(s)').toBe(1);
	for (const text of await popup.locator('#historyList li').allTextContents()) {
		expect(text.toLowerCase()).toContain(needle.toLowerCase());
	}

	// A needle that matches nothing: the list empties and explains itself.
	await search.fill('zzz-no-such-name');
	await popup.waitForTimeout(150);
	expect(await popup.locator('#historyList li').count()).toBe(0);
	await popup.locator('#historyEmpty').waitFor({ state: 'visible', timeout: 10000 });

	// Clearing the filter brings everything back.
	await search.fill('');
	await popup.waitForTimeout(150);
	expect(await popup.locator('#historyList li').count()).toBeGreaterThanOrEqual(2);

	// Per-row Remove: drops ONE record (the file on disk is untouched).
	const before = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).length);
	expect(before).toBeGreaterThanOrEqual(2);
	await popup.locator('#historyList li').first().locator('button.danger').click();
	await popup.waitForTimeout(300); // the debounced onChanged refresh may re-render
	const afterRemove = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).length);
	expect(afterRemove).toBe(before - 1);
});
