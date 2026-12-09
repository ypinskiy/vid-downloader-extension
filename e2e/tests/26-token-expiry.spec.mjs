/* The "short-lived admission token expired mid-download" case: a site that
   embeds a JWT admission token in the stream URL (often in the PATH) and
   expires it after minutes. A download that outlives the token gets a 403 on
   its segment fetches mid-stream.

   The product's responses, pinned by the three tests below:
   1. When SOME segments arrived before the expiry, the partial stream is
      saved and the row settles done — a truncated-but-playable prefix beats
      a total loss.
   2. When the token is already dead before ANY segment arrives, there is
      nothing to salvage: the download settles error (a hard 403 refusal is
      never retried as transient), and no file is saved.
   3. When the page RE-ADMITS with a fresh token while the download is
      paused on the expired one, the accumulation RESUMES from where it
      stopped and saves exactly ONE complete video — the field case the
      whole mechanism exists for: forward progress across token lifetimes,
      no stray partial files.
   4. The FIELD race: TWO rapid re-admissions (~4 s apart) arrive while the
      ORIGINAL page-context walk is still in flight (before any pause).
      The refreshes are deferred (never dispatched to the worker restart
      path — two walks, two saves), the freshest token resumes the
      accumulation at the pause, and the download still lands as EXACTLY
      ONE complete, byte-exact file. */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths, MEDIA_BASE } from '../helpers/paths.mjs';
import { boxes, moovDurationSeconds, serveSaved, assertPlayable } from '../helpers/mp4.mjs';

/** The token-expiry fixture's full stream size in raw bytes (its TS segments
    on disk) — the yardstick for "the save is partial". */
function fullStreamBytes() {
	const dir = path.join(paths.assetsDir, 'tokenexpiry');
	return fs.readdirSync(dir).filter((f) => /^\d+\.ts$/.test(f))
		.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
}

test('a token-expiry 403 mid-download saves the partial stream (never lost)', async ({ openVideo, openPopup, worker, downloads }) => {
	// Arm the /expire endpoint: the first 2 segment full-GETs are served (the
	// "token is valid"), the 3rd 403s (the "token expired"). The HLS fixture
	// has 3 one-second segments, so this expires the token mid-download.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ expireRemaining: 2, expireConsumed: 0 }));

	const videoPage = await openVideo('/pages/tokenexpiry.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// The graceful outcome: the row settles DONE (the partial was saved), not
	// error. A total loss would settle error — that is the regression this
	// spec exists to catch.
	expect(await settledState(popup, 0)).toBe('done');

	// A file landed on disk (the partial stream), and it is genuinely PARTIAL:
	// smaller than the full stream. (The save is a remuxed MP4 of the 2
	// segments that arrived before the expiry — ~2/3 of the full stream.)
	const saved = await collectDownloads(worker, downloads);
	const media = saved.find((f) => /\.(mp4|ts|m4s)$/i.test(f.name));
	expect(media, 'expected a saved media file -> ' + JSON.stringify(saved.map((f) => f.name))).toBeTruthy();
	expect(media.size).toBeGreaterThan(0);
	expect(media.size, 'the save must be a PARTIAL prefix, not the full stream')
		.toBeLessThan(fullStreamBytes());
});

test('a token already dead before any segment arrives fails cleanly (no false done, no file)', async ({ openVideo, openPopup, worker, downloads }) => {
	// Arm the /expire endpoint with NO budget: every segment full-GET 403s from
	// the first one (the token expired before the download started). There are
	// no bytes to salvage, so the download must settle error — NOT a false
	// "done" — and save nothing.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ expireRemaining: 0, expireConsumed: 0 }));

	const videoPage = await openVideo('/pages/tokenexpiry.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// A hard 403 refusal is never retried as transient (isTransientNetworkError
	// excludes it), so the chain settles into a clean final error quickly — no
	// retry storm. The row settles error (nothing was salvageable).
	expect(await settledState(popup, 0)).toBe('error');

	// Nothing was saved (there were no bytes to salvage).
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s|wav|mp3|webm)$/i.test(f.name));
	expect(media, 'expected NO media file to be saved -> ' + JSON.stringify(saved.map((f) => f.name))).toHaveLength(0);
});

