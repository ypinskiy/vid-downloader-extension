/* Feature tests for the four new popup/background/content features:
    1. "Also save audio" — one click saves the video AND a separate audio
       file (video primary; audio failure surfaced, video still saved),
       run on the REAL test videos: one WITH an audio track (the separate
       file carries the real track), and a SILENT one (the decode fails,
       the video still saves byte-for-byte);
    2. "Save thumbnail" / "Save subtitles" — per-row saves through the
       background's saveFile handler (subtitles from the page's textTracks);
    3. "Source picker" — a row dropdown when a <video> has multiple sources;
       the chosen URL rides the download as srcOverride;
    4. "Select rows for Download all" — per-row checkboxes make the batch
       not all-or-nothing.
    Prereqs: ffmpeg on PATH (extracts the real audio track).
    Run: node tools/test-features.mjs */
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 14) => { for (let i = 0; i < n; i++) await tick(); };
const settle = () => flush(20);
const MP4 = 'https://cdn.example.com/videos/12345.mp4';
const FOLDER = 'Videos/Movies';

/* ================= background.js ================= */

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

/* ================= the real test videos (tools/assets) ================= */
const WITHAUDIO = readFileSync(new URL('./assets/test-withaudio.mp4', import.meta.url));   // video + audio track
const SILENT = readFileSync(new URL('./assets/test-silent.mp4', import.meta.url));         // video, NO audio track

/** Does this MP4's moov box declare an audio track (an 'mp4a' sample
    entry)? The same structural fact Web Audio's decodeAudioData() uses
    to accept or reject a file. */
function moovHasAudioTrack(bytes) {
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 0;
	while (off + 8 <= buf.length) {
		const size = buf.readUInt32BE(off);
		if (size < 8) return false;
		const type = buf.toString('ascii', off + 4, off + 8);
		if (type === 'moov') return buf.subarray(off + 8, Math.min(off + size, buf.length)).includes('mp4a');
		off += size;
	}
	return false;
}
assert(moovHasAudioTrack(WITHAUDIO), 'test-withaudio.mp4 declares an audio track');
assert(!moovHasAudioTrack(SILENT), 'test-silent.mp4 has NO audio track');

/* The REAL audio track of test-withaudio.mp4 (~2 s @ 44.1 kHz stereo,
   extracted by ffmpeg) — what the sandbox's decodeAudioData() hands
   back, the way Web Audio hands back a decoded AudioBuffer. */
const PCM = (() => {
	const dir = mkdtempSync(join(tmpdir(), 'vid-dl-features-'));
	const f = join(dir, 'pcm.raw');
	execFileSync('ffmpeg', ['-v', 'error', '-y',
		'-i', fileURLToPath(new URL('./assets/test-withaudio.mp4', import.meta.url)),
		'-vn', '-t', '2', '-ar', '44100', '-ac', '2', '-f', 's16le', f], { stdio: 'inherit' });
	return readFileSync(f);
})();
const AUDIO_FRAMES = PCM.length / 4; // interleaved stereo 16-bit
const AUDIO_L = new Float32Array(AUDIO_FRAMES);
const AUDIO_R = new Float32Array(AUDIO_FRAMES);
for (let i = 0; i < AUDIO_FRAMES; i++) {
	AUDIO_L[i] = PCM.readInt16LE(i * 4) / 0x8000;
	AUDIO_R[i] = PCM.readInt16LE(i * 4 + 2) / 0x8000;
}
const realAudio = {
	numberOfChannels: 2,
	length: AUDIO_FRAMES,
	sampleRate: 44100,
	getChannelData: (i) => (i === 0 ? AUDIO_L : AUDIO_R),
};

