/* Gated streams — the "the page plays it fine, the extension gets a 403"
   field case (hotlink / header gating).
   - /gated/ — a REFERER hotlink gate: a request passes only when its
     Referer names this server's own origin. The page's own requests
     (and the extension's PAGE-CONTEXT fetches) pass; the extension's
     worker-context fetches have no page Referer and are refused. The
     manifest path must therefore read the manifest AND the segments in
     the page's context.
   - /gatedhdr/ — a custom-HEADER gate: only requests carrying the
     player's token pass, so NO plain re-fetch (page or worker) can
     work. A stream row on this gate is downloadable ONLY through the
     bytes the player itself fetched: after the manifest path fails,
     the extension must fall back to capturing the player's stream.
   The gate log (the server's /status `gatedLog`) records, per request,
   which identity made it (the page's Referer? the player's token?) and
   the outcome, so a test can assert not just "it saved" but "it saved
   with the identity the gate accepts". */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState, MEDIA_BASE } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';
import { serveSaved, assertPlayable } from '../helpers/mp4.mjs';

/** Reset the shared server state (a fresh gate log) before a test. */
const resetServerState = () => {
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({}));
};

/** The gate log for one gate ('gated' / 'gatedhdr'). */
const gateLog = async (dir) => {
	const r = await fetch(MEDIA_BASE + '/status');
	const st = await r.json().catch(() => ({}));
	return (Array.isArray(st.gatedLog) ? st.gatedLog : []).filter((h) => h && h.d === dir);
};

/** The gated HLS page's media playlist segment names (parsed from the
    fixture's own playlist — no hardcoding). */
const hlsSegmentNames = () => {
	const dir = path.join(paths.assetsDir, 'gated', 'hls');
	const playlist = fs.readFileSync(path.join(dir, 'v720.m3u8'), 'utf8');
	return playlist.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
};

/** The gated-header MSE page's expected capture: the bytes the player
    appended, in order (init + the two segments). */
const expectedCapture = () => {
	const dir = path.join(paths.assetsDir, 'gatedhdr', 'mse');
	return Buffer.concat(['init.mp4', 'seg-1.m4s', 'seg-2.m4s']
		.map((n) => fs.readFileSync(path.join(dir, n))));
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

test('gated HLS: the manifest path fetches in the page context (Referer gate)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the quality picker is advanced-mode chrome
	resetServerState();

	// The gate is REAL (independent of the extension): a bare request
	// (no page Referer — the shape of the extension's worker fetch) is
	// refused, while the page's own identity passes.
	const bare = await fetch(MEDIA_BASE + '/gated/hls/master.m3u8');
	expect(bare.status, 'the gate must refuse a bare (no-Referer) request').toBe(403);
	const pageLike = await fetch(MEDIA_BASE + '/gated/hls/master.m3u8',
		{ headers: { referer: MEDIA_BASE + '/gated-hls.html' } });
	expect(pageLike.status, 'the gate must serve the page identity').toBe(200);
	await pageLike.body.cancel().catch(() => { });

	const videoPage = await openVideo('/pages/gated-hls.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// "Best available" + the two master variants. This picker can ONLY
	// be filled through the page's context (the worker's own fetch of
	// this manifest is refused), so filling it already exercises the
	// page-context manifest read.
	await waitForVariants(popup, 3);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The save is a remuxed MP4: the gated HLS stream's TS segments are
	// losslessly remuxed (H.264/AAC copy straight into the MP4). A
	// worker-context download would have 403'd on the first segment, so
	// reaching a complete, playable file here already proves the
	// page-context fetch passed the gate.
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected an .mp4 save -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size, 'the remux produced a real file').toBeGreaterThan(100_000);
	// The MP4 must have a moov and actually PLAY (video decodes, audio is
	// real signal) — not merely a file with an .mp4 name.
	await assertPlayable(ctx.context, serveSaved(paths.assetsDir, 'gated-check', fs.readFileSync(mp4.path), 'gated'));

	// The product records the remuxed .mp4 name.
	const hist = await worker.evaluate(() => chrome.storage.local.get('downloadHistory'));
	const entry = (((hist && hist.downloadHistory) || [])).find((h) => /\.mp4$/i.test(h.filename || ''));
	expect(entry, 'expected an .mp4 entry in downloadHistory -> ' + JSON.stringify(hist)).toBeTruthy();

	// And the gate saw the PAGE'S identity on the segment fetches: each
	// segment was served (200) to a request carrying the page's Referer.
	// (The browser itself never fetches these TS segments — it cannot
	// play an .m3u8 — so any page-identity 200 here is the
	// extension's page-context fetch.)
	const hits = await gateLog('gated');
	for (const name of hlsSegmentNames()) {
		const served = hits.filter((h) => h.p === `/gated/hls/${name}` && h.status === 200 && h.ref);
		expect(served.length, `${name} should have been served with the page identity`).toBeGreaterThanOrEqual(1);
	}
});

test('header-gated MSE: when no re-fetch can pass, the capture fallback saves the stream', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // keep the row's chrome as the field case had it
	resetServerState();

	// The gate is REAL and stricter than the Referer one: only the
	// player's tokened requests pass — a plain re-fetch (page OR worker)
	// is refused, so this stream is downloadable ONLY via the capture.
	const bare = await fetch(MEDIA_BASE + '/gatedhdr/mse/init.mp4');
	expect(bare.status, 'the header gate must refuse a bare request').toBe(403);
	const tokened = await fetch(MEDIA_BASE + '/gatedhdr/mse/init.mp4',
		{ headers: { 'x-stream-token': 'test-token' } });
	expect(tokened.status, 'the header gate must serve the token').toBe(200);
	await tokened.body.cancel().catch(() => { });

	const videoPage = await openVideo('/pages/gatedhdr-mse.html');
	// The player (its own tokened fetches) appends the WHOLE stream —
	// by download time the capture must already hold every byte.
	await videoPage.waitForFunction(
		() => {
			const v = document.getElementById('v1');
			return !!(v && v.buffered && v.buffered.length > 0);
		},
		undefined,
		{ timeout: 20000 },
	);

	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The row is a manifest row (its <source> names the gated playlist)
	// AND a MediaSource player — the download tries the manifest path
	// first, which fails for every identity here, and then the capture
	// fallback (full capture from the player) must save the stream.
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// The fallback save is BYTE-EXACT: the captured bytes (init +
	// segments, in the order the player appended them).
	const saved = await collectDownloads(worker, downloads);
	expect(saved.length, 'expected a save -> ' + JSON.stringify(saved)).toBeGreaterThanOrEqual(1);
	const f = saved.find((x) => /\.(mp4|ts|webm)$/i.test(x.name)) || saved[0];
	expect(
		fs.readFileSync(f.path).equals(expectedCapture()),
		'the capture fallback save must be byte-exact').toBe(true);

	// The gate log proves the manifest path really was refused for
	// BOTH identities (page context — its Referer carries, but the
	// gate wants the token — and worker context) while only the
	// player's tokened requests were served.
	const hits = await gateLog('gatedhdr');
	const manifest403 = hits.filter((h) => h.p === '/gatedhdr/hls/master.m3u8' && h.status === 403);
	expect(manifest403.length, 'expected the manifest attempts to be refused (page + worker)')
		.toBeGreaterThanOrEqual(2);
	expect(hits.some((h) => h.status === 200 && h.tok),
		'expected the player tokened fetches to be served').toBe(true);
});
