/* The rendition-only token rotation field case — the hang that started the
   report: the site's player rotates its admission token CONTINUOUSLY on
   RENDITION urls (a different URL shape than the manifest) and never
   re-fetches the master playlist, so the family-keyed token observation
   never matched the registered download family and the walk hung until the
   page was refreshed. The product's responses, pinned below:

   1. CROSS-SHAPE matching: an observation on a rendition-shaped URL carries
      the SAME stable admission identity (admission_epoch + members[0].
      video_id) as the manifest's token, so it re-arms the paused
      accumulation — the download completes across token lifetimes and saves
      exactly ONE complete, byte-exact video. (rendHits on /status proves the
      observations really came from the rendition shape.)

   2. The FRESH-TOKEN START SWAP: the download starts on a manifest URL whose
      token is ALREADY dead (the field report: the page sat open long enough
      for the admission to expire before the click). The admission ledger —
      populated by the rendition rotations that happened BEFORE any download
      existed — supplies the fresh token at start, and the download proceeds
      instead of 403ing both identities and settling error.

   Both tests share the tokenadmit fixture assets (init.mp4 + seg<N>.m4s,
   the /tokenadmit/* gate, the 1.5 s per-segment walk delay). */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths, MEDIA_BASE } from '../helpers/paths.mjs';
import { boxes, moovDurationSeconds } from '../helpers/mp4.mjs';

/** The tokenadmit fixture's expected save bytes: the CMAF init + every
    segment in playlist order (the server enumerates seg0..segN-1). */
function expectedStreamBytes() {
	const src = path.join(paths.assetsDir, 'tokenadmit');
	const segNames = fs.readdirSync(src).filter((f) => /^seg\d+\.m4s$/.test(f))
		.sort((a, b) => Number(a.slice(3, -4)) - Number(b.slice(3, -4)));
	expect(segNames.length, 'the generated fixture must exist on disk').toBeGreaterThan(0);
	const initBytes = fs.readFileSync(path.join(src, 'init.mp4'));
	const wantSegs = segNames.map((f) => fs.readFileSync(path.join(src, f)));
	return {
		initBytes,
		wantSegs,
		segCount: segNames.length,
		wantTotal: initBytes.length + wantSegs.reduce((n, b) => n + b.length, 0),
	};
}

/** The shared assertions: exactly one complete, byte-exact MP4 saved. */
function assertOneCompleteSave(saved, label) {
	const media = saved.filter((f) => /\.(mp4|ts|m4s)$/i.test(f.name));
	expect(media, `${label}: expected exactly one media file -> ` + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(1);
	const save = media[0];
	expect(save.name).toMatch(/\.mp4$/i);
	const { wantSegs, wantTotal, segCount } = expectedStreamBytes();
	const got = fs.readFileSync(save.path);
	expect(got.length, `${label}: the save must be the FULL stream`).toBe(wantTotal);
	const moov = boxes(got, 0, got.length).find((b) => b.type === 'moov');
	expect(moov, `${label}: the save must lead with a moov (the CMAF init)`).toBeTruthy();
	const content = got.subarray(moov.off + moov.size);
	expect(Buffer.compare(content, Buffer.concat(wantSegs)),
		`${label}: the segments must be byte-exact in playlist order`).toBe(0);
	const dur = moovDurationSeconds(got);
	expect(dur, `${label}: the patched duration must report a length`).not.toBeNull();
	expect(Math.abs(dur - 2 * segCount), `${label}: the duration must be the playlist total`)
		.toBeLessThan(0.05);
	return save;
}

test('rendition-only token rotation re-arms the paused walk (cross-shape identity match)', async ({ openVideo, openPopup, worker, downloads }) => {
	// The walk spans ~2-3 token lifetimes (init + ~20 segments x the 1.5 s
	// admission delay vs a 10 s token) with a re-admit every 5 s — SLOW test.
	test.slow();

	// Arm the counters BEFORE the page opens: the page's first admit/manifest
	// requests must not race the arming.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ admit403: 0, admit403Log: [] }));

	const videoPage = await openVideo('/pages/tokenrendition.html?ttl=10&reAdmit=5000');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 180000);

	// The row settles DONE: the accumulation paused on the expired token, the
	// rendition-shaped observations (matched via the admission identity —
	// the manifest shape was NEVER re-fetched by the page) re-armed it, and
	// the walk completed. Pre-fix this hung: no family matched the
	// observations, so nothing ever resumed.
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	assertOneCompleteSave(saved, 'rendition rotation');

	// The observations really came from the rendition shape (the manifest was
	// fetched once, at download start, by the extension — the page never
	// re-fetched it): rendHits counts the page's /tokenadmit/rend/0 fetches.
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	expect(st.rendHits || 0, 'the page must have rotated tokens on the rendition shape')
		.toBeGreaterThan(0);

	// The token expiry actually fired during the download (the pauses this
	// test exercises are post-expiry 403s on the walk's segment fetches).
	const refused = (st.admit403Log || []).filter((e) => e.kind === 'seg' || e.kind === 'init');
	expect(refused.length, 'the token expiry must actually fire during the download')
		.toBeGreaterThanOrEqual(2);
});

test('a stale manifest token at download start is swapped from the admission ledger', async ({ openVideo, openPopup, worker, downloads }) => {
	// The field report's opening state: the page had been open long enough
	// that the row's manifest URL token was DEAD by the time the user
	// clicked. The admission ledger was populated by the rendition rotations
	// that happened BEFORE any download existed (nothing was tracked then) —
	// the fresh-token START swap is the only way through. Pre-fix: the page
	// AND the worker fetches both 403ed on the dead token and the row settled
	// error with nothing saved.
	test.slow();

	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ admit403: 0, admit403Log: [] }));

	// ttl=3: the src token dies within 3 s; reAdmit=1500 keeps the ledger
	// stocked with fresh rendition tokens. The pre-click wait guarantees the
	// row's manifest URL carries an expired token at download start.
	const videoPage = await openVideo('/pages/tokenrendition.html?ttl=3&reAdmit=1500');
	await videoPage.waitForTimeout(7000);

	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 180000);

	// The download proceeds on the ledger's fresh token and completes across
	// the short token's lifetimes (each pause re-armed by the next rendition
	// observation).
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	assertOneCompleteSave(saved, 'stale-start swap');

	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	expect(st.rendHits || 0, 'the ledger must have been fed by rendition rotations')
		.toBeGreaterThan(0);
});