function makeBgEnv({
	folder = '', realAudio = null, pageFetch = null, extraSettings = null,
	hostGranted = true, notifGranted = true, lamejs = null,
} = {}) {
	const sent = [];
	const changeListeners = [];
	const progressListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	let savedBlob = null;
	const savedBlobs = [];

	const chrome = {
		alarms: { create: () => { }, clear: () => { }, onAlarm: { addListener: () => { } } },
		action: {
			setIcon: async () => { },
			setBadgeBackgroundColor: async () => { },
			setBadgeText: async () => { },
		},
		runtime: {
			onInstalled: { addListener: () => { } },
			onMessage: { addListener: (fn) => msgListeners.push(fn) },
			onConnect: { addListener: (fn) => connectListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return {}; },
		},
		tabs: {
			get: async () => { throw new Error('no tab'); },
			onUpdated: { addListener: () => { } },
			onRemoved: { addListener: () => { } },
			query: async () => [],
		},
		webNavigation: { onCommitted: { addListener: () => { } } },
		permissions: {
			contains: async (d) => {
				if (d && d.origins) return hostGranted; // host permission
				if (d && d.permissions && d.permissions.includes('notifications')) return notifGranted;
				return true;
			},
			request: async () => true,
		},
		notifications: { create: async (id) => id },
		storage: {
			local: {
				get: async () => ({ settings: { downloadFolder: folder, audioOnly: false, ...(extraSettings || {}) } }),
				set: async () => { },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (opts) => { downloadCalls.push(opts); return 5; },
			cancel: async () => { },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: {
				addListener: (fn) => progressListeners.push(fn),
				removeListener: (fn) => { const i = progressListeners.indexOf(fn); if (i >= 0) progressListeners.splice(i, 1); },
			},
			search: async ({ id }) => [{ id }],
			fetch: async (id) => ({ id, filename: 'server-forced.mp4' }),
			update: async (id, props) => props,
		},
	};

	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{
				createObjectURL: (b) => { savedBlob = b; savedBlobs.push(b); return 'blob:fake'; },
				revokeObjectURL: () => { },
			},
		),
		Blob, atob, btoa,
	};
	if (realAudio) {
		// decodeAudioData inspects the REAL bytes being decoded: a file
		// WITH an audio track decodes (to the real track), a silent file
		// rejects — the way Web Audio behaves.
		sandbox.AudioContext = function AudioContext() {
			this.decodeAudioData = async (arrayBuffer) => {
				const bytes = new Uint8Array(arrayBuffer);
				if (!moovHasAudioTrack(bytes)) {
					throw new Error('EncodingError: the file has no audio track');
				}
				return realAudio;
			};
			this.close = () => Promise.resolve();
		};
	}
	if (pageFetch) sandbox.fetch = pageFetch;
	if (lamejs) sandbox.lamejs = lamejs; // stands in for vendor/lame.min.js
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	const sender = { tab: { id: 42, url: 'https://example.com/' }, frameId: 3 };
	return {
		sent,
		downloadCalls,
		savedBlobs,
		get savedBlob() { return savedBlob; },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
		openStreamPort(jobId) {
			const port = {
				name: 'videoStream',
				jobId,
				postMessages: [],
				onMessage: { addListener: (fn) => { port._onMessage = fn; } },
				onDisconnect: { addListener: () => { } },
				postMessage: (m) => port.postMessages.push(m),
			};
			for (const fn of connectListeners) fn(port);
			return port;
		},
	};
}

/** Start a chunk job with the given REAL video bytes, ship them, and
    settle the save. Each saveBlob() waits for a 'complete' state, and an
    also-audio save calls it twice (video, then audio) — so fire the state
    after each save registers its listener, until the result is posted on
    the port. */
