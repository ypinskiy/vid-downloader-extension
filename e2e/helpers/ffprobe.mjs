/* ffprobe validity helper for the e2e suite.

   ffprobe ships with ffmpeg — which the suite ALREADY requires on PATH
   (helpers/media.mjs generates every fixture with it) — so it is a free,
   guaranteed dependency. It gives the tests an exact, tool-verified view of
   what a saved file actually is: codec names, track types, duration.

   What ffprobe's exit code does and does not catch (verified empirically):
     - valid media            -> exit 0
     - garbage / non-media    -> exit 1 ("Invalid data found")
     - truncated / tail-cut   -> exit 0 (the header still parses)
   So the exit code is a clean "is this readable media at all" signal, NOT a
   truncation detector — pair it with size/duration assertions and the
   browser playability check (helpers/mp4.mjs assertPlayable) for full
   coverage. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// `format=duration` is requested alongside the stream entries — without it
// ffprobe omits the whole `format` section and `duration` would always read 0.
const ENTRIES = 'stream=index,codec_type,codec_name,width,height,sample_rate,channels:format=duration';

/** Run ffprobe on a file. Returns { streams, duration, formatName }.
    Throws when ffprobe fails (non-media bytes, missing file) — the caller
    turns that into an assertion failure. */
export function probe(file) {
	let out;
	try {
		out = execFileSync('ffprobe', [
			'-v', 'error',
			'-show_entries', ENTRIES,
			'-of', 'json',
			file,
		], { encoding: 'utf8', maxBuffer: 1 << 24 });
	} catch (e) {
		throw new Error('ffprobe failed on ' + file + ': ' + String((e && e.message) || e));
	}
	let j;
	try {
		j = JSON.parse(out);
	} catch {
		throw new Error('ffprobe produced no JSON for ' + file);
	}
	const streams = (j.streams || []).map((s) => ({
		index: s.index,
		type: s.codec_type,
		codec: s.codec_name,
		width: s.width,
		height: s.height,
		sampleRate: s.sample_rate,
		channels: s.channels,
	}));
	return {
		streams,
		duration: j.format ? Number(j.format.duration) : 0,
		formatName: j.format ? String(j.format.format_name || '') : '',
	};
}

/** The first stream of a type, or undefined. */
export function findStream(probed, type) {
	return probed.streams.find((s) => s.type === type);
}

/** Assert the file is valid media carrying the expected tracks.
    - `video` / `audio`: a codec name (a video/audio stream with that
      codec_name must exist) or `false` (no stream of that type may
      exist — e.g. the MPEG-2 case, where the toolkit drops the video
      track). Omit to not care.
    - `minDuration` / `minBytes`: extra floors. */
export function assertValidMedia(file, { video, audio, minDuration, minBytes } = {}) {
	const size = fs.statSync(file).size;
	if (minBytes != null) {
		if (size < minBytes) throw new Error(`${file}: expected at least ${minBytes} bytes, got ${size}`);
	}
	let probed;
	try {
		probed = probe(file);
	} catch (e) {
		throw new Error(`${file}: not valid media — ${e.message}`);
	}
	if (video !== undefined) {
		const v = findStream(probed, 'video');
		if (video === false) {
			if (v) throw new Error(`${file}: expected NO video track, found ${v.codec}`);
		} else if (!v || v.codec !== video) {
			throw new Error(`${file}: expected a video track (${video}), got ${v ? v.codec : 'none'}`);
		}
	}
	if (audio !== undefined) {
		const a = findStream(probed, 'audio');
		if (audio === false) {
			if (a) throw new Error(`${file}: expected NO audio track, found ${a.codec}`);
		} else if (!a || a.codec !== audio) {
			throw new Error(`${file}: expected an audio track (${audio}), got ${a ? a.codec : 'none'}`);
		}
	}
	if (minDuration != null && !(probed.duration >= minDuration)) {
		throw new Error(`${file}: expected duration >= ${minDuration}s, got ${probed.duration}`);
	}
	return probed;
}