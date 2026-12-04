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
import { collectDownloads } from '../helpers/browser.mjs';

const A = paths.assetsDir;
const read = (rel) => fs.readFileSync(path.join(A, rel));
// What both paths must produce: the init segment (ftyp+moov) leading,
// then the segments in playlist order.
const expected = () =>
	Buffer.concat([read('mse/init.mp4'), read('mse/seg-1.m4s'), read('mse/seg-2.m4s')]);

/** ISO boxes in [start, end): [{ type, off, size }] (top-level or a
    container's payload). */
function boxes(buf, start, end) {
	const out = [];
	let off = start;
	while (off + 8 <= end) {
		const size = buf.readUInt32BE(off);
		const type = buf.toString('latin1', off + 4, off + 8);
		let real = size;
		if (size === 1) real = Number(buf.readBigUInt64BE(off + 8));
		else if (size === 0) real = end - off;
		if (real < 8) break;
		out.push({ type, off, size: real });
		off += real;
	}
	return out;
}

/** The moov's mvhd duration in seconds — the value a player or an OS
    property panel reads for the "length". null when there is no moov. */
function moovDurationSeconds(buf) {
	const moov = boxes(buf, 0, buf.length).find((b) => b.type === 'moov');
	if (!moov) return null;
	const mvhd = boxes(buf, moov.off + 8, moov.off + moov.size).find((b) => b.type === 'mvhd');
	if (!mvhd) return null;
	const v1 = buf[mvhd.off + 8] === 1;
	const base = mvhd.off + 12;
	const tsOff = v1 ? base + 16 : base + 8;
	const timescale = buf.readUInt32BE(tsOff);
	const dur = v1 ? Number(buf.readBigUInt64BE(tsOff + 4)) : buf.readUInt32BE(tsOff + 4);
	return timescale > 0 ? dur / timescale : null;
}

/** The playlist's declared total (the #EXTINF sum) — the value the
    product writes into the moov. Read from the fixture so the assertion
    stays self-consistent if the fixture is regenerated. */
function extinfTotal() {
	const text = fs.readFileSync(path.join(A, 'cmaf', 'media.m3u8'), 'utf8');
	let total = 0;
	for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) total += Number(m[1]) || 0;
	return total;
}

/** Serve the saved bytes back from the assets dir (the media server maps
    any path under the assets dir). */
function serveSaved(bytes, tag) {
	const dir = path.join(A, 'cmaf-check');
	fs.mkdirSync(dir, { recursive: true });
	const name = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e9)}.mp4`;
	fs.writeFileSync(path.join(dir, name), bytes);
	return MEDIA_BASE + '/cmaf-check/' + name;
}

/** Real playability, not a size check: the file must decode a picture
    (the video track is defined and works) AND carry a NON-SILENT audio
    track (the fixture is a 440 Hz tone — a save with the audio bytes
    missing, or the track definitions missing, fails here). */
async function assertPlayable(context, url) {
	const page = await context.newPage();
	const res = await page.evaluate(async (u) => {
		const video = document.createElement('video');
		video.muted = true;
		video.preload = 'auto';
		video.src = u;
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(
				`video did not reach loadeddata (readyState=${video.readyState}, error=${video.error && video.error.code})`)), 20000);
			video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
			video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('video error code ' + (video.error && video.error.code))); }, { once: true });
		});
		const out = { width: video.videoWidth, height: video.videoHeight };
		try {
			const buf = await (await fetch(u)).arrayBuffer();
			const ac = new (window.AudioContext || window.webkitAudioContext)();
			const audio = await ac.decodeAudioData(buf);
			const ch = audio.getChannelData(0);
			let sum = 0, n = 0;
			const step = Math.max(1, Math.floor(ch.length / 100000));
			for (let i = 0; i < ch.length; i += step) { sum += Math.abs(ch[i]); n++; }
			out.audio = { length: audio.length, sampleRate: audio.sampleRate, meanAbs: n ? sum / n : 0 };
			await ac.close();
		} catch (e) {
			out.audioError = String((e && e.message) || e);
		}
		return out;
	}, url);
	await page.close();
	expect(res.width, 'decodes a picture (video track defined)').toBeGreaterThan(0);
	expect(res.height, 'decodes a picture (video track defined)').toBeGreaterThan(0);
	expect(res.audioError, 'audio track decodes: ' + (res.audioError || 'ok')).toBeUndefined();
	expect(res.audio.length, 'audio has samples').toBeGreaterThan(0);
	expect(res.audio.meanAbs, 'audio is not silence (mean |sample|=' + res.audio.meanAbs + ')').toBeGreaterThan(0.01);
}

test('CMAF HLS: the manifest path saves init + segments, byte-exact and playable', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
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
	await assertPlayable(ctx.context, serveSaved(bytes, 'manifest'));
});

test('CMAF capture: appends racing the content script are not lost (byte-exact, audio badge)', async ({ ctx, worker, downloads, openVideo, openPopup }) => {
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
	await assertPlayable(ctx.context, serveSaved(bytes, 'capture'));
});