async function runChunkJob(env, msg, videoBytes) {
	env.callMessage({ type: 'downloadStart', jobId: msg.jobId, total: videoBytes.length,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v1', ...msg }, () => { });
	const port = env.openStreamPort(msg.jobId);
	port._onMessage({ type: 'chunk', data: videoBytes.subarray(0, videoBytes.length / 2) });
	port._onMessage({ type: 'chunk', data: videoBytes.subarray(videoBytes.length / 2) });
	port._onMessage({ type: 'done' });
	const posted = () => port.postMessages.some((m) => m && m.ok !== undefined && m.type !== 'chunk');
	for (let i = 0; i < 5 && !posted(); i++) {
		env.fireState(5, 'complete');
		await flush();
	}
	return port;
}

/** A fetch that can read data: URLs (thumbnails) and plain http(s) URLs. */
function makeSaveFetch() {
	return async (url) => {
		const u = String(url);
		if (u.startsWith('data:')) {
			const m = u.match(/^data:([^;]+);base64,(.*)$/);
			if (!m) return { ok: false, status: 400 };
			const bin = atob(m[2]);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			return { ok: true, blob: async () => new Blob([bytes], { type: m[1] }) };
		}
		if (/^https?:/i.test(u)) {
			return { ok: true, blob: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' }) };
		}
		return { ok: false, status: 400 };
	};
}

// B1) saveFile with text (subtitles): a .vtt blob is saved with the folder
{
	const env = makeBgEnv({ folder: FOLDER });
	let response = null;
	const vtt = 'WEBVTT\n\n00:00.000 --> 00:02.000\nHello\n';
	env.callMessage({ type: 'saveFile', text: vtt, mime: 'text/vtt', filename: 'clip.vtt' },
		(r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'saveFile(text) completes');
	assert.strictEqual(env.downloadCalls.length, 1);
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/clip.vtt`, 'subfolder prefixed');
	assert.strictEqual(env.savedBlob.type, 'text/vtt');
	assert.strictEqual(await env.savedBlob.text(), vtt, 'the text is saved verbatim');
	console.log('B1) saveFile text  ->  .vtt saved with folder  OK');
}

// B2) saveFile with a data URL (thumbnail): decoded and saved as image/jpeg
{
	const dataUrl = 'data:image/jpeg;base64,' + btoa('jpegbytes');
	const env = makeBgEnv({ folder: FOLDER, pageFetch: makeSaveFetch() });
	let response = null;
	env.callMessage({ type: 'saveFile', dataUrl, filename: 'thumb.jpg' }, (r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'saveFile(dataUrl) completes');
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/thumb.jpg`);
	assert.strictEqual(env.savedBlob.type, 'image/jpeg');
	assert.strictEqual(env.savedBlob.size, 9, 'the base64 payload decoded (jpegbytes)');
	console.log('B2) saveFile dataUrl  ->  decoded + saved  OK');
}

// B3) saveFile with a remote URL: saved when the host permission is granted;
//     a 'no-host-permission' sentinel when it is not
{
	const ok = makeBgEnv({ pageFetch: makeSaveFetch() });
	let r1 = null;
	ok.callMessage({ type: 'saveFile', url: 'https://cdn.example.com/poster.jpg', filename: 'poster.jpg' },
		(r) => { r1 = r; });
	await flush();
	ok.fireState(5, 'complete');
	await flush();
	assert(r1 && r1.ok === true, 'granted: remote save completes');
	assert.strictEqual(ok.downloadCalls.length, 1);
	assert.strictEqual(ok.downloadCalls[0].filename, 'poster.jpg');

	const denied = makeBgEnv({ hostGranted: false });
	let r2 = null;
	denied.callMessage({ type: 'saveFile', url: 'https://cdn.example.com/poster.jpg', filename: 'poster.jpg' },
		(r) => { r2 = r; });
	await flush();
	assert(r2 && r2.ok === false, 'denied: not saved');
	assert.strictEqual(r2.error, 'no-host-permission', 'the sentinel the popup retries on');
	assert.strictEqual(denied.downloadCalls.length, 0, 'nothing was saved');
	console.log('B3) saveFile url  ->  saved when granted, no-host-permission when not  OK');
}

// B4) chunk stream with alsoAudio: the REAL video AND a separate .wav
//     (the file's real audio track) are saved — video primary, keeps its
//     own extension and its bytes
{
	const env = makeBgEnv({ realAudio });
	const port = await runChunkJob(env, { jobId: 'j1', audioOnly: false, alsoAudio: true }, WITHAUDIO);
	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted ok');
	assert.strictEqual(env.downloadCalls.length, 2, 'two saves: video + audio');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp4', 'video first, .mp4 kept');
	assert.strictEqual(env.downloadCalls[1].filename, 'clip.wav', 'audio second, .wav');
	assert.strictEqual(env.savedBlobs.length, 2, 'two blobs saved');
	assert.strictEqual(Buffer.from(await env.savedBlobs[0].arrayBuffer()).equals(WITHAUDIO), true,
		'the video is saved byte-for-byte');
	assert.strictEqual(env.savedBlob.type, 'audio/wav', 'the last save is the audio');
	assert.strictEqual(env.savedBlob.size, 44 + AUDIO_FRAMES * 4, 'the real track, 16-bit PCM');
	console.log('B4) chunk + alsoAudio  ->  real video + separate .wav of the real track  OK');
}

// B5) alsoAudio on a SILENT video (the real test-silent.mp4, no audio
//     track): the decode fails exactly as Web Audio would — but the
//     video is still saved (byte-for-byte) and the result carries
//     audioError (not a hard failure)
{
	const env = makeBgEnv({ realAudio });
	const port = await runChunkJob(env, { jobId: 'j2', alsoAudio: true }, SILENT);
	const result = port.postMessages.find((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	assert(result, 'a result was posted');
	assert.strictEqual(result.ok, true, 'the video counts as saved');
	assert(/audio/i.test(result.audioError || ''), 'audioError is surfaced');
	assert.strictEqual(env.downloadCalls.length, 1, 'only the video was saved');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp4');
	assert.strictEqual(Buffer.from(await env.savedBlob.arrayBuffer()).equals(SILENT), true,
		'the silent video itself is saved byte-for-byte');
	console.log('B5) alsoAudio + SILENT video  ->  video saved, audioError surfaced  OK');
}

// B6) alsoAudio with the MP3 setting + a fake encoder: the separate audio
//     file is a .mp3 (the format setting applies to it too)
{
	function FakeMp3Encoder() {
		this.encodeBuffer = () => new Int8Array(32);
		this.flush = () => new Int8Array(8);
	}
	const env = makeBgEnv({
		realAudio,
		extraSettings: { audioFormat: 'mp3', mp3Bitrate: 192 },
		lamejs: { Mp3Encoder: FakeMp3Encoder },
	});
	const port = await runChunkJob(env, { jobId: 'j6', alsoAudio: true, title: 'T', host: 'h' }, WITHAUDIO);
	const result = port.postMessages.find((m) => m && m.ok !== undefined && m.type !== 'chunk');
	assert(result && result.ok === true, 'result ok');
	assert.strictEqual(env.downloadCalls.length, 2, 'video + audio saved');
	assert.strictEqual(env.downloadCalls[1].filename, 'clip.mp3', 'the audio file is .mp3');
	assert.strictEqual(env.savedBlob.type, 'audio/mpeg', 'encoded to MP3');
	console.log('B6) alsoAudio + MP3 setting  ->  separate .mp3 saved  OK');
}

/* ================= content/content.js ================= */

const CS = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

function makeContentEnv({
	pageFetch, directResponse = { ok: false, error: 'direct blocked' },
	streamResult = { type: 'result', ok: true }, host = null,
	sources = null, textTracks = null, trackEls = null,
} = {}) {
	const sent = [];
	const onMessageListeners = [];

	const videoEl = {
		currentSrc: (sources && sources[0]) || MP4,
		src: (sources && sources[0]) || '',
		duration: NaN,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		paused: true, muted: false, playbackRate: 1, maxPlaybackRate: 16, currentTime: 0,
		playCalls: 0,
		play() { videoEl.playCalls++; return Promise.resolve(); },
		pause() { videoEl.paused = true; },
		getAttribute: () => null,
		closest: () => null,
		querySelector: (sel) => (sel === 'source[src]' && sources ? { src: sources[0] } : null),
		querySelectorAll: (sel) => {
			if (sel === 'source[src]' && sources) return sources.map((u) => ({ src: u }));
			if (sel === 'track' && trackEls) return trackEls;
			return [];
		},
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	};
	if (textTracks) videoEl.textTracks = textTracks;

	const document = {
		documentElement: {},
		contains: () => true,
		querySelector: () => null,
		querySelectorAll: (sel) => (sel === 'video' ? [videoEl] : []),
	};

	const chrome = {
		runtime: {
			onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
			sendMessage: async (msg) => {
				sent.push(msg);
				if (msg.type === 'downloadDirect') return directResponse;
				if (msg.type === 'downloadViaBackground') return { ok: true };
				return { ok: true };
			},
			connect: () => {
				const port = {
					onMessage: { addListener: (fn) => { port._result = fn; } },
					onDisconnect: { addListener: () => { } },
					postMessage: (m) => { if (m.type === 'done') port._result(streamResult); },
					disconnect: () => { },
				};
				return port;
			},
		},
		storage: {
			local: { get: async () => ({}) },
			onChanged: { addListener: () => { } },
		},
	};

	const sandbox = {
		window: { addEventListener: () => { }, removeEventListener: () => { } },
		document, chrome,
		MutationObserver: class { observe() { } disconnect() { } },
		console,
		Date,
		setTimeout: () => 0,
		clearTimeout: () => { },
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		fetch: pageFetch,
	};
	if (host) sandbox.location = { hostname: host, href: `https://${host}/` };
	vm.createContext(sandbox);
	vm.runInContext(CS, sandbox);

	return {
		sent,
		videoEl,
		send(msg) {
			return new Promise((resolve) => {
				let asyncPending = false, done = false;
				for (const fn of onMessageListeners) {
					const ret = fn(msg, {}, (resp) => { if (!done) { done = true; resolve(resp); } });
					if (ret === true) asyncPending = true;
				}
				if (!done && !asyncPending) resolve(undefined);
			});
		},
	};
}

// A streaming-body fetch so the in-page fetch path has bytes to ship.
function makeStreamingFetch() {
	const values = [new Uint8Array(1024), new Uint8Array(1024)];
	let i = 0;
	return async () => ({
		ok: true,
		headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? '2048' : null) },
		body: {
			getReader: () => ({ read: async () => (i < values.length ? { value: values[i++] } : { done: true }) }),
		},
	});
}

// C1) collectSources: the list exposes every selectable source, and
//     hasSubtitles reflects the number of textTracks
{
	const sources = [MP4, 'https://cdn.example.com/videos/12345-1080.mp4'];
	const cue = { startTime: 1, endTime: 2, text: 'Hi' };
	const track = { label: 'English', language: 'en', mode: 'hidden', readyState: 1, cues: [cue],
		addEventListener: () => { }, removeEventListener: () => { } };
	const env = makeContentEnv({ sources, textTracks: [track] });
	const list = await env.send({ type: 'listVideos' });
	const v = list.videos[0];
	assert.strictEqual(v.sources.length, 2, 'both sources reported');
	assert.strictEqual(v.sources[0], sources[0], 'currentSrc first');
	assert.strictEqual(v.sources[1], sources[1], 'the <source> child second');
	assert.strictEqual(v.hasSubtitles, true, 'hasSubtitles true with one track');

	const none = makeContentEnv({});
	const list2 = await none.send({ type: 'listVideos' });
	assert.strictEqual(list2.videos[0].hasSubtitles, false, 'no tracks -> false');
	assert.ok(Array.isArray(list2.videos[0].sources), 'sources is always an array');
	console.log('C1) collectSources / hasSubtitles  ->  reported on the list  OK');
}

// C2) getSubtitles: the track's cues are serialized to WebVTT
{
	const cue = { startTime: 1.5, endTime: 3.25, text: 'Hello world' };
	const track = { label: 'English', language: 'en', mode: 'hidden', readyState: 1, cues: [cue],
		addEventListener: () => { }, removeEventListener: () => { } };
	const env = makeContentEnv({ textTracks: [track] });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'getSubtitles', id: vid });
	assert(resp && resp.ok === true, 'getSubtitles ok');
	assert.strictEqual(resp.subs.length, 1, 'one track');
	assert.strictEqual(resp.subs[0].label, 'English');
	assert.strictEqual(resp.subs[0].lang, 'en');
	assert(resp.subs[0].text.startsWith('WEBVTT'), 'starts with the WEBVTT header');
	assert(resp.subs[0].text.includes('00:01.500 --> 00:03.250'), 'cued timing present');
	assert(resp.subs[0].text.includes('Hello world'), 'the cue text present');
	console.log('C2) getSubtitles  ->  cues serialized to .vtt  OK');
}

// C3) an alsoAudio download skips the browser-driven direct path and carries
//     the flag on downloadStart (the background decodes the audio)
{
	const env = makeContentEnv({ pageFetch: makeStreamingFetch() });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.mp4', audioOnly: false, alsoAudio: true });
	assert(resp && resp.ok === true, 'alsoAudio download succeeds');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadDirect'), false,
		'no browser-driven direct download (nowhere to decode audio)');
	const start = env.sent.find((m) => m.type === 'downloadStart');
	assert.strictEqual(start.alsoAudio, true, 'downloadStart carries alsoAudio');
	assert.strictEqual(start.audioOnly, false, 'and audioOnly stays false');
	console.log('C3) content alsoAudio  ->  direct path skipped, flag on downloadStart  OK');
}

