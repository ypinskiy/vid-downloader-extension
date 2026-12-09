/* Disk-backed MediaSource capture: the stream is piped to a file in the
   page's storage bucket as it is appended, so the FULL capture is saved
   byte-exact (no in-memory cap, no partial-capture state); the audio
   paths decode the captured file; a cancel keeps the capture for retry. */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, downloadStates, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

/** The expected capture = the bytes the MSE page appended, in order
    (the hook records appendBuffer calls verbatim). */
function expectedCapture(...segments) {
	return Buffer.concat(segments.map((n) => fs.readFileSync(path.join(paths.assetsDir, 'mse', n))));
}

function fileHead(p, n) {
	const buf = Buffer.alloc(n);
	const fd = fs.openSync(p, 'r');
	try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
	return buf;
}

/** Mean absolute sample of a 16-bit PCM WAV (the fixture is a 440 Hz
    sine — a healthy decode is well above 1% of full scale; an
    all-zero track reads exactly 0). */
function wavMeanAbs(p) {
	const st = fs.statSync(p);
	const buf = Buffer.alloc(st.size);
	const fd = fs.openSync(p, 'r');
	try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
	const dataOff = 44; // the WAV writer always puts the data chunk here
	const dataSize = buf.readUInt32LE(40);
	const n = Math.floor(dataSize / 2);
	let sum = 0;
	for (let i = 0; i < n; i++) sum += Math.abs(buf.readInt16LE(dataOff + i * 2));
	return sum / n;
}

/** The MSE page appends init + seg-1 + seg-2 (~3 s total); the buffered
    range grows to the full length as the last segment is processed —
    by then every append is in the capture. (The media element's
    `duration` is Infinity on a live MediaSource, so the buffer is the
    signal.) */
async function waitMseAppended(videoPage) {
	await videoPage.waitForFunction(() => {
		const v = document.getElementById('v1');
		return v.buffered.length > 0 && v.buffered.end(v.buffered.length - 1) >= 2.9;
	}, undefined, { timeout: 30000 });
}

test('an MSE capture saves the FULL stream, byte-exact, with no partial state', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/mse.html');
	await waitMseAppended(videoPage);
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	// No partial-capture state anywhere in the row (the old in-memory
	// cap used to leave a "PARTIAL capture" note on the saved button).
	const btn = popup.locator('#list .row').first().locator('button.download');
	expect((await btn.getAttribute('title')) || '').not.toMatch(/partial|partiel|parcial/i);

	// The saved file is EXACTLY the appended capture (init + both
	// segments, in order) — byte-for-byte, not just the right size.
	const saved = await collectDownloads(worker, downloads);
	expect(saved.length, JSON.stringify(saved)).toBe(1);
	const expected = expectedCapture('init.mp4', 'seg-1.m4s', 'seg-2.m4s');
	const actual = fs.readFileSync(saved[0].path);
	expect(actual.equals(expected), 'saved bytes must equal the appended capture').toBe(true);

	// The history got its entry with the product's filename.
	const hist = await worker.evaluate(() => chrome.storage.local.get('downloadHistory'));
	const newest = hist.downloadHistory && hist.downloadHistory[0];
	expect(newest, 'expected a history entry').toBeTruthy();
	expect(newest.filename).toMatch(/\.mp4$/i);
});

test('audio-only save of an MSE capture decodes the track (non-silent .wav)', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the row's audio toggle is advanced-mode chrome
	const videoPage = await openVideo('/pages/mse.html');
	await waitMseAppended(videoPage);
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// The muxed codecs string carries the AAC track: the audio options
	// are offered on the row.
	const toggle = popup.locator('#list .row').first().locator('.audio-toggle input');
	await expect(toggle).toBeVisible();
	await toggle.check();

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const wav = saved.find((f) => /\.wav$/i.test(f.name));
	expect(wav, 'expected a .wav -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(wav.size).toBeGreaterThan(10_000);
	const head = fileHead(wav.path, 12);
	expect(head.toString('latin1', 0, 4)).toBe('RIFF');
	expect(head.toString('latin1', 8, 12)).toBe('WAVE');
	// The fixture is a 440 Hz sine: the decode must have carried the
	// actual audio, not a silent (zero-filled) track of the right size.
	expect(wavMeanAbs(wav.path), 'WAV is silent').toBeGreaterThan(0.01);

	// The history records an AUDIO save.
	const hist = await worker.evaluate(() => chrome.storage.local.get('downloadHistory'));
	expect(hist.downloadHistory && hist.downloadHistory[0].kind).toBe('audio');
});

test('"also audio" on an MSE capture saves the video AND a separate audio file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the row's audio toggles are advanced-mode chrome
	const videoPage = await openVideo('/pages/mse.html');
	await waitMseAppended(videoPage);
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const also = popup.locator('#list .row').first().locator('.also-toggle input');
	await expect(also).toBeVisible();
	await also.check();

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const vid = saved.find((f) => /\.mp4$/i.test(f.name));
	const wav = saved.find((f) => /\.wav$/i.test(f.name));
	expect(vid, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(wav, 'expected the .wav -> ' + JSON.stringify(saved)).toBeTruthy();
	// The video is the full capture, byte-exact (the audio path must not
	// have truncated it).
	const expected = expectedCapture('init.mp4', 'seg-1.m4s', 'seg-2.m4s');
	expect(fs.readFileSync(vid.path).equals(expected), 'video bytes must equal the appended capture').toBe(true);
	expect(wavMeanAbs(wav.path), 'WAV is silent').toBeGreaterThan(0.01);
});

test('cancel during the full-capture drive keeps the capture: a retry completes byte-exact', async ({ openVideo, openPopup, worker, downloads }) => {
	// Full capture ON: the download drives the player through the
	// timeline first. On mse-live.html the declared timeline (60 s) far
	// exceeds the appended data (~2 s) and nothing more can be fetched —
	// the drive keeps seeking for several seconds: the cancel window.
	await setSettings(worker, { fullCapture: true, showAdvanced: true }); // the full-capture toggle is advanced-mode chrome
	const videoPage = await openVideo('/pages/mse-live.html');
	await videoPage.waitForFunction(() => {
		const v = document.getElementById('v1');
		return v.buffered.length > 0;
	}, undefined, { timeout: 30000 });
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const btn = popup.locator('#list .row').first().locator('button.download');
	await btn.click();
	// In flight: the button turns into the "Cancel" state.
	await btn.waitForFunction((b) => b.classList.contains('cancel'), undefined, { timeout: 15000 });
	await new Promise((r) => setTimeout(r, 1500)); // let the drive run a couple of passes
	await btn.click(); // cancel
	await btn.waitForFunction((b) => !b.classList.contains('cancel'), undefined, { timeout: 15000 });

	// Settled as canceled, and nothing was saved.
	expect(await settledState(popup, 0)).toBe('error');
	const states = await downloadStates(worker);
	expect(states.find((s) => s.state === 'complete'), 'no complete download').toBeUndefined();

	// The capture file is KEPT on disk (a cancel must not throw the
	// captured bytes away): a retry completes and saves exactly what
	// the page appended (init + seg-1 — the drive appended nothing).
	await btn.click(); // retry
	await btn.waitForFunction((b) => !b.classList.contains('cancel'), undefined, { timeout: 60000 });
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	expect(saved.length, JSON.stringify(saved)).toBe(1);
	const expected = expectedCapture('init.mp4', 'seg-1.m4s');
	expect(fs.readFileSync(saved[0].path).equals(expected), 'retried save must equal the appended capture').toBe(true);
});
