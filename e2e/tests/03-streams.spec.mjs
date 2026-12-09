/* HLS + DASH: the quality picker is filled from the manifest, and
   downloadStream fetches the segments and saves the concatenated file. */
import fs from 'node:fs';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';
import { assertPlayable, serveSaved } from '../helpers/mp4.mjs';

/** Wait until the row's quality picker has its variants loaded
    (the temporary "Loading…" option is replaced). */
async function waitForVariants(popup, minOptions, timeout = 20000) {
	await popup.locator('#list .row').first().locator('.quality-pick')
		.waitFor({ state: 'visible', timeout });
	await popup.waitForFunction(
		(n) => {
			const sel = document.querySelector('#list .row .quality-pick');
			return sel && sel.options.length >= n;
		},
		minOptions,
		{ timeout },
	);
}

test('HLS: the quality picker lists the master\'s variants', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/hls.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// "Best available" + the two master variants (640x360 / 320x180).
	await waitForVariants(popup, 3);
	const options = await popup.locator('#list .row').first().locator('.quality-pick option')
		.allTextContents();
	expect(options[0]).toMatch(/best available/i);
	expect(options.join(' ')).toMatch(/640x360/);
	expect(options.join(' ')).toMatch(/320x180/);
});

test('HLS: "Best available" downloads the highest-bandwidth variant (remuxed to .mp4)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/hls.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await waitForVariants(popup, 3);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The three 1-second TS segments are remuxed (lossless copy) into a
	// single MP4 (~3 × 168 KiB ≈ 504 KiB of video).
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(400_000);

	// Real playability, not just an extension: the remuxed MP4 decodes a
	// picture and carries the non-silent 440 Hz audio track.
	const url = serveSaved(paths.assetsDir, 'hls-remux-check', fs.readFileSync(mp4.path), 'hls-remux');
	await assertPlayable(ctx.context, url);
});

test('HLS: a picked variant downloads too', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/hls.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await waitForVariants(popup, 3);

	// Pick the lower variant explicitly (not "Best available").
	await popup.locator('#list .row').first().locator('.quality-pick')
		.selectOption({ index: 2 });
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(400_000);
});

test('DASH: the quality picker lists the Representations', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/dash.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// "Best available" + the two video Representations (320x180 / 640x360).
	await waitForVariants(popup, 3);
	const options = await popup.locator('#list .row').first().locator('.quality-pick option')
		.allTextContents();
	expect(options[0]).toMatch(/best available/i);
	expect(options.join(' ')).toMatch(/640x360/);
	expect(options.join(' ')).toMatch(/320x180/);
});

test('DASH: "Best available" downloads init + segments as an .mp4', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/dash.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await waitForVariants(popup, 3);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// init (0.8 KiB) + two fMP4 segments (~295 KiB total).
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(250_000);
});
