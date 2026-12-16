/* Shared MP4 assertions for the e2e suite: the box walker, the moov
   duration reader, and the "real playability" check (a picture decodes,
   the audio is non-silent). Used by the stream specs that assert the
   TS -> MP4 remux produced a genuine, playable MP4 rather than a raw
   .ts. Kept dependency-free (plain Node + a Playwright page for the
   decode) so any spec can import it. */
import fs from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { MEDIA_BASE } from './paths.mjs';

/** ISO boxes in [start, end): [{ type, off, size }] (top-level or a
    container's payload). */
export function boxes(buf, start, end) {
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
export function moovDurationSeconds(buf) {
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

/** Serve the saved bytes back from a check dir (the media server maps any
    path under the assets dir), so a page can fetch + decode them. The
    extension defaults to .mp4 (pass 'webm' for an audio container, etc.) —
    it is cosmetic (decodeAudioData / the video element sniff the bytes),
    but keeping it honest helps a human reading the trace. */
export function serveSaved(assetsDir, subdir, bytes, tag, ext = 'mp4') {
	const dir = path.join(assetsDir, subdir);
	fs.mkdirSync(dir, { recursive: true });
	const name = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e9)}.${ext}`;
	fs.writeFileSync(path.join(dir, name), bytes);
	return MEDIA_BASE + '/' + subdir + '/' + name;
}

/** Real playability, not a size check: the file must decode a picture
    (the video track is defined and works) AND carry a NON-SILENT audio
    track. Returns the decoded metadata; asserts via Playwright's expect
    when `assert` is true (the default). `requireAudio: false` checks the
    PICTURE only — for fixtures whose source is video-only (the DASH
    fixture is built from video-silent.mp4, so its saves have no audio
    track and decodeAudioData rightly refuses them). */
export async function assertPlayable(context, url, { assert = true, requireAudio = true } = {}) {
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
	if (assert) {
		expect(res.width, 'decodes a picture (video track defined)').toBeGreaterThan(0);
		expect(res.height, 'decodes a picture (video track defined)').toBeGreaterThan(0);
		if (requireAudio) {
			expect(res.audioError, 'audio track decodes: ' + (res.audioError || 'ok')).toBeUndefined();
			expect(res.audio.length, 'audio has samples').toBeGreaterThan(0);
			expect(res.audio.meanAbs, 'audio is not silence (mean |sample|=' + res.audio.meanAbs + ')').toBeGreaterThan(0.01);
		}
	}
	return res;
}
