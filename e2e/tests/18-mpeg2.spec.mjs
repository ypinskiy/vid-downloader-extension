/* The MPEG-2 case: an HLS stream whose VIDEO is MPEG-2 (stream_type 0x2 —
   the codec WebCodecs cannot decode in Chromium, and the one Mediabunny's
   TS demuxer drops at demux time).

   The product's guarantee is that the download is never lost. This spec
   pins the shape the stack actually produces for such a stream (verified
   empirically against the vendored Mediabunny 1.66.5 + headless Chromium):
   the assembled TS is remuxed, the AUDIO track survives into the MP4, and
   the VIDEO track is dropped by the toolkit — so the save is a valid,
   ffprobe-clean MP4 carrying a real (non-silent) audio track and NO video
   track. A future toolkit that gains MPEG-2 support would flip the video
   assertion — that is the point of pinning it. */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';
import { serveSaved } from '../helpers/mp4.mjs';
import { assertValidMedia } from '../helpers/ffprobe.mjs';

test('MPEG-2 video in an HLS stream: the download is never lost (audio-only MP4)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/mpeg2-hls.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The row is a manifest row: the quality picker is filled from the
	// master (Best available + the single variant).
	await popup.locator('#list .row').first().locator('.quality-pick')
		.waitFor({ state: 'visible', timeout: 20000 });
	await popup.waitForFunction(
		() => {
			const sel = document.querySelector('#list .row .quality-pick');
			return sel && sel.options.length >= 2;
		},
		undefined,
		{ timeout: 20000 },
	);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The download landed: a .mp4 (the remux swapped the extension).
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(10_000);

	// ffprobe (the shared helper): a valid MP4 container, an AAC audio
	// track that survives, and NO video track — the MPEG-2 video is
	// dropped by the toolkit (WebCodecs has no MPEG-2 decoder in
	// Chromium; Mediabunny's TS demuxer skips stream_type 0x2).
	const probed = assertValidMedia(mp4.path, { video: false, audio: 'aac' });

	// The audio is REAL signal, not silence: serve the saved MP4 back and
	// decode it (the fixture is a 440 Hz tone).
	const url = serveSaved(paths.assetsDir, 'mpeg2-check', fs.readFileSync(mp4.path), 'mpeg2-audio');
	const page = await ctx.context.newPage();
	const meanAbs = await page.evaluate(async (u) => {
		const buf = await (await fetch(u)).arrayBuffer();
		const ac = new (window.AudioContext || window.webkitAudioContext)();
		const audio = await ac.decodeAudioData(buf);
		const ch = audio.getChannelData(0);
		let sum = 0;
		const step = Math.max(1, Math.floor(ch.length / 100000));
		for (let i = 0; i < ch.length; i += step) sum += Math.abs(ch[i]);
		await ac.close();
		return ch.length ? sum / Math.ceil(ch.length / step) : 0;
	}, url);
	await page.close();
	expect(meanAbs, 'the surviving audio track is not silence (mean |sample|=' + meanAbs + ')').toBeGreaterThan(0.01);

	// Sanity: the fixture itself really carries an MPEG-2 video track (the
	// test would be vacuous if the fixture had been re-encoded to H.264
	// somewhere) — and the remuxed save dropped it (asserted above).
	const segFile = fs.readdirSync(path.join(paths.assetsDir, 'mpeg2')).find((f) => /\.ts$/i.test(f));
	const fixture = assertValidMedia(path.join(paths.assetsDir, 'mpeg2', segFile), { video: 'mpeg2video', audio: 'aac' });
	expect(fixture.streams.some((s) => s.type === 'audio'), 'the fixture carries an audio track').toBe(true);
});