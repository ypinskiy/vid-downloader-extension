/* The "short-lived admission token expired mid-download" case: a site that
   embeds a JWT admission token in the stream URL (often in the PATH) and
   expires it after minutes. A download that outlives the token gets a 403 on
   its segment fetches mid-stream.

   The product's graceful outcome, pinned by the two tests below:
   1. When SOME segments arrived before the expiry, the partial stream is
      saved and the row settles done — a truncated-but-playable prefix beats
      a total loss.
   2. When the token is already dead before ANY segment arrives, there is
      nothing to salvage: the download settles error (a hard 403 refusal is
      never retried as transient), and no file is saved.

   (The token-REFRESH resume — observing the page re-admit with a fresh token
   and completing the whole download — is best-effort and site-dependent; it
   is not pinned here because a faithful fixture would need a player that
   re-admits, which is player-specific. The partial save is the universal
   guarantee and is what this spec pins.) */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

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
