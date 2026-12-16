/* The "plays fine, downloads 403" field case on a gated STREAM (the
   direct-URL twin of 32-gated-noacao, one level up): a REFERER-gated CDN
   that sends NO Access-Control-Allow-Origin, serving an HLS/DASH manifest
   + segments. Every extension identity is refused —

   - the <video> element would play a real player's stream (media requests
     carry the page's Referer; not CORS-checked),
   - the PAGE-CONTEXT manifest read is CORS-blocked (no ACAO — the request
     itself passes the gate, the response is unreadable),
   - the worker's plain manifest/segment fetches 403 (no Referer — fetch()
     cannot set the forbidden header itself).

   The product's answer (the same DNR cure as the direct-URL path, built
   for the stream walk): the content script piggybacks its frame's origin
   (pageRef) on its streamFetchText replies; the worker's manifest fetch
   and segment walk retry refused (401/403) fetches with the page's
   Referer injected via ONE origin-scoped temporary DNR session rule
   (makeRefererGate — installed on the first refusal, covering the whole
   walk, disposed when it settles). The quality picker (listStreamVariants)
   gets the same cure on its worker fallback.

   The fixture reproduces the cross-origin shape deterministically: the
   page loads from http://localhost:<port>/ and the stream lives under the
   OTHER loopback name http://127.0.0.1:<port>/gatednoacao/ (the gate
   sends no ACAO — the /gatednoacao/ server endpoint).

   Two tests: the gated HLS stream (picker fills through the cured worker
   fallback; the save is a remuxed, playable .mp4) and the gated DASH
   stream (init + fMP4 segments; the save is a playable .mp4 with its
   moov). */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState, MEDIA_BASE } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';
import { serveSaved, assertPlayable, boxes } from '../helpers/mp4.mjs';

/* The page's origin must differ from the media's (localhost vs 127.0.0.1)
   so the page-context manifest read is genuinely cross-origin — the
   gate's loopback-equivalence check still admits the Referer. */
const LOCALHOST_BASE = MEDIA_BASE.replace('127.0.0.1', 'localhost');

/** Reset the shared server state (a fresh gate log) before a test. */
const resetServerState = () => {
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({}));
};

/** The gate log entries for the no-ACAO gate (d='gatednoacao'). */
async function noAcaoLog() {
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	return (Array.isArray(st.gatedLog) ? st.gatedLog : []).filter((h) => h && h.d === 'gatednoacao');
}

/** The gated HLS page's best-variant segment names (parsed from the
    fixture's own playlist — no hardcoding). */
const hlsSegmentNames = () => {
	const playlist = fs.readFileSync(path.join(paths.assetsDir, 'gatednoacao', 'hls', 'v720.m3u8'), 'utf8');
	return playlist.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
};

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

