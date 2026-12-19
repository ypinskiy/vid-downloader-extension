/* The partial-capture field case (eporner, "44 s of a 74-minute video"):
   an MSE player that only appends its buffered prefix must still save the
   WHOLE stream — the downloader auto-drives the player through the
   remaining timeline when the capture would be partial (no toggle, no
   setting: the minimal-mode default). And a MediaSource with NOTHING
   appended fails with the actionable "play the video briefly" message,
   never the strategy chain's bare "Failed to fetch". */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

/** The expected capture = the bytes the MSE page appended, in order. */
function expectedCapture(...segments) {
	return Buffer.concat(segments.map((n) => fs.readFileSync(path.join(paths.assetsDir, 'mse', n))));
}

test('a partial capture auto-drives: the save is the WHOLE stream, not the buffered prefix', async ({ openVideo, openPopup, worker, downloads }) => {
	// Defaults: fullCapture OFF, minimal row (no toggle) — the exact state
	// the field report downloaded from.
	await setSettings(worker, { fullCapture: false, showAdvanced: false });
	const videoPage = await openVideo('/pages/partial.html');
	// The player appends its ~1 s prefix (init + seg-1 of a declared 3 s
	// timeline) and then STOPS — the rest arrives only on a seek, which
	// nothing but the drive performs.
	await videoPage.waitForFunction(
		() => document.documentElement.dataset.partialReady === '1',
		undefined,
		{ timeout: 30000 },
	);
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 90000); // the drive adds a couple of passes
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const vid = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(vid, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	// The byte-exact FULL capture (init + seg-1 + seg-2). Without the
	// auto-drive the save would be the ~1 s prefix (init + seg-1): the
	// fixture appends seg-2 ONLY on a seek, so these bytes can exist in
	// the file if and only if the drive ran and the player answered it.
	const expected = expectedCapture('init.mp4', 'seg-1.m4s', 'seg-2.m4s');
	expect(fs.readFileSync(vid.path).equals(expected), 'the save must be the whole stream, not the buffered prefix').toBe(true);
});

test('a MediaSource with nothing appended fails cleanly, not with "Failed to fetch"', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/nostart.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await new Promise((r) => setTimeout(r, 1500)); // let the hook's queued type post land (rec exists, 0 bytes)

	// The failure now comes AFTER the warm-up drive runs (a muted play() and a
	// ~15 s wait for appends that never come — the extension tries to capture
	// itself before asking the user to play).
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 45000);
	expect(await settledState(popup, 0)).toBe('error');

	// The actionable message ("play the video briefly") — NOT the bare
	// "Failed to fetch" a MediaSource blob: URL's fetch dies with.
	const title = await popup.locator('#list .row').first().locator('button.download').getAttribute('title');
	expect(title, 'the error must be actionable').toMatch(/briefly|play the video/i);

	const saved = await collectDownloads(worker, downloads);
	expect(saved.find((f) => f.state === 'complete'), 'nothing should be complete').toBeUndefined();
});

test('a cold player is DRIVEN: downloading without ever playing saves the capture (the thotsauce retry case)', async ({ openVideo, openPopup, worker, downloads }) => {
	// The field case: every download attempt died with errCaptureEmpty because
	// the user clicked download before the player started buffering — the
	// extension failed and asked THEM to play. Now the warm-up drive plays it
	// (muted, no gesture) and waits for the appends itself.
	const videoPage = await openVideo('/pages/coldstart.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await new Promise((r) => setTimeout(r, 1500)); // let the hook's queued type post land (rec exists, 0 bytes)

	// Nothing has been appended — and NOTHING may play until the warm-up drives it.
	const started = await videoPage.evaluate(() => document.getElementById('v1').paused);
	expect(started, 'the fixture must start out unplayed').toBe(true);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 60000); // warm-up (<=15 s) + capture + save
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const vid = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(vid, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	// The byte-exact capture (init + both segments): these bytes can only exist
	// if the warm-up's muted play() released the player's appends.
	const expected = Buffer.concat(['init.mp4', 'seg-1.m4s', 'seg-2.m4s']
		.map((n) => fs.readFileSync(path.join(paths.assetsDir, 'mse', n))));
	expect(fs.readFileSync(vid.path).equals(expected),
		'the save must be the capture the warm-up released').toBe(true);
});