test('the page re-admits with a fresh token: the paused accumulation resumes and saves ONE complete video', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	// The walk is ~21 fetches x 1.5 s (the fixture delays every init/seg
	// response) spread across ~2-3 token lifetimes, plus the re-admit waits
	// between them: this test needs the slow timeout (3x the 60 s default).
	test.slow();

	// Arm the 403 counter so the test can PROVE the expiry actually fired:
	// every pause is a fetch refused with 403 after the token died (the
	// server logs each refusal). Written BEFORE the page opens — the page's
	// first admit/manifest requests must not race the arming.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ admit403: 0, admit403Log: [] }));

	const videoPage = await openVideo('/pages/tokenadmit.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 150000);

	// The row settles DONE: the accumulation paused on the expired token, the
	// page re-admitted (a fresh exp observed by the MAIN-world hook on its
	// next manifest fetch), the worker resumed the family from a fresh plan,
	// and the walk completed — the WHOLE download, not a prefix.
	expect(await settledState(popup, 0)).toBe('done');

	// EXACTLY ONE media file — not one partial per token lifetime. This is
	// the field case the mechanism exists for: three partial files instead
	// of one complete video.
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s)$/i.test(f.name));
	expect(media, 'expected exactly one media file -> ' + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(1);
	const save = media[0];
	expect(save.name).toMatch(/\.mp4$/i);

	// Byte-exact yardstick: the CMAF init + every segment in playlist order
	// (the server enumerates seg0..segN-1; the playlist declares each 2 s).
	const src = path.join(paths.assetsDir, 'tokenadmit');
	const segNames = fs.readdirSync(src).filter((f) => /^seg\d+\.m4s$/.test(f))
		.sort((a, b) => Number(a.slice(3, -4)) - Number(b.slice(3, -4)));
	expect(segNames.length, 'the generated fixture must exist on disk').toBeGreaterThan(0);
	const initBytes = fs.readFileSync(path.join(src, 'init.mp4'));
	const wantSegs = segNames.map((f) => fs.readFileSync(path.join(src, f)));
	const wantTotal = initBytes.length + wantSegs.reduce((n, b) => n + b.length, 0);
	expect(save.size).toBe(wantTotal);

	// The save is the init leading (ftyp + moov), then the segments in
	// playlist order, byte-exact. The init's moov durations are patched IN
	// PLACE (size-preserving, shared/fmp4.js), so the bytes AFTER the moov
	// are compared — the 16-cmaf pattern.
	const got = fs.readFileSync(save.path);
	expect(got.length).toBe(wantTotal);
	const moov = boxes(got, 0, got.length).find((b) => b.type === 'moov');
	expect(moov, 'the save must lead with a moov (the CMAF init)').toBeTruthy();
	const content = got.subarray(moov.off + moov.size);
	expect(Buffer.compare(content, Buffer.concat(wantSegs))).toBe(0);

	// The patched duration reports the playlist's declared total (2 s x N) —
	// the "plays but no length" fix, not the live muxer's zero.
	const dur = moovDurationSeconds(got);
	expect(dur).not.toBeNull();
	expect(Math.abs(dur - 2 * segNames.length)).toBeLessThan(0.05);

	// It genuinely plays: a picture decodes and the audio is a real
	// non-silent tone (the fixture muxes a 440 Hz sine into every save).
	const url = serveSaved(paths.assetsDir, 'tokenadmit-check', got, 'accum');
	await assertPlayable(ctx.context, url);

	// The expiry actually fired during the download: the server refused at
	// least two fetches with 403 after the token died — the pauses this test
	// exercises. (Without these the resume path would be untested.)
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	const refused = (st.admit403Log || []).filter((e) => e.kind === 'seg' || e.kind === 'init');
	expect(refused.length, 'the token expiry must actually fire during the download')
		.toBeGreaterThanOrEqual(2);
});

