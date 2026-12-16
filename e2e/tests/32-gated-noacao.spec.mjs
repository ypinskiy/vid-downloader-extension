/* The "plays fine, downloads 403" DIRECT-URL field case (erome): the CDN
   gates on the request's Referer AND sends no Access-Control-Allow-Origin,
   so every extension identity is refused —

   - the <video> element plays (its media request carries the page's
     Referer; media requests are not CORS-checked),
   - chrome.downloads.download 403s (no Referer — and DNR rules do not
     apply to its requests),
   - the page-context fetch is CORS-blocked (no ACAO — the bytes are
     unreadable even though the request itself passes the gate),
   - the worker's plain fetch 403s (no Referer — fetch() cannot set the
     forbidden Referer header itself, even in the extension context).

   The product's answer (verified empirically before building it): a
   temporary declarativeNetRequest session rule that injects the PAGE's
   Referer into the exact URL being fetched, around the worker's
   background fetch — DNR rules DO apply to the extension's own fetch
   requests. The content script ships its frame's origin (pageRef) with
   the downloadViaBackground request; the worker retries a refused
   (401/403) fetch once through fetchWithPageReferer.

   The fixture reproduces the cross-origin shape deterministically: the
   page loads from http://localhost:<port>/ and the media lives under the
   OTHER loopback name http://127.0.0.1:<port>/gatednoacao/ (cross-
   origin; the gate sends no ACAO — the /gatednoacao/ server endpoint).

   Two tests: the plain video save (byte-exact against the fixture) and
   the audio-only save (the strategy-2a path carries pageRef too). */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths, MEDIA_BASE } from '../helpers/paths.mjs';

/* The page's origin must differ from the media's (localhost vs 127.0.0.1)
   so the page-context fetch is genuinely cross-origin — the gate's
   loopback-equivalence check still admits the Referer. */
const LOCALHOST_BASE = MEDIA_BASE.replace('127.0.0.1', 'localhost');

/** The gate log entries for the no-ACAO gate (d='gatednoacao'). */
async function noAcaoLog() {
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	return (Array.isArray(st.gatedLog) ? st.gatedLog : []).filter((h) => h && h.d === 'gatednoacao');
}

test('a referer-gated, CORS-blocked direct URL downloads via the page-Referer retry', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo(LOCALHOST_BASE + '/pages/gatednoacao.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// The row settles DONE: the direct download 403s (interrupted), the
	// page fetch is CORS-blocked, and the worker's background fetch — after
	// its plain 403 — retries with the page's Referer injected and lands
	// the bytes. Pre-fix this settled ERROR with nothing saved.
	expect(await settledState(popup, 0)).toBe('done');

	// Exactly one media file, BYTE-EXACT against the fixture (the save is
	// the background fetch's blob — no remux, no transformation).
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s|wav)$/i.test(f.name));
	expect(media, 'expected exactly one media file -> ' + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(1);
	expect(media[0].name).toMatch(/\.mp4$/i);
	const want = fs.readFileSync(path.join(paths.assetsDir, 'gatednoacao', 'video.mp4'));
	const got = fs.readFileSync(media[0].path);
	expect(Buffer.compare(got, want), 'the save must be byte-exact').toBe(0);

	// The gate really fired: extension-identity attempts were refused with
	// 403 (the direct download, the plain worker fetch, the row's probes),
	// and Referer-carrying requests were served (the <video> element's own
	// playback request, the retry). Without BOTH the test would be vacuous.
	const log = await noAcaoLog();
	expect(log.filter((h) => h.status === 403).length,
		'the gate must refuse the extension identity (the 403s that started the chain)')
		.toBeGreaterThan(0);
	expect(log.filter((h) => h.status === 200 || h.status === 206).length,
		'Referer-carrying requests must be served (playback + the retry)')
		.toBeGreaterThan(0);
});

test('the audio-only save on the same gate lands via the same retry', async ({ openVideo, openPopup, worker, downloads }) => {
	// The audio-only path (strategy 2a) cannot use the browser direct
	// download at all — it fetches the bytes and decodes them. Its page
	// fetch is CORS-blocked here too, so it rides the SAME
	// downloadViaBackground + pageRef + DNR-retry path.
	await setSettings(worker, { audioOnly: true });

	const videoPage = await openVideo(LOCALHOST_BASE + '/pages/gatednoacao.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	expect(await settledState(popup, 0)).toBe('done');

	// A real .wav landed: RIFF/WAVE header + more than a stub (the clip's
	// AAC track decoded to PCM — the 02-audio pattern).
	const saved = await collectDownloads(worker, downloads);
	const wav = saved.find((f) => /\.wav$/i.test(f.name));
	expect(wav, 'expected a .wav save -> ' + JSON.stringify(saved.map((f) => f.name))).toBeTruthy();
	expect(wav.size, 'the decoded track must be real audio, not a stub').toBeGreaterThan(10000);
	const head = Buffer.alloc(12);
	const fd = fs.openSync(wav.path, 'r');
	try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
	expect(head.toString('ascii', 0, 4)).toBe('RIFF');
	expect(head.toString('ascii', 8, 12)).toBe('WAVE');

	// The gate fired for this download too (the plain background fetch's
	// 403 preceded the Referer retry).
	const log = await noAcaoLog();
	expect(log.filter((h) => h.status === 403).length).toBeGreaterThan(0);
});