/* Audio saves: audio-only (WAV + MP3), video + also-audio, and the
   silent-video failure path. */
import fs from 'node:fs';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';
import { serveSaved } from '../helpers/mp4.mjs';
import { assertValidMedia } from '../helpers/ffprobe.mjs';

function fileHead(p, n) {
	const buf = Buffer.alloc(n);
	const fd = fs.openSync(p, 'r');
	try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
	return buf;
}

/** Mean absolute sample of a 16-bit PCM WAV (data chunk, any layout).
    The fixture is a 440 Hz sine — a healthy decode is well above 1% of
    full scale; an all-zero (silent) file reads exactly 0. */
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

test('audio-only save produces a .wav (RIFF/WAVE header)', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the row's audio toggle is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	// Flip the row to audio-only (defaults to the global setting, off).
	await popup.locator('#list .row').first().locator('.audio-toggle input').check();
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
});

test('audio-only save honors the mp3 format setting (MPEG frame sync)', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { audioFormat: 'mp3', showAdvanced: true });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.locator('#list .row').first().locator('.audio-toggle input').check();
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp3 = saved.find((f) => /\.mp3$/i.test(f.name));
	expect(mp3, 'expected a .mp3 -> ' + JSON.stringify(saved)).toBeTruthy();
	// 3 s at 192 kbps CBR is ~72 KiB; a broken (silent) encode is under
	// 1 KiB — the floor catches the difference.
	expect(mp3.size).toBeGreaterThan(30_000);
	// MPEG audio frame sync: 0xFF followed by a byte with the top 3 bits
	// set. The product prepends an ID3v2 tag (title/artist), so skip it
	// when present (sync-safe size in bytes 6..9) and check after.
	const head = fileHead(mp3.path, 256);
	let off = 0;
	if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) { // "ID3"
		const tagSize = ((head[6] & 0x7F) << 21) | ((head[7] & 0x7F) << 14)
			| ((head[8] & 0x7F) << 7) | (head[9] & 0x7F);
		off = 10 + tagSize;
	}
	expect(head[off]).toBe(0xFF);
	expect(head[off + 1] & 0xE0).toBe(0xE0);
});

test('audio-only save honors the opus format setting (WebM/Opus, real audio)', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { audioFormat: 'opus', showAdvanced: true });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.locator('#list .row').first().locator('.audio-toggle input').check();
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	// Opus is encoded in a WebM container — the save is a .webm, NOT .opus
	// (that is the separate Ogg-Opus container). The extension names it by
	// the container it actually wrote (shared/naming.js audioExtensionFor).
	const webm = saved.find((f) => /\.webm$/i.test(f.name));
	expect(webm, 'expected a .webm -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(webm.size, 'the Opus encode produced a real file').toBeGreaterThan(5_000);

	// EBML / Matroska magic: the WebM container's signature is 0x1A45DFA3.
	const head = fileHead(webm.path, 4);
	expect(head.readUInt32BE(0)).toBe(0x1A45DFA3);

	// ffprobe confirms the track is really Opus audio (not a silent stub).
	assertValidMedia(webm.path, { audio: 'opus' });

	// And the audio is REAL signal, not silence: serve the saved WebM back
	// through the media server and decode it. The fixture is a 440 Hz tone
	// — a healthy decode is well above 1% of full scale; a zero-filled
	// (silent) encode reads exactly 0.
	const url = serveSaved(paths.assetsDir, 'opus-check', fs.readFileSync(webm.path), 'opus', 'webm');
	const page = await ctx.context.newPage();
	const meanAbs = await page.evaluate(async (u) => {
		const buf = await (await fetch(u)).arrayBuffer();
		const ac = new (window.AudioContext || window.webkitAudioContext)();
		const audio = await ac.decodeAudioData(buf);
		const ch = audio.getChannelData(0);
		let sum = 0;
		const step = Math.max(1, Math.floor(ch.length / 100000));
		for (let i = 0; i < ch.length; i += step) sum += Math.abs(ch[i]);
		await ac.close();
		return ch.length ? sum / Math.ceil(ch.length / step) : 0;
	}, url);
	await page.close();
	expect(meanAbs, 'Opus audio is not silence (mean |sample|=' + meanAbs + ')').toBeGreaterThan(0.01);
});

test('"also audio" saves the video AND a separate audio file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the row's audio toggles are advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.locator('#list .row').first().locator('.also-toggle input').check();
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	const wav = saved.find((f) => /\.wav$/i.test(f.name));
	expect(mp4, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(wav, 'expected the .wav -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(100_000);
	expect(wav.size).toBeGreaterThan(10_000);
	expect(wavMeanAbs(wav.path), 'WAV is silent').toBeGreaterThan(0.01);
});

test('audio-only on a video with NO audio track fails cleanly', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the row's audio toggle is advanced-mode chrome
	const videoPage = await openVideo('/pages/silent.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await popup.locator('#list .row').first().locator('.audio-toggle input').check();
	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);

	// The decode finds no audio track: the save must fail (error state),
	// and nothing may be saved as audio.
	expect(await settledState(popup, 0)).toBe('error');
	const saved = await collectDownloads(worker, downloads);
	expect(saved.find((f) => /\.(wav|mp3)$/i.test(f.name)), 'no audio file expected').toBeUndefined();
});
