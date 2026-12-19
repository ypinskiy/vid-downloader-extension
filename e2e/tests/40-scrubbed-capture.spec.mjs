/* 40 — the SCRUBBED-capture case (field round 4: "playhead jumps minutes
   ahead"). The user scrubbed before clicking download, so the capture has
   holes in FRONT of and BEHIND its buffered end. The contiguous drive filled
   only forward from the end and never backfilled: the save lost [0, 10 s)
   plus every middle gap, and the players compensated for the non-zero start
   with weird edit lists. The fix is hole-driven: detect the timeline holes
   from video.buffered, seek INTO them, and stay until they fill. The saved
   file must start at ~0 with no dts hole anywhere — asserted on the actual
   packet timestamps. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

const SEEK_DIR = path.join(paths.assetsDir, 'seekhole'); // the scrubbed player reuses these assets

test.setTimeout(300_000); // the hole-fill drive walks the whole 96 s timeline back into coverage

test('a scrubbed capture is backfilled: the save starts at ~0 with no dts holes', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/scrubbed.html');
	await videoPage.waitForFunction(
		() => document.documentElement.dataset.scrubbedReady === '1',
		undefined,
		{ timeout: 30000 },
	);
	// The pre-download shape is asserted: the buffer has holes and does NOT start at 0.
	const pre = await videoPage.evaluate(() => {
		const b = document.getElementById('v1').buffered;
		const ranges = [];
		for (let i = 0; i < b.length; i++) ranges.push([b.start(i), b.end(i)]);
		return ranges;
	});
	expect(pre.length, 'the fixture buffers a scrubbed middle slice').toBeGreaterThan(0);
	expect(pre[0][0], `the buffer does NOT start at 0 (a start hole exists): ${JSON.stringify(pre)}`).toBeGreaterThan(5);

	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 240000);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const vid = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(vid, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();

	const info = JSON.parse(fs.readFileSync(path.join(SEEK_DIR, 'info.json'), 'utf8'));

	// dts_time is already in SECONDS — no timescale assumptions.
	const csv = execFileSync('ffprobe', [
		'-v', 'error', '-select_streams', 'v:0',
		'-show_entries', 'packet=dts_time', '-of', 'csv=p=0', vid.path,
	]).toString().trim().split('\n').map(Number).filter((n) => Number.isFinite(n));
	expect(csv.length, 'the video track has packets').toBeGreaterThan(50);
	expect(csv[0], 'the save starts at ~0 (the start hole was backfilled)').toBeLessThan(1.5);
	let maxGap = 0;
	for (let i = 1; i < csv.length; i++) {
		const gap = csv[i] - csv[i - 1];
		if (gap > maxGap) maxGap = gap;
	}
	expect(maxGap, `no dts hole may exceed ~2.5 s (largest: ${maxGap.toFixed(2)} s)`).toBeLessThan(2.5);
	const spanEnd = csv[csv.length - 1]; // seconds
	expect(spanEnd, 'the video reaches the timeline end').toBeGreaterThan(info.duration - 1.5);

	const streams = execFileSync('ffprobe', [
		'-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', vid.path,
	]).toString();
	expect(streams).toContain('h264');
	expect(streams).toContain('aac');
});