// C4) srcOverride: the chosen source wins over resolveSrc (which takes the
//     first) — the direct download is requested for the chosen URL
{
	const sources = [MP4, 'https://cdn.example.com/videos/99999.mp4'];
	const env = makeContentEnv({ sources, directResponse: { ok: true } });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.mp4', srcOverride: sources[1] });
	assert(resp && resp.ok === true, 'download with srcOverride succeeds');
	const direct = env.sent.find((m) => m.type === 'downloadDirect');
	assert(direct, 'the direct path is used');
	assert.strictEqual(direct.url, sources[1], 'the chosen source is downloaded, not the first');
	console.log('C4) srcOverride  ->  the picked source wins over resolveSrc  OK');
}

/* ================= popup/popup.js ================= */

const POPUP = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
/* popup.js delegates its filename rules to the shared module (popup.html
   loads it first); the sandbox must too, or the popup throws at startup. */
const NAMING = readFileSync(new URL('../shared/naming.js', import.meta.url), 'utf8');

function makeEl(tag) {
	const el = {
		tagName: String(tag).toUpperCase(),
		id: '',
		children: [],
		listeners: {},
		style: {},
		hidden: false,
		disabled: false,
		checked: false,
		value: '',
		textContent: '',
		title: '',
		type: '',
		className: '',
		dataset: {},
		parentElement: null,
		appendChild(c) { el.children.push(c); c.parentElement = el; return c; },
		append(...cs) { for (const c of cs) el.appendChild(c); },
		addEventListener(t, fn) { el.listeners[t] = fn; },
		querySelector(sel) { return query(el, sel); },
		closest(sel) {
			for (let p = el.parentElement; p; p = p.parentElement) {
				if (simpleMatches(p, sel)) return p;
			}
			return null;
		},
		classList: {
			add(c) { setCls(el, true, c); },
			remove(...cs) { cs.forEach((c) => setCls(el, false, c)); },
			contains(c) { return clsOf(el).includes(c); },
		},
	};
	Object.defineProperty(el, 'innerHTML', {
		get: () => el._innerHTML || '',
		set: (v) => { el._innerHTML = v; if (v === '') el.children.length = 0; },
	});
	return el;
}

