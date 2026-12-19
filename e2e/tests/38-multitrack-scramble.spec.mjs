/* 38 — the SCRAMBLED multi-track capture (the thotsauce "13-hour file" field
   case, at fixture scale). The player appends its video segments OUT OF ORDER
   (seg-2 before seg-1 — a seek-driven re-buffer) and RE-APPENDS a segment
   (the exact bytes again), while audio lives on its own SourceBuffer. The
   capture of that shape has baseMediaDecodeTime regressions, which Mediabunny's
   MP4 muxer rejects ("Timestamps cannot be smaller than the largest timestamp
   of the previous GOP") — pre-fix the merge failed and the RAW interleaved
   fallback saved: unparseable, garbage duration, playback that stops early.
   The fix repairs the fragment order BEFORE demux (shared/fmp4.js
   repairFragmentOrder: dedupe re-appends + stable-sort by tfdt, keeping each
   fragment's internal decode order), so the merge now succeeds and the save is
   one valid multi-track MP4 with the real ~3s duration. */
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import fs from 'node:fs';
import { paths } from '../helpers/paths.mjs';
import { probe } from '../helpers/ffprobe.mjs';
import { serveSaved, assertPlayable } from '../helpers/mp4.mjs';

const A = paths.assetsDir;

test('a scrambled multi-track capture saves as one valid MP4 (the sort + dedupe fix)', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
	const videoPage = await openVideo('/pages/multitrack-scramble.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The two SourceBuffer types make this a multi-track capture (the merge's
	// trigger signal, and the badge's) — the badge lands async via the
	// videosMetaChanged push.
	const row = popup.locator('#list .row').first();
	await expect(row.locator('span.badge', { hasText: 'multi-track' }).first(),
		'the two-buffer capture must show the multi-track badge')
		.toBeVisible({ timeout: 20000 });

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'a .mp4 was saved -> ' + JSON.stringify(saved)).toBeTruthy();

	// The merge RAN: the RAW interleaved fallback is two fMP4 tracks jammed
	// into one byte stream (ffprobe reads it as video-only garbage at best);
	// a clean h264 + aac pair proves the repair + merge produced a real file.
	const probed = probe(mp4.path);
	const v = probed.streams.find((s) => s.type === 'video');
	const a = probed.streams.find((s) => s.type === 'audio');
	expect(v, 'the merged file carries a VIDEO track').toBeTruthy();
	expect(v.codec, 'the video track is h264').toBe('h264');
	expect(a, 'the merged file carries an AUDIO track').toBeTruthy();
	expect(a.codec, 'the audio track is aac').toBe('aac');

	// The real ~3s timeline — not the out-of-order capture's broken reading,
	// and not the concatenated garbage duration of the raw fallback.
	expect(probed.duration, 'duration is the real ~3s').toBeGreaterThan(2.0);
	expect(probed.duration, 'duration is bounded (no scramble garbage)').toBeLessThan(6.0);

	// And it actually PLAYS: a picture decodes and the audio is a real
	// non-silent tone (the raw fallback fails assertPlayable).
	await assertPlayable(ctx.context, serveSaved(A, 'mt-scramble-check', fs.readFileSync(mp4.path), 'merged'));
});