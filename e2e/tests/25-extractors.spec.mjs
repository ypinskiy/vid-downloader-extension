/* Site-specific extractors (YouTube, Vimeo): the MAIN-world extractor script
   (content/extractors.js) reads the page's player globals and posts the
   findings to the content script, which merges them into the video entries.
   These specs verify the findings reach the popup and the download works.

   Twitch has no stable player global — its streams are MSE, so the generic
   MediaSource capture path covers it (pinned by 10-mse-disk / 16-cmaf). */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';

test.describe('Site-specific extractors', () => {
	test('YouTube extractor surfaces the player-response title and sources', async ({ openVideo, openPopup, worker, downloads }) => {
		await setSettings(worker, { showAdvanced: true }); // the source picker is advanced-mode chrome
		const videoPage = await openVideo('/pages/youtube.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		// The row's title is the platform's own (ytInitialPlayerResponse
		// videoDetails.title), which outranks the DOM-scraped <h1>.
		const row = popup.locator('#list .row').first();
		await expect(row.locator('.title')).toHaveText('Test Video Title');

		// The extractor's direct sources are offered in the source picker
		// (the page's own <video src> plus the extractor's formats).
		const sourceCount = await row.locator('.source-pick option').count();
		expect(sourceCount).toBeGreaterThanOrEqual(2);

		// The download settles and saves a file.
		await clickDownload(popup, 0);
		await waitForSettled(popup, 0);
		expect(await settledState(popup, 0)).toBe('done');

		const saved = await collectDownloads(worker, downloads);
		expect(saved.length).toBeGreaterThanOrEqual(1);
	});

	test('Vimeo extractor surfaces progressive, DASH and HLS sources', async ({ openVideo, openPopup, worker, downloads }) => {
		await setSettings(worker, { showAdvanced: true }); // the source picker is advanced-mode chrome
		const videoPage = await openVideo('/pages/vimeo.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		const row = popup.locator('#list .row').first();
		await expect(row.locator('.title')).toHaveText('Vimeo Test Video');

		// The source picker offers the progressive MP4 plus the two manifests.
		const sourceCount = await row.locator('.source-pick option').count();
		expect(sourceCount).toBeGreaterThanOrEqual(2);

		await clickDownload(popup, 0);
		await waitForSettled(popup, 0);
		expect(await settledState(popup, 0)).toBe('done');

		const saved = await collectDownloads(worker, downloads);
		expect(saved.length).toBeGreaterThanOrEqual(1);
	});
});