const clsOf = (el) => (el.className || '').split(/\s+/).filter(Boolean);
function setCls(el, on, c) {
	const s = new Set(clsOf(el));
	if (on) s.add(c); else s.delete(c);
	el.className = [...s].join(' ');
}

function walk(root) {
	const out = [];
	(function rec(el) { for (const c of el.children) { out.push(c); rec(c); } })(root);
	return out;
}

function simpleMatches(el, sel) {
	if (sel.startsWith('#')) return el.id === sel.slice(1);
	if (sel.startsWith('.')) {
		const want = sel.split('.').filter(Boolean);
		const have = clsOf(el);
		return want.every((c) => have.includes(c));
	}
	return el.tagName === sel.toUpperCase();
}

function query(root, sel) {
	const parts = sel.trim().split(/\s+/);
	if (parts.length === 1) {
		for (const el of walk(root)) if (simpleMatches(el, parts[0])) return el;
		return null;
	}
	const first = query(root, parts[0]);
	return first ? query(first, parts.slice(1).join(' ')) : null;
}

function makePopupEnv({
	audioOnly = false, settings = null, videos = null, holdDownloads = false,
	downloadResponse = null, subs = null,
} = {}) {
	const sent = [];

	const defaultVideo = {
		id: 'v1',
		title: 'Test Video',
		titleFromPage: true,
		titleCandidates: [{ text: 'Test Video', domWeight: 100 }],
		src: 'blob:http://example.com/abc',
		kind: 'blob',
		mime: 'video/mp4',
		size: null,
		duration: 10,
		thumbnail: 'data:image/jpeg;base64,AAAA',
		sources: [],
		hasSubtitles: false,
		status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
	};
	const videoList = videos || [defaultVideo];
	const storedSettings = settings || { downloadFolder: '', audioOnly };

	const byId = {};
	for (const id of ['status', 'list', 'empty', 'audioNote', 'refresh', 'settings', 'downloadAll']) {
		const el = makeEl(id === 'list' ? 'ul' : 'div');
		el.id = id;
		byId[id] = el;
	}
	const body = makeEl('body');
	body.append(...Object.values(byId));

	const document = {
		body,
		createElement: (tag) => makeEl(tag),
		querySelector(sel) {
			if (sel.startsWith('#')) return byId[sel.slice(1)] || null;
			return query(body, sel);
		},
	};

	const chrome = {
		tabs: {
			query: async () => [{ id: 42, url: 'https://example.com/', title: 'Example' }],
			sendMessage: async (_tabId, msg) => {
				sent.push(msg);
				if (msg.type === 'listVideos') return { ok: true, videos: videoList };
				if (msg.type === 'getSubtitles') {
					return subs ? { ok: true, subs } : { ok: false, error: 'no subtitles' };
				}
				if (msg.type === 'downloadVideo' && holdDownloads) return new Promise(() => { });
				if (msg.type === 'downloadVideo' && downloadResponse) return downloadResponse;
				return { ok: true, source: 'fetch' };
			},
			reload: async () => { },
		},
		webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
		runtime: {
			onMessage: { addListener: () => { } },
			sendMessage: async (msg) => {
				sent.push(msg);
				if (msg.type === 'saveFile') return { ok: true };
				return {};
			},
			openOptionsPage: async () => { },
		},
		permissions: {
			contains: async () => true,
			request: async () => true,
			onAdded: { addListener: () => { } },
		},
		storage: {
			local: { get: async () => ({ settings: storedSettings }) },
			onChanged: { addListener: () => { } },
		},
	};

	const sandbox = {
		document, chrome, console,
		Date,
		setTimeout, clearTimeout,
		Promise,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{ createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		),
		Blob,
	};
	vm.createContext(sandbox);
	vm.runInContext(NAMING, sandbox); // shared filename rules (popup.js expects them)
	vm.runInContext(POPUP, sandbox);

	return {
		byId,
		sent,
		get row() { return query(body, '.row'); },
		rows: () => walk(body).filter((el) => clsOf(el).includes('row')),
		toggleInput: (row) => query(row || query(body, '.row'), '.audio-toggle input'),
		alsoInput: (row) => query(row || query(body, '.row'), '.also-toggle input'),
		selectInput: (row) => query(row || query(body, '.row'), '.row-select'),
		sourcePick: (row) => query(row || query(body, '.row'), '.source-pick'),
		thumbSave: (row) => query(row || query(body, '.row'), '.thumb-save'),
		ccSave: (row) => query(row || query(body, '.row'), '.cc-save'),
		downloadBtn: (row) => query(row || query(body, '.row'), '.download'),
		renameOpen: (row) => query(row || query(body, '.row'), '.rename-open'),
		renameInput: (row) => query(row || query(body, '.row'), '.rename input'),
		lastDownloadMsg() {
			return [...sent].reverse().find((m) => m.type === 'downloadVideo');
		},
		downloadMsgs: () => sent.filter((m) => m.type === 'downloadVideo'),
		saveFileMsgs: () => sent.filter((m) => m.type === 'saveFile'),
	};
}