test('two rapid re-admissions DURING the original walk still save exactly ONE complete video (the field double-partial race)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	// The field failure, faithfully: the player re-admitted twice ~4 s apart
	// while the ORIGINAL page-context walk was still fetching (a 1008-segment
	// walk outlives the token). Pre-fix both refreshes were dispatched to the
	// WORKER restart path (pageContext was marked only AFTER the walk paused)
	// and each re-walk saved a truncated file — two identical partials.
	// The fixture cadence is parameterized: ttl=10 (the token dies mid-walk),
	// reAdmit=4000 (two re-admissions land while the walk is still in flight).
	// Slow timeout: the walk spans ~21 fetches x 1.5 s across several token
	// lifetimes plus the deferred-resume cycles.
	test.slow();

	// Arm the 403 counter BEFORE the page opens (the page's first admit/
	// manifest requests must not race the arming) so the test can prove the
	// expiry actually fired.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ admit403: 0, admit403Log: [] }));

	const videoPage = await openVideo('/pages/tokenadmit.html?ttl=10&reAdmit=4000');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 180000);

	// The row settles DONE: the deferred refreshes rode the paused-branch
	// resume and the accumulation completed across token lifetimes.
	expect(await settledState(popup, 0)).toBe('done');

	// EXACTLY ONE media file — the field produced TWO identical partials.
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s)$/i.test(f.name));
	expect(media, 'expected exactly one media file -> ' + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(1);
	const save = media[0];
	expect(save.name).toMatch(/\.mp4$/i);

	// Byte-exact yardstick: the CMAF init + every segment in playlist order
	// (same assertion pattern as the resume test above).
	const src = path.join(paths.assetsDir, 'tokenadmit');
	const segNames = fs.readdirSync(src).filter((f) => /^seg\d+\.m4s$/.test(f))
		.sort((a, b) => Number(a.slice(3, -4)) - Number(b.slice(3, -4)));
	expect(segNames.length, 'the generated fixture must exist on disk').toBeGreaterThan(0);
	const initBytes = fs.readFileSync(path.join(src, 'init.mp4'));
	const wantSegs = segNames.map((f) => fs.readFileSync(path.join(src, f)));
	const wantTotal = initBytes.length + wantSegs.reduce((n, b) => n + b.length, 0);
	expect(save.size).toBe(wantTotal);

	const got = fs.readFileSync(save.path);
	expect(got.length).toBe(wantTotal);
	const moov = boxes(got, 0, got.length).find((b) => b.type === 'moov');
	expect(moov, 'the save must lead with a moov (the CMAF init)').toBeTruthy();
	const content = got.subarray(moov.off + moov.size);
	expect(Buffer.compare(content, Buffer.concat(wantSegs))).toBe(0);

	// The patched duration reports the playlist's declared total (2 s x N).
	const dur = moovDurationSeconds(got);
	expect(dur).not.toBeNull();
	expect(Math.abs(dur - 2 * segNames.length)).toBeLessThan(0.05);

	// The history records the product's filename exactly ONCE (kind video):
	// one save, not two — asserted against the recorded downloadHistory (the
	// browser path is a Playwright artifact name in this harness).
	const hist = await worker.evaluate(() => new Promise((resolve) => {
		chrome.storage.local.get('downloadHistory', (r) => resolve(r.downloadHistory || []));
	}));
	const videoEntries = hist.filter((h) => h && h.kind === 'video');
	expect(videoEntries, 'the history must record exactly one video save -> ' + JSON.stringify(hist.map((h) => h && h.filename)))
		.toHaveLength(1);
	expect(videoEntries[0].filename).toMatch(/\.mp4$/i);

	// It genuinely plays: a picture decodes and the audio is a real
	// non-silent tone.
	const url = serveSaved(paths.assetsDir, 'tokenadmit-double-check', got, 'accum2');
	await assertPlayable(ctx.context, url);

	// The expiry actually fired during the download (the deferral + resume
	// path is only exercised when a pause happens mid-walk).
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	const refused = (st.admit403Log || []).filter((e) => e.kind === 'seg' || e.kind === 'init');
	expect(refused.length, 'the token expiry must actually fire during the download')
		.toBeGreaterThanOrEqual(2);
});