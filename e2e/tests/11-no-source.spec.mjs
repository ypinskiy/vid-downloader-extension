/* A <video> that has no source yet is governed by the "hide hidden videos"
   setting: hidden when it is on, shown when it is off, and it re-appears in
   a later scan once a source shows up. Both fixture players have a non-zero
   box, so this isolates the no-source rule from the zero-size rule. */
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

const rowCount = (popup) => popup.locator('#list .row').count();

test('a no-source video is hidden when "hide hidden" is on', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: true });
	const videoPage = await openVideo('/pages/nosource.html');
	const popup = await openPopup(videoPage);
	// v1 (sourced) is kept; v2 (no source) is dropped by the filter.
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1);
});

test('a no-source video is shown when "hide hidden" is off', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: false });
	const videoPage = await openVideo('/pages/nosource.html');
	const popup = await openPopup(videoPage);
	// The filter is off, so the no-source player stays in the list.
	await waitForRows(popup, 2);
	expect(await rowCount(popup)).toBe(2);
});

test('a no-source video re-appears once a source later appears', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: true });
	const videoPage = await openVideo('/pages/nosource.html');
	const popup = await openPopup(videoPage);
	// At first only v1 (v2 has no source -> hidden by the filter).
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1);

	// v2 acquires a source (a player that gets its stream late).
	await videoPage.evaluate(() => {
		document.getElementById('v2').src = '/media/video-withaudio.mp4';
	});

	// A fresh scan re-evaluates the filter: v2 now has a source, so it
	// comes back into the list.
	await popup.evaluate(() => window.main());
	await waitForRows(popup, 2);
	expect(await rowCount(popup)).toBe(2);
});

test('a source-less video joins the LIVE list the moment a source appears (no re-scan)', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: true, liveMode: true });
	const videoPage = await openVideo('/pages/nosource.html');
	const popup = await openPopup(videoPage);
	// The initial list carries only v1 (v2 is source-less -> hidden).
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1);

	// v2 acquires a source. With live mode on, the content script pushes it
	// to the OPEN popup the moment it becomes visible — this must happen
	// WITHOUT a re-scan (no window.main() call below).
	await videoPage.evaluate(() => {
		document.getElementById('v2').src = '/media/video-withaudio.mp4';
	});
	await popup.locator('#list .row').nth(1).waitFor({ state: 'visible', timeout: 20000 });
	expect(await rowCount(popup)).toBe(2);
});