const makeV = (id, title) => ({
	id,
	title,
	titleFromPage: true,
	titleCandidates: [{ text: title, domWeight: 100 }],
	src: `blob:http://example.com/${id}`,
	kind: 'blob',
	mime: 'video/mp4',
	size: null,
	duration: 10,
	thumbnail: 'data:image/jpeg;base64,AAAA',
	sources: [],
	hasSubtitles: false,
	status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
});

// P1) the "also audio" toggle: the button says "Video + Audio", and the
//     download carries alsoAudio=true / audioOnly=false
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	const also = env.alsoInput();
	assert(also, 'the also-audio toggle is rendered');
	assert.strictEqual(also.checked, false, 'off by default');
	also.checked = true;
	also.listeners.change();
	assert.strictEqual(env.downloadBtn().textContent, 'Video + Audio', 'button label');
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.alsoAudio, true, 'alsoAudio rides the message');
	assert.strictEqual(msg.audioOnly, false, 'audioOnly stays false');
	assert.strictEqual(msg.filename, 'Test Video.mp4', 'the video keeps its extension');
	console.log('P1) also-audio toggle  ->  label + alsoAudio=true, video extension kept  OK');
}

// P2) the toggles are mutually exclusive: checking one unchecks the other
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	const audio = env.toggleInput();
	const also = env.alsoInput();
	audio.checked = true;
	audio.listeners.change();
	also.checked = true;
	also.listeners.change();
	assert.strictEqual(also.checked, true, 'also is checked');
	assert.strictEqual(audio.checked, false, 'checking also unchecks audio');
	assert.strictEqual(env.downloadBtn().textContent, 'Video + Audio', 'mode is both');

	audio.checked = true;
	audio.listeners.change();
	assert.strictEqual(audio.checked, true, 'audio checked again');
	assert.strictEqual(also.checked, false, 'checking audio unchecks also');
	assert.strictEqual(env.downloadBtn().textContent, 'Audio', 'mode is audio');
	console.log('P2) mutual exclusivity  ->  checking one unchecks the other  OK');
}

