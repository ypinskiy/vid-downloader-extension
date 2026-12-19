/* Pins the instance-level appendBuffer hook (commit 55fff2d) — the eporner
   "capture is empty" field case on a multi-track row.

   The capture relies on a document_start override of
   SourceBuffer.prototype.appendBuffer. A player library that REPLACES that
   prototype method afterwards (saving its own native reference and calling
   it through — the eporner shape) destroys the override: mse-type still
   arrives (the addSourceBuffer hook is untouched, so the row looks like a
   healthy MSE row) but no bytes are captured, and the download dies with
   errCaptureEmpty ("play the video briefly"). The fix: mse-hook.js sets an
   instance-level OWN-property appendBuffer in its addSourceBuffer hook — an
   own property shadows any prototype-level replacement in JS property
   lookup, so the capture survives.

   Fixture hijack-mse.html simulates it faithfully: the page grabs the NATIVE
   appendBuffer from a fresh iframe realm (what a library that captured the
   ref before injection would hold) and overwrites the prototype with a
   wrapper calling that native — bypassing the extension's prototype hook
   entirely. Pre-fix: playback works, capture is blind, the download fails.
   Post-fix: the instance hook catches every append and the save is
   byte-exact (the same init + seg-1 + seg-2 concatenation mse.html pins). */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

function expectedCapture(...segments) {
	return Buffer.concat(segments.map((n) => fs.readFileSync(path.join(paths.assetsDir, 'mse', n))));
}

test('a player that replaces SourceBuffer.prototype.appendBuffer does not blind the capture — byte-exact save', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/hijack-mse.html');

	// The page appended everything (buffered range grew to the ~3 s fixture).
	await videoPage.waitForFunction(() => {
		const v = document.getElementById('v1');
		return v.buffered.length > 0 && v.buffered.end(v.buffered.length - 1) >= 2.9;
	}, undefined, { timeout: 30000 });

	// The hijack is real: the page's replacement wrapper is installed on the
	// prototype. (With the instance hook in place it must NEVER be reached for
	// our appends — asserted below; pre-fix it was the ONLY append path and
	// the capture saw nothing.)
	const protoHijacked = await videoPage.evaluate(() => window.__pvProtoCalls !== undefined);
	expect(protoHijacked, 'fixture did not install the hijack').toBe(true);

	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	// Pre-fix this settled 'error' with errCaptureEmpty ("The capture is
	// empty — play the video briefly…") despite the player having appended.
	expect(await settledState(popup, 0)).toBe('done');

	// The page's prototype replacement never saw our appends: the capture went
	// through the instance-level own-property hook, not the (hijacked) chain.
	const protoCalls = await videoPage.evaluate(() => window.__pvProtoCalls);
	expect(protoCalls, 'the page wrapper must not be on the capture path').toBe(0);

	// The saved file is EXACTLY what the page appended (init + both segments,
	// in order) — a blind capture would have failed above; a partial one fails
	// here.
	const saved = await collectDownloads(worker, downloads);
	expect(saved.length, JSON.stringify(saved)).toBe(1);
	const expected = expectedCapture('init.mp4', 'seg-1.m4s', 'seg-2.m4s');
	const actual = fs.readFileSync(saved[0].path);
	expect(actual.equals(expected), 'saved bytes must equal the appended capture').toBe(true);
});