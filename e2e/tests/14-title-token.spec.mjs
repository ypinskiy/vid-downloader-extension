/* The "title-token" candidate level: an element whose id or class names a
   title (the "video-title" / "player-title" family) is scored EXACTLY like
   an h1 heading — so a title label above the player inside the player's
   own wrapper beats the page's h1. The matching is word-level: a
   "subtitle" class contains the substring "title" but is NOT a title
   element and must stay a non-candidate (even though it sits closer to
   the player than the h1). */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';

const historyNames = (worker) => worker.evaluate(async () =>
	(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []).map((h) => h.filename));

test('a title-like class names the video (same weight as an h1)', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/titletoken.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The .video-title label sits above the player inside the player's
	// own wrapper: scored like an h1 (plus the container association
	// bonus) it must beat the page's h1 ("Library of clips") — and the
	// tab title ("Title token page") and the URL's own file name stay
	// behind it too.
	const rowTitle = popup.locator('#list .row .title').first();
	expect((await rowTitle.textContent()).trim()).toBe('Sunset Timelapse over the Bay');

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// titleFromPage is set, so built-in rule 1 (the page's name) names
	// the file that lands on disk.
	const names = await historyNames(worker);
	expect(names.length, JSON.stringify(names)).toBe(1);
	expect(names[0].toLowerCase()).toBe('sunset timelapse over the bay.mp4');

	const saved = await collectDownloads(worker, downloads);
	const f = saved.find((x) => /sunset timelapse/i.test(x.name));
	expect(f, JSON.stringify(saved)).toBeTruthy();
	expect(f.name.toLowerCase()).toBe('sunset timelapse over the bay.mp4');
});

test('a "subtitle" class does not match the title-token level', async ({ openVideo, openPopup }) => {
	const videoPage = await openVideo('/pages/subtitle.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// "subtitle" contains the substring "title" but is not a title
	// element (word-level match) — the h1 must remain the winner even
	// though the decoy sits closer to the player than the h1 does.
	const rowTitle = popup.locator('#list .row .title').first();
	expect((await rowTitle.textContent()).trim()).toBe('Documentary about birds');
});
