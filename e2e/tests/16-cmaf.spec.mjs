/* CMAF HLS (fMP4 + #EXT-X-MAP init segment).
   Regression for a real-world save that would not play: a CMAF stream's
   media playlist names its init segment (the moov with the track
   definitions) with #EXT-X-MAP, and the extension used to ignore that
   tag — the save was the bare media segments concatenated, with NO
   moov, so nothing could decode it. The TS fixture never exposed this:
   TS segments are self-contained. The DASH path already prepends its
   initialization segment; HLS must do the same.
   The follow-up field report: the save then PLAYED but showed "no
   length" in every player and the OS property panel. Cause: a live
   muxer writes the moov's durations (mvhd, tkhd, mdhd) as ZERO — the
   file is valid and playable, but the length metadata is absent. The
   product now writes the playlist's declared total into those atoms
   (shared/fmp4.js, applied on both the worker and page-context paths),
   and this spec asserts the saved file reports a real, correct length.
   Plus the capture-path twin: a fast player (hls.js on a CDN) appends
   the init and first segments BEFORE the content script's
   document_idle listener is up — the hook must hold those early posts
   until the content script announces itself, so the capture stays
   byte-exact and the row's audio badge survives the race. */
import { test, expect, waitForRows, clickDownload, waitForSettled, settledState, MEDIA_BASE } from './fixtures.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../helpers/paths.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { boxes, moovDurationSeconds, serveSaved, assertPlayable } from '../helpers/mp4.mjs';

const A = paths.assetsDir;
const read = (rel) => fs.readFileSync(path.join(A, rel));
// What both paths must produce: the init segment (ftyp+moov) leading,
// then the segments in playlist order.
const expected = () =>
	Buffer.concat([read('mse/init.mp4'), read('mse/seg-1.m4s'), read('mse/seg-2.m4s')]);

/** The playlist's declared total (the #EXTINF sum) — the value the
    product writes into the moov. Read from the fixture so the assertion
    stays self-consistent if the fixture is regenerated. */
function extinfTotal() {
	const text = fs.readFileSync(path.join(A, 'cmaf', 'media.m3u8'), 'utf8');
	let total = 0;
	for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) total += Number(m[1]) || 0;
	return total;
}

test('CMAF HLS: the manifest path saves init + segments, byte-exact and playable', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	const videoPage = await openVideo('/pages/cmaf.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	// The quality picker: "Best available" + the one variant.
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

	// The product's own record: a .mp4 named from the row (the user's
	// file landed as .mp4 — the extension must not follow the playlist).
	const hist = await worker.evaluate(async () =>
		(((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []));
	expect(hist.length, 'history records the save').toBeGreaterThan(0);
	expect(hist[0].filename).toMatch(/\.mp4$/i);
	expect(hist[0].kind).toBe('video');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'a .mp4 was saved -> ' + JSON.stringify(saved)).toBeTruthy();
	const bytes = fs.readFileSync(mp4.path);

	// The init (ftyp+moov) must LEAD the stream and the segments follow
	// in playlist order, byte-exact. Pre-fix the file was the bare
	// segments (no moov) — exactly the unplayable shape from the field.
	const want = expected();
	expect(bytes.length, 'size matches init + segments').toBe(want.length);
	const moov = boxes(bytes, 0, bytes.length).find((b) => b.type === 'moov');
	expect(moov, 'the moov is present and leads the stream').toBeTruthy();
	const content = bytes.subarray(moov.off + moov.size);
	const wantContent = Buffer.concat([read('mse/seg-1.m4s'), read('mse/seg-2.m4s')]);
	expect(Buffer.compare(content, wantContent) === 0,
		'segments byte-exact after the moov (in playlist order)').toBe(true);

	// And the moov must carry the stream's REAL length — the "no length"
	// field report: a live muxer writes the moov's durations as zero, so
	// players and the OS property panel show nothing. The product writes
	// the playlist's declared total (the #EXTINF sum) into it.
	const dur = moovDurationSeconds(bytes);
	const wantTotal = extinfTotal();
	expect(dur, 'the moov now reports a length').not.toBeNull();
	expect(dur, 'length is non-zero').toBeGreaterThan(0);
	expect(Math.abs(dur - wantTotal),
		`moov length matches the playlist total (got ${dur}s, want ${wantTotal}s)`).toBeLessThan(0.05);

	// And it must actually PLAY: video decodes, audio is real signal.
	await assertPlayable(ctx.context, serveSaved(A, 'cmaf-check', bytes, 'manifest'));
});

test('CMAF capture: appends racing the content script are not lost (byte-exact, audio badge)', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
	await setSettings(worker, { showAdvanced: true }); // the audio badge is advanced-mode chrome
	const videoPage = await openVideo('/pages/early-mse.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The SourceBuffer type must have reached the row despite the early
	// appends (it is the "♪ audio" badge's source): a lost type would
	// leave the row without any audio badge at all.
	const row = popup.locator('#list .row').first();
	await row.locator('span.badge', { hasText: '♪ audio' }).first()
		.waitFor({ state: 'visible', timeout: 15000 });
	expect(await row.locator('span.badge', { hasText: 'no audio' }).count(), 'no false "no audio" badge').toBe(0);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'a .mp4 was saved -> ' + JSON.stringify(saved)).toBeTruthy();
	const bytes = fs.readFileSync(mp4.path);

	// The capture must be byte-exact — the INIT included (pre-fix it
	// raced ahead of the content script's listener and was dropped,
	// leaving the same no-moov shape as the manifest bug).
	const want = expected();
	expect(bytes.length, 'size matches init + segments').toBe(want.length);
	expect(Buffer.compare(bytes, want) === 0, 'init + segments, byte-exact').toBe(true);

	// ...and play (the init's track definitions are what make it so).
	await assertPlayable(ctx.context, serveSaved(A, 'cmaf-check', bytes, 'capture'));
});
