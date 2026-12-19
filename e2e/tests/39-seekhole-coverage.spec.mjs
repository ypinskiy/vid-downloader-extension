/* 39 — the SEEK-HOLE coverage case (field round 3: "downloaded, but does not
   play correctly"). The player appends only around its playhead and cancels
   in-flight fetches on a seek — what a real site player does over a network.
   A downloader that hops forward into unbuffered territory leaves every
   skipped region a HOLE (the field file had 47+ gaps of 60-100 s each and the
   video stopped 35 min in). The fix keeps playback contiguous at the buffered
   edge (a backward nudge re-arms fetch-on-seek players without skipping), so
   the save covers the WHOLE timeline with no dts holes — asserted here on the
   saved file's actual packet timestamps. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

const SEEK_DIR = path.join(paths.assetsDir, 'seekhole');

test.setTimeout(150_000); // the contiguous drive walks the timeline under the default 60 s cap

test('a seek-hole player is covered: the save plays through with no dts holes', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/seekhole.html');
	await videoPage.waitForFunction(
		() => document.documentElement.dataset.seekholeReady === '1',
		undefined,
		{ timeout: 30000 },
	);
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000); // the contiguous drive walks the ~8 s timeline
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const vid = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(vid, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();

	const info = JSON.parse(fs.readFileSync(path.join(SEEK_DIR, 'info.json'), 'utf8'));
	expect(info.count, 'the fixture generated segments').toBeGreaterThan(5);

	// Packet continuity: consecutive video dts must never gap more than ~2.5 s
	// (segments are ~1 s). Pre-fix this is where the field file failed: 47+
	// gaps of 60-100 s. ALSO span: the last packet must reach the timeline end
	// — a hole-riddled save can still END late while missing whole middles.
	// dts_time: SECONDS already — no timescale assumptions.
	const csv = execFileSync('ffprobe', [
		'-v', 'error', '-select_streams', 'v:0',
		'-show_entries', 'packet=dts_time', '-of', 'csv=p=0', vid.path,
	]).toString().trim().split('\n').map(Number).filter((n) => Number.isFinite(n));
	expect(csv.length, 'the video track has packets').toBeGreaterThan(50);
	let maxGap = 0;
	for (let i = 1; i < csv.length; i++) {
		const gap = csv[i] - csv[i - 1];
		if (gap > maxGap) maxGap = gap;
	}
	expect(maxGap, `no dts hole may exceed ~2.5 s (largest: ${maxGap.toFixed(2)} s)`).toBeLessThan(2.5);
	const spanEnd = csv[csv.length - 1]; // dts_time is already in seconds
	expect(spanEnd, 'the video reaches the timeline end').toBeGreaterThan(info.duration - 1.5);

	// Both tracks survive (muxed single-buffer capture -> direct save).
	const streams = execFileSync('ffprobe', [
		'-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', vid.path,
	]).toString();
	expect(streams).toContain('h264');
	expect(streams).toContain('aac');
});