test('gated HLS stream (no CORS): the worker fetches pass with the page Referer injected (DNR)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	resetServerState();

	// The gate is REAL (independent of the extension): a bare request
	// (no page Referer — the shape of the extension's worker fetch) is
	// refused, while the page's own identity passes.
	const bare = await fetch(MEDIA_BASE + '/gatednoacao/hls/master.m3u8');
	expect(bare.status, 'the gate must refuse a bare (no-Referer) request').toBe(403);
	const pageLike = await fetch(MEDIA_BASE + '/gatednoacao/hls/master.m3u8',
		{ headers: { referer: LOCALHOST_BASE + '/pages/gated-stream-noacao.html' } });
	expect(pageLike.status, 'the gate must serve the page identity').toBe(200);
	await pageLike.body.cancel().catch(() => { });

	const videoPage = await openVideo(LOCALHOST_BASE + '/pages/gated-stream-noacao.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// "Best available" + the two master variants. The picker can ONLY be
	// filled through the cured worker fallback (the page-context read is
	// CORS-blocked — no ACAO), so filling it already exercises the
	// Referer-injected manifest fetch.
	await waitForVariants(popup, 3);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);
	expect(await settledState(popup, 0)).toBe('done');

	// The save is a remuxed MP4: the gated HLS stream's TS segments are
	// losslessly remuxed (H.264/AAC copy straight into the MP4). Without
	// the Referer injection the worker walk would have died at the first
	// refusal, so reaching a complete, playable file here already proves
	// the manifest AND every segment fetch passed the gate.
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 save -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size, 'the remux produced a real file').toBeGreaterThan(100_000);
	// The MP4 must have a moov and actually PLAY (video decodes, audio is
	// real signal) — not merely a file with an .mp4 name.
	await assertPlayable(ctx.context, serveSaved(paths.assetsDir, 'stream33-check', fs.readFileSync(mp4.path), 'gated-stream'));

	// The product records the remuxed .mp4 name.
	const hist = await worker.evaluate(() => chrome.storage.local.get('downloadHistory'));
	const entry = (((hist && hist.downloadHistory) || [])).find((h) => /\.mp4$/i.test(h.filename || ''));
	expect(entry, 'expected an .mp4 entry in downloadHistory -> ' + JSON.stringify(hist)).toBeTruthy();

	// And the gate saw the Referer-carrying fetches on the SEGMENTS: each
	// segment was served (200) to a request carrying a Referer. (The
	// browser itself never fetches these TS segments — it cannot play an
	// .m3u8 — so any Referer-carrying 200 here is the extension's
	// DNR-injected worker fetch.)
	const hits = await noAcaoLog();
	for (const name of hlsSegmentNames()) {
		const served = hits.filter((h) => h.p === `/gatednoacao/hls/${name}` && h.status === 200 && h.ref);
		expect(served.length, `${name} should have been served to a Referer-carrying request`).toBeGreaterThanOrEqual(1);
	}
});

test('gated DASH stream (no CORS): init + segments land through the same Referer injection', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true });
	resetServerState();

	const bare = await fetch(MEDIA_BASE + '/gatednoacao/dash/stream.mpd');
	expect(bare.status, 'the gate must refuse a bare (no-Referer) request').toBe(403);
	const pageLike = await fetch(MEDIA_BASE + '/gatednoacao/dash/stream.mpd',
		{ headers: { referer: LOCALHOST_BASE + '/pages/gated-dash-noacao.html' } });
	expect(pageLike.status, 'the gate must serve the page identity').toBe(200);
	await pageLike.body.cancel().catch(() => { });

	const videoPage = await openVideo(LOCALHOST_BASE + '/pages/gated-dash-noacao.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);
	expect(await settledState(popup, 0)).toBe('done');

	// The DASH save: the init (ftyp+moov) leads, then the fMP4 fragments
	// — a playable .mp4 (no remux needed; the segments are already MP4-
	// shaped). The moov presence is asserted structurally too (the "plays
	// but no length" class of bug).
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 save -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size, 'the save produced a real file (init + two fMP4 fragments)').toBeGreaterThan(250_000);
	const bytes = fs.readFileSync(mp4.path);
	const types = boxes(bytes, 0, bytes.length).map((b) => b.type);
	expect(types, 'the save must lead with the init segment (ftyp + moov)').toContain('ftyp');
	expect(types).toContain('moov');
	// requireAudio:false — the DASH fixture is built from video-silent.mp4
	// (no audio track): the picture must decode, and there is no audio to
	// check (decodeAudioData rightly refuses an audio-less file).
	await assertPlayable(ctx.context, serveSaved(paths.assetsDir, 'stream33-dash-check', bytes, 'gated-dash'), { requireAudio: false });

	const hist = await worker.evaluate(() => chrome.storage.local.get('downloadHistory'));
	const entry = (((hist && hist.downloadHistory) || [])).find((h) => /\.mp4$/i.test(h.filename || ''));
	expect(entry, 'expected an .mp4 entry in downloadHistory -> ' + JSON.stringify(hist)).toBeTruthy();

	// The gate served the init AND both fragments to Referer-carrying
	// requests (the DNR rule covers the whole walk from the first
	// refusal on).
	const hits = await noAcaoLog();
	for (const name of ['init.mp4', 'seg-1.m4s', 'seg-2.m4s']) {
		const served = hits.filter((h) => h.p === `/gatednoacao/dash/${name}` && h.status === 200 && h.ref);
		expect(served.length, `${name} should have been served to a Referer-carrying request`).toBeGreaterThanOrEqual(1);
	}
});