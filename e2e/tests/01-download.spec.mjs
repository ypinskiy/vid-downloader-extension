import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';

test('popup lists the <video> on a direct-MP4 page', async ({ openVideo, openPopup }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	// A readable title, and the row carries a download button.
	await expect(row.locator('.title')).toBeVisible();
	await expect(row.locator('button.download')).toBeVisible();
	// The audio badge: this file HAS an audio track (readyState may not be
	// loaded yet, so the badge may be absent — but a "no audio" badge must
	// NOT be shown).
	const text = await row.locator('.badges').textContent().catch(() => '');
	expect(text).not.toMatch(/no audio/i);
});

test('direct MP4 download saves the file to disk', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected a .mp4 in ' + downloads + ' -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(100_000);
});
