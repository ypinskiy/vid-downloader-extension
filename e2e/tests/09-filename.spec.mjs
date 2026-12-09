/* Filename logic: the name the popup shows for a row is the name that
   lands on disk. Covers the three naming rules in their precedence
   order — the built-in rules (a page title names the file; with no
   page title at all the URL's own file name is used, the "server-side
   name" case a user may not want), the options-page filename pattern,
   and the row's rename control (which beats the pattern and keeps the
   user's own extension). The product's final name is read from the
   downloadHistory record — the browser's live target path is staged
   under an artifact name in this harness (only the file name itself is
   asserted on disk). */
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

test('a page title names the file (built-in rule 1)', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	// The h1 above the player is the page's name for the video — it
	// beats both the URL's own file name (video-withaudio.mp4) and the
	// tab title (Direct video page).
	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('direct mp4.mp4');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, JSON.stringify(saved)).toBeTruthy();
	expect(mp4.name.toLowerCase()).toBe('direct mp4.mp4');
});

test('with no page title the URL\'s own file name is used (built-in rule 2)', async ({ openVideo, openPopup, worker, downloads }) => {
	// plain.html has no heading, label or link, so the title-candidate
	// list is empty and the built-in rules fall to the source file's own
	// name — the "file name as it exists on the server" case.
	const videoPage = await openVideo('/pages/plain.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('video-silent.mp4');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, JSON.stringify(saved)).toBeTruthy();
	expect(mp4.name.toLowerCase()).toBe('video-silent.mp4');
});

test('the row rename control names the file (extension appended)', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the rename control is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// Open the rename editor, replace the derived name, commit.
	await popup.locator('#list .row .rename-open').first().click();
	await popup.locator('#list .row .rename-input').first().fill('My Custom Name');
	await popup.locator('#list .row .rename-save').first().click();
	// The badge now shows the name that will land on disk: the user's
	// name has no extension, so the video's extension is appended.
	const badge = popup.locator('#list .row .badge.filename').first();
	expect(await badge.textContent()).toBe('My Custom Name.mp4');

	await downloadOne(popup);

	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('my custom name.mp4');

	const saved = await collectDownloads(worker, downloads);
	const f = saved.find((x) => /my custom name/i.test(x.name));
	expect(f, JSON.stringify(saved)).toBeTruthy();
	expect(f.name.toLowerCase()).toBe('my custom name.mp4');
});

test('the rename control keeps the extension the user typed', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the rename control is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.locator('#list .row .rename-open').first().click();
	await popup.locator('#list .row .rename-input').first().fill('renamed.webm');
	await popup.locator('#list .row .rename-save').first().click();
	// An extension the user typed is kept as-is (the video's own .mp4
	// extension is NOT force-appended).
	const badge = popup.locator('#list .row .badge.filename').first();
	expect(await badge.textContent()).toBe('renamed.webm');

	await downloadOne(popup);

	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0]).toBe('renamed.webm');

	const saved = await collectDownloads(worker, downloads);
	const f = saved.find((x) => /renamed/i.test(x.name));
	expect(f, JSON.stringify(saved)).toBeTruthy();
	expect(f.name).toBe('renamed.webm');
});

test('an options-page filename pattern with {title} and {ext} names the file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { filenamePattern: 'clip-{title}-{ext}' });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	// {title} = the page's title for the video ("Direct MP4"); {ext}
	// expands to the BARE extension and the shared naming rules append
	// the dot (clip-Direct MP4-mp4 -> clip-Direct MP4-mp4.mp4).
	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('clip-direct mp4-mp4.mp4');

	const saved = await collectDownloads(worker, downloads);
	const f = saved.find((x) => /clip-direct/i.test(x.name));
	expect(f, JSON.stringify(saved)).toBeTruthy();
	expect(f.name.toLowerCase()).toBe('clip-direct mp4-mp4.mp4');
});

test('the rename control beats the configured pattern', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { filenamePattern: 'clip-{title}-{ext}', showAdvanced: true }); // the rename control is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The row's rename is the user's explicit choice for this file: it
	// must win over the options-page pattern.
	await popup.locator('#list .row .rename-open').first().click();
	await popup.locator('#list .row .rename-input').first().fill('wins-over-pattern');
	await popup.locator('#list .row .rename-save').first().click();
	const badge = popup.locator('#list .row .badge.filename').first();
	expect(await badge.textContent()).toBe('wins-over-pattern.mp4');

	await downloadOne(popup);

	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('wins-over-pattern.mp4');
});

test('a server-forced Content-Disposition name does not replace the extension name', async ({ openVideo, openPopup, worker, downloads }) => {
	// /cd serves the bytes under a Content-Disposition header
	// ("server-forced-name.mp4") — the server-side-name case the extension
	// must beat with its own name (the page's title, built-in rule 1).
	//
	// In a real browser the final name is settled by the
	// downloads.onDeterminingFilename arbitration: the extension pins its
	// name through that event, and a listener suggestion outranks both the
	// downloads.download() filename parameter and the server's header —
	// applied BEFORE the target path is reserved, i.e. before a byte is
	// written. (Verified against the Chromium source:
	// BeginFilenameDetermination seeds the winner from the creator
	// suggestion with install-time 0, "lower priority than any actual
	// onDeterminingFilename listeners".)
	//
	// NOTE: this harness cannot OBSERVE that arbitration — Playwright's
	// CDP download-behavior override replaces the whole target-determination
	// pipeline (the listener never fires here and every save is staged
	// under a GUID). So this test guards what IS observable: the pin code
	// runs on the download path without breaking it, and the product
	// records and ships the extension's name, not the server's.
	const hasEvent = await worker.evaluate(() =>
		typeof chrome.downloads?.onDeterminingFilename?.addListener === 'function');
	expect(hasEvent, 'this Chromium must implement onDeterminingFilename').toBe(true);

	const videoPage = await openVideo('/pages/cd.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await downloadOne(popup);

	// The extension's name — NOT the server-forced "server-forced-name.mp4".
	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('forced name cd.mp4');

	const saved = await collectDownloads(worker, downloads);
	const f = saved.find((x) => /forced name cd/i.test(x.name));
	expect(f, JSON.stringify(saved)).toBeTruthy();
	expect(f.name.toLowerCase()).toBe('forced name cd.mp4');
});
