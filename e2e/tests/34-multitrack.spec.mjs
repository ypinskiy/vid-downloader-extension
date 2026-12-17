/* 34 — the multi-track capture warning badge.
   A player that appends video and audio as SEPARATE SourceBuffers (the common
   separate-buffer MSE shape — the eporner field case behind the "13-hour file"
   report) produces a capture that concatenates two fMP4 tracks into one byte
   stream. The saved file can be malformed (a wrong duration, playback that
   stops early), so the row must carry a "multi-track" warning badge — the user
   needs to know BEFORE downloading. A single muxed SourceBuffer (the fixture
   default) must NOT show it. The badge is an actionable data-integrity warning,
   so it renders in BOTH row modes (minimal mode otherwise shows only length). */
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import fs from 'node:fs';
import { paths } from '../helpers/paths.mjs';
import { probe } from '../helpers/ffprobe.mjs';
import { moovDurationSeconds, serveSaved, assertPlayable } from '../helpers/mp4.mjs';

const A = paths.assetsDir;
const MT_BADGE = 'multi-track';

test('a separate-buffer (multi-track) MSE row shows the warning badge', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true, language: 'en' });
	const videoPage = await openVideo('/pages/multitrack.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	// The two SourceBuffer types arrive at sourceopen (deferred appends), then
	// the videosMetaChanged push re-scans the row — the badge lands async.
	const mt = row.locator('span.badge', { hasText: MT_BADGE }).first();
	await expect(mt, 'the two-buffer capture must show the multi-track badge')
		.toBeVisible({ timeout: 20000 });
	// The tooltip explains the risk (the save may be malformed).
	await expect(mt, 'the badge carries the explanatory tooltip')
		.toHaveAttribute('title', /malformed|concatenated|separate tracks/i);
});

test('a single muxed-buffer MSE row does NOT show the badge', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true, language: 'en' });
	// mse.html appends one MUXED SourceBuffer (video+audio in one codec string)
	// — one track, a valid save, no warning.
	const videoPage = await openVideo('/pages/mse.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	await expect(row.locator('span.badge', { hasText: MT_BADGE }),
		'a single muxed SourceBuffer must not show the multi-track badge')
		.toHaveCount(0);
});

test('the badge shows in minimal (default) mode too', async ({ openVideo, openPopup, worker }) => {
	// The field report's user was in DEFAULT mode and got a broken file with no
	// warning — the data-integrity badge must be visible without advanced mode.
	await setSettings(worker, { showAdvanced: false, language: 'en' });
	const videoPage = await openVideo('/pages/multitrack.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	await expect(row.locator('span.badge', { hasText: MT_BADGE }).first(),
		'the data-integrity warning must show even in minimal mode')
		.toBeVisible({ timeout: 20000 });
});

test('the multi-track capture SAVES as one valid multi-track MP4 (the 13-hour fix)', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
	await setSettings(worker, { showAdvanced: true, language: 'en' });
	const videoPage = await openVideo('/pages/multitrack.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The row must carry the multi-track badge before the download (both
	// SourceBuffer types detected — mimeTypes.length > 1 is the merge's
	// trigger signal too). The badge lands async (videosMetaChanged push).
	const row = popup.locator('#list .row').first();
	await expect(row.locator('span.badge', { hasText: MT_BADGE }).first())
		.toBeVisible({ timeout: 20000 });

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The product's own record: a .mp4 (the merge saves MP4), kind video.
	const hist = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []));
	expect(hist.length, 'history records the save').toBeGreaterThan(0);
	expect(hist[0].filename).toMatch(/\.mp4$/i);
	expect(hist[0].kind).toBe('video');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'a .mp4 was saved -> ' + JSON.stringify(saved)).toBeTruthy();
	const bytes = fs.readFileSync(mp4.path);

	// BOTH tracks survive the merge, losslessly: an h264 VIDEO track and an
	// aac AUDIO track. The raw two-track concatenation this replaces LOST the
	// audio track (ffprobe listed only one stream) — so this assertion alone
	// proves the merge ran (a raw fallback would fail it).
	const probed = probe(mp4.path);
	const v = probed.streams.find((s) => s.type === 'video');
	const a = probed.streams.find((s) => s.type === 'audio');
	expect(v, 'the merged file carries a VIDEO track').toBeTruthy();
	expect(v.codec, 'the video track is h264').toBe('h264');
	expect(a, 'the merged file carries an AUDIO track').toBeTruthy();
	expect(a.codec, 'the audio track is aac').toBe('aac');

	// The DURATION regression — the "13-hour file" report. The raw
	// concatenation reported a garbage duration (the parser read across the
	// two moovs); the merged MP4 reports the source's real ~3s (video 3.0s,
	// audio 3.02s). A tight window pins the fix: the garbage values (8.68s in
	// the local repro, 13h in the field) are far outside it.
	expect(probed.duration, 'duration is the real ~3s, not garbage').toBeGreaterThan(2.0);
	expect(probed.duration, 'duration is not the concatenated garbage').toBeLessThan(5.0);
	const moovDur = moovDurationSeconds(bytes);
	expect(moovDur, 'the moov reports a length').not.toBeNull();
	expect(moovDur, 'the moov length is the real ~3s').toBeGreaterThan(2.0);

	// And it actually PLAYS: a picture decodes AND the audio is a real
	// non-silent tone. The raw concatenation decoded with "Invalid NAL unit
	// size" corruption and no audio — assertPlayable fails on it.
	await assertPlayable(ctx.context, serveSaved(A, 'mt-check', bytes, 'merged'));
});