// P3) audioError from the background: the button stays "saved" but the
//     audio failure is surfaced (title + status)
{
	const env = makePopupEnv({
		audioOnly: false,
		downloadResponse: { ok: true, source: 'fetch', audioError: 'no decodable audio track' },
	});
	await settle();
	const also = env.alsoInput();
	also.checked = true;
	env.downloadBtn().listeners.click();
	await settle();
	const btn = env.downloadBtn();
	assert.strictEqual(btn.textContent, '✓ Saved', 'the video still counts as saved');
	assert(/Audio/.test(btn.title || '') && /no decodable audio/i.test(btn.title || ''),
		'the audio failure is on the button title');
	assert(/could not be saved/i.test(env.byId.status.textContent), 'and in the status line');
	console.log('P3) audioError  ->  video saved, audio failure surfaced  OK');
}

// P4) source picker: rendered only when the video has >1 source; the chosen
//     URL rides the download as srcOverride
{
	const sources = ['https://cdn.example.com/v-720.mp4', 'https://cdn.example.com/v-1080.mp4'];
	const v = { ...makeV('v1', 'Multi'), src: sources[0], kind: 'url', sources };
	const env = makePopupEnv({ videos: [v] });
	await settle();
	const pick = env.sourcePick();
	assert(pick, 'a source picker is rendered for a multi-source video');
	assert.strictEqual(pick.children.length, 2, 'two options');
	pick.value = sources[1];
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.srcOverride, sources[1], 'the chosen source rides the message');

	const single = { ...makeV('v1', 'Single'), src: 'https://cdn.example.com/one.mp4', kind: 'url', sources: ['https://cdn.example.com/one.mp4'] };
	const env2 = makePopupEnv({ videos: [single] });
	await settle();
	assert.strictEqual(env2.sourcePick(), null, 'no picker with a single source');
	console.log('P4) source picker  ->  rendered when >1 source, choice rides srcOverride  OK');
}

// P5) save thumbnail: the row's decoded frame is saved as a .jpg through the
//     background (with the site-folder prefix when site folders are on)
{
	const env = makePopupEnv({
		settings: { downloadFolder: '', audioOnly: false, siteFolders: true },
	});
	await settle();
	const btn = env.thumbSave();
	assert(btn, 'the thumbnail button is always rendered');
	btn.listeners.click();
	await settle();
	const msgs = env.saveFileMsgs();
	assert.strictEqual(msgs.length, 1, 'one saveFile request');
	assert.strictEqual(msgs[0].filename, 'example.com/Test Video.jpg', 'site-folder + .jpg name');
	assert(typeof msgs[0].dataUrl === 'string' && msgs[0].dataUrl.startsWith('data:'), 'the data URL is sent');
	assert(btn.classList.contains('saved'), 'the button flashes saved');
	console.log('P5) save thumbnail  ->  .jpg via saveFile (site folder)  OK');
}

// P6) save subtitles: offered only when hasSubtitles; each track is saved as
//     .vtt through the background
{
	const subs = [{ label: 'English', lang: 'en', text: 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n' }];
	const v = { ...makeV('v1', 'Subbed'), hasSubtitles: true };
	const env = makePopupEnv({ videos: [v], subs });
	await settle();
	const btn = env.ccSave();
	assert(btn, 'the subtitles button is rendered when hasSubtitles');
	btn.listeners.click();
	await settle();
	const getSub = [...env.sent].reverse().find((m) => m.type === 'getSubtitles');
	assert(getSub, 'the content script is asked for the subtitles');
	const save = env.saveFileMsgs()[0];
	assert(save, 'a saveFile request follows');
	assert.strictEqual(save.filename, 'Subbed.vtt', 'single track -> <stem>.vtt');
	assert.strictEqual(save.mime, 'text/vtt');
	assert(save.text.startsWith('WEBVTT'), 'the .vtt body is sent');
	assert(btn.classList.contains('saved'), 'the button flashes saved');

	const noSubs = { ...makeV('v1', 'Plain'), hasSubtitles: false };
	const env2 = makePopupEnv({ videos: [noSubs] });
	await settle();
	assert.strictEqual(env2.ccSave(), null, 'no subtitles button without tracks');
	console.log('P6) save subtitles  ->  offered when tracks exist, saved as .vtt  OK');
}

// P7) Download-all selection: with one row checked, only it downloads; with
//     none checked, all idle rows download (the old behavior)
{
	const two = [makeV('v1', 'First'), makeV('v2', 'Second')];

	// One row selected -> only that row starts (held in flight).
	const envSel = makePopupEnv({ videos: two, holdDownloads: true });
	await settle();
	const rows = envSel.rows();
	assert.strictEqual(rows.length, 2);
	const sel1 = envSel.selectInput(rows[0]);
	assert(sel1, 'a select checkbox is rendered per row');
	sel1.checked = true;
	envSel.byId.downloadAll.listeners.click();
	await settle();
	assert.strictEqual(envSel.downloadMsgs().length, 1, 'only the selected row started');
	assert.strictEqual(envSel.lastDownloadMsg().id, 'v1', 'it is the first (checked) row');

	// None selected -> every idle row starts (pool of 2 so both held rows
	// can start; the default pool of 1 would start only the first).
	const envAll = makePopupEnv({
		settings: { audioOnly: false, maxConcurrent: 2 },
		videos: two,
		holdDownloads: true,
	});
	await settle();
	envAll.byId.downloadAll.listeners.click();
	await settle();
	assert.strictEqual(envAll.downloadMsgs().length, 2, 'no selection: all idle rows start');
	console.log('P7) download-all selection  ->  checked rows only, or all when none checked  OK');
}

console.log('\nall feature tests passed');
