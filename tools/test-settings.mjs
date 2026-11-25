/* Smoke test for the settings features:
   - background: the configured subfolder (chrome.storage.local) is
     prefixed to the chrome.downloads filename on every save path
     (direct download, chunk streams, background fetch);
   - background: "save as audio only" decodes the audio track (via the
     Web Audio API) and saves a 16-bit PCM .wav with a .wav name — run
     on the REAL test-withaudio.mp4 (the decoded track is the file's
     actual audio, extracted by ffmpeg);
   - background: "save as audio only" on a SILENT video (the real
     test-silent.mp4, no audio track) fails cleanly — nothing saved, a
     "Download failed" notice with the reason;
   - background: without the setting, the old behavior is unchanged
     (no folder, no conversion) — even a corrupted video
     (test-partlycorrupted.mp4) is saved byte-for-byte as-is;
   - content: audioOnly downloads never take the browser-driven direct
     path (it would save the video as-is) and carry the audioOnly flag
     on downloadStart;
   - options: the folder input is sanitized (separators, '.', '..')
     before it is persisted.
   Prereqs: ffmpeg on PATH (extracts the real audio track).
   Run: node tools/test-settings.mjs */
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const MP4 = 'https://cdn.example.com/videos/12345.mp4';
const FOLDER = 'Videos/Movies';

/* ================= background.js ================= */

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

/* ================= the real test videos (tools/assets) ================= */
const WITHAUDIO = readFileSync(new URL('./assets/test-withaudio.mp4', import.meta.url));   // video + audio track
const PARTIAL = readFileSync(new URL('./assets/test-partlycorrupted.mp4', import.meta.url)); // truncated mid-mdat
const SILENT = readFileSync(new URL('./assets/test-silent.mp4', import.meta.url));         // video, NO audio track

/** Does this MP4's moov box declare an audio track (an 'mp4a' sample
    entry)? The same structural fact Web Audio's decodeAudioData() uses
    to accept or reject a file: a file without an audio track cannot be
    decoded to an AudioBuffer. */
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
	const dir = mkdtempSync(join(tmpdir(), 'vid-dl-settings-'));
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

function makeBgEnv({ folder = '', realAudio = null, pageFetch = null, extraSettings = null, lamejs = null,
	senderUrl = null, tabUrl = null, notifGranted = true,
	fetchFilename = 'server-forced.mp4', jobConnectTimeoutMs = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const progressListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const updateCalls = [];
	const cancelCalls = [];
	const notificationCalls = [];
	const iconCalls = [];
	let savedBlob = null;

	const chrome = {
		alarms: { create: () => { }, clear: () => { }, onAlarm: { addListener: () => { } } },
		action: {
			setIcon: async (d) => { iconCalls.push(d); },
			setBadgeBackgroundColor: async () => { },
			setBadgeText: async (d) => { iconCalls.push(d); },
		},
		runtime: {
			onInstalled: { addListener: () => { } },
			onMessage: { addListener: (fn) => msgListeners.push(fn) },
			onConnect: { addListener: (fn) => connectListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return {}; },
		},
		tabs: {
			// tabUrl (optional): a resolvable tab, for the icon/badge
			// flows (videosChanged, blocklist). Default: none (old tests).
			get: async () => { if (tabUrl) return { id: 42, url: tabUrl }; throw new Error('no tab'); },
			onUpdated: { addListener: () => { } },
			onRemoved: { addListener: () => { } },
			query: async () => (tabUrl ? [{ id: 42, url: tabUrl }] : []),
		},
		webNavigation: { onCommitted: { addListener: () => { } } },
		// Only the "notifications" permission is gated; every other
		// contains() check (host permissions) stays granted.
		permissions: {
			contains: async (d) => !(d && d.permissions && d.permissions.includes('notifications')) || notifGranted,
			request: async () => true,
		},
		notifications: {
			create: async (id, options) => { notificationCalls.push({ id, options }); return id; },
		},
		storage: {
			local: {
				get: async () => ({ settings: { downloadFolder: folder, audioOnly: false, ...(extraSettings || {}) } }),
				set: async () => { },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (opts) => { downloadCalls.push(opts); return 5; },
			cancel: async (id) => { cancelCalls.push(id); },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: {
				addListener: (fn) => progressListeners.push(fn),
				removeListener: (fn) => { const i = progressListeners.indexOf(fn); if (i >= 0) progressListeners.splice(i, 1); },
			},
			search: async ({ id }) => [{ id }],
			fetch: async (id) => ({ id, filename: fetchFilename }), // default forces the rename path
			update: async (id, props) => { updateCalls.push(props); return { id }; },
		},
	};

	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		// A real URL constructor (the blocklist's hostOf() parses with it)
		// plus the object-URL statics the save path uses.
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{
				createObjectURL: (b) => { savedBlob = b; return 'blob:fake'; },
				revokeObjectURL: () => { },
			},
		),
		Blob, atob, btoa,
	};
	if (realAudio) {
		// decodeAudioData is what decodeAudioTrack() relies on. It
		// inspects the REAL bytes being decoded: a file WITH an audio
		// track decodes (to the real track), a silent file rejects — the
		// same way Web Audio behaves.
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
	if (jobConnectTimeoutMs) sandbox.__JOB_CONNECT_TIMEOUT_MS = jobConnectTimeoutMs;
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	// A content script in an iframe of tab 42 (sender.frameId is a
	// top-level sender property in Chrome). senderUrl (optional) is the
	// page the content script sits on — the blocklist is checked against
	// it.
	const sender = { tab: { id: 42, url: senderUrl }, frameId: 3 };

	return {
		sent,
		downloadCalls,
		updateCalls,
		cancelCalls,
		notificationCalls,
		iconCalls,
		get savedBlob() { return savedBlob; },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
		/** Simulate the content script opening the chunk port for jobId. */
		openStreamPort(jobId) {
			const port = {
				name: 'videoStream',
				jobId,
				postMessages: [],
				disconnected: false,
				onMessage: { addListener: (fn) => { port._onMessage = fn; } },
				onDisconnect: { addListener: () => { } },
				postMessage: (m) => port.postMessages.push(m),
				disconnect: () => { port.disconnected = true; },
			};
			for (const fn of connectListeners) fn(port);
			return port;
		},
	};
}

/** Structural check of an encoded WAV blob (RIFF header + sizes). */
async function readWav(blob) {
	const buf = await blob.arrayBuffer();
	const dv = new DataView(buf);
	const str = (o, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(o + i)); return s; };
	return {
		size: buf.byteLength,
		riff: str(0, 4),
		riffSize: dv.getUint32(4, true),
		wave: str(8, 4),
		fmt: str(12, 4),
		fmtSize: dv.getUint32(16, true),
		pcm: dv.getUint16(20, true),
		channels: dv.getUint16(22, true),
		sampleRate: dv.getUint32(24, true),
		byteRate: dv.getUint32(28, true),
		blockAlign: dv.getUint16(32, true),
		bits: dv.getUint16(34, true),
		data: str(36, 4),
		dataSize: dv.getUint32(40, true),
		firstSample: dv.getInt16(44, true),
	};
}

function assertWav(w, { size, dataSize, channels, sampleRate } = {}) {
	assert.strictEqual(w.riff, 'RIFF');
	assert.strictEqual(w.wave, 'WAVE');
	assert.strictEqual(w.fmt, 'fmt ');
	assert.strictEqual(w.pcm, 1, 'PCM format');
	assert.strictEqual(w.bits, 16, '16-bit');
	assert.strictEqual(w.data, 'data');
	assert.strictEqual(w.blockAlign, channels * 2);
	assert.strictEqual(w.byteRate, sampleRate * channels * 2);
	if (size) assert.strictEqual(w.size, size);
	if (dataSize) {
		assert.strictEqual(w.dataSize, dataSize);
		assert.strictEqual(w.riffSize, 36 + dataSize);
	}
}

// 1) direct download with a folder setting: the filename is prefixed,
//    and the post-settle rename keeps the folder
{
	const env = makeBgEnv({ folder: FOLDER });
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4', videoId: 'v1' },
		(r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls.length, 1, 'download requested');
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/v.mp4`, 'subfolder prefixed');

	// The (mock) server forced a different name -> the enforced rename
	// must restore our name AND keep the subfolder.
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'still completes as before');
	assert.strictEqual(env.updateCalls.length, 1, 'rename enforced');
	assert.strictEqual(env.updateCalls[0].filename, `${FOLDER}/v.mp4`, 'rename keeps the subfolder');
	console.log('1) direct + folder  ->  prefixed filename, rename keeps folder  OK');
}

// 2) direct download without a folder setting: unchanged behavior
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4' }, (r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls[0].filename, 'v.mp4', 'no folder -> bare filename');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);
	console.log('2) direct, no folder  ->  bare filename (regression)  OK');
}

// 3) chunk stream with audioOnly: the captured bytes (the REAL
//    test-withaudio.mp4) are decoded and saved as a valid 16-bit PCM
//    .wav carrying the REAL audio track, with a .wav name + folder
{
	const env = makeBgEnv({ folder: FOLDER, realAudio });
	let startOk = null;
	env.callMessage({ type: 'downloadStart', jobId: 'j1', total: WITHAUDIO.length,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v2', audioOnly: true },
		(r) => { startOk = r && r.ok; });
	assert.strictEqual(startOk, true, 'downloadStart accepted');
	const port = env.openStreamPort('j1');
	assert(port._onMessage, 'background accepted the port');

	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(0, WITHAUDIO.length / 2) });
	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(WITHAUDIO.length / 2) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await flush();

	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted on the port');
	assert(env.savedBlob, 'a blob was saved');
	assert.strictEqual(env.savedBlob.type, 'audio/wav');
	const w = await readWav(env.savedBlob);
	// 2 ch x AUDIO_FRAMES x 2 bytes of the real track
	assertWav(w, { size: 44 + AUDIO_FRAMES * 4, dataSize: AUDIO_FRAMES * 4, channels: 2, sampleRate: 44100 });
	const wavBuf = new Uint8Array(await env.savedBlob.arrayBuffer());
	let nonZero = 0;
	for (let i = 44; i < 44 + 2000; i += 2) {
		if (wavBuf[i] !== 0 || wavBuf[i + 1] !== 0) nonZero++;
	}
	assert(nonZero > 0, 'the real (audible) samples are in the WAV');
	assert.strictEqual(env.downloadCalls.length, 1);
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/clip.wav`,
		'audio-only save: .wav name + subfolder');
	console.log('3) chunk stream + audioOnly  ->  real track saved as valid 16-bit PCM .wav  OK');
}

// 3b) chunk stream with audioOnly on a SILENT video (the real
//     test-silent.mp4, which has no audio track): the decode rejects
//     exactly as Web Audio would — a clear failure, NOTHING saved (not
//     even the video), and a "Download failed" notice with the reason
{
	const env = makeBgEnv({ realAudio });
	let startOk = null;
	env.callMessage({ type: 'downloadStart', jobId: 'j1b', total: SILENT.length,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v2b', audioOnly: true },
		(r) => { startOk = r && r.ok; });
	assert.strictEqual(startOk, true, 'downloadStart accepted');
	const port = env.openStreamPort('j1b');
	port._onMessage({ type: 'chunk', data: SILENT.subarray(0, SILENT.length / 2) });
	port._onMessage({ type: 'chunk', data: SILENT.subarray(SILENT.length / 2) });
	port._onMessage({ type: 'done' });
	await flush();

	const result = port.postMessages.find((m) => m && m.type === 'result');
	assert(result, 'a result was posted on the port');
	assert.strictEqual(result.ok, false, 'reported as a failure');
	assert(/no decodable audio|extract audio/i.test(result.error || ''),
		'a clear "no audio track" reason');
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing was saved (not even the video)');
	assert.strictEqual(env.savedBlob, null, 'no blob reached the save');
	assert.strictEqual(env.notificationCalls.length, 1, 'the failure is notified');
	assert.strictEqual(env.notificationCalls[0].options.title, 'Download failed');
	assert(env.notificationCalls[0].options.message.includes('clip.mp4'),
		'the file name is in the message');
	console.log('3b) audioOnly on a SILENT video  ->  clean failure, nothing saved, notified  OK');
}

// 4) chunk stream WITHOUT audioOnly: the video bytes are saved as-is —
//    even when they are a CORRUPTED file (test-partlycorrupted.mp4):
//    the extension does not validate content, it saves the bytes
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadStart', jobId: 'j2', total: PARTIAL.length,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v3' }, () => { });
	const port = env.openStreamPort('j2');
	port._onMessage({ type: 'chunk', data: PARTIAL.subarray(0, PARTIAL.length / 2) });
	port._onMessage({ type: 'chunk', data: PARTIAL.subarray(PARTIAL.length / 2) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete');
	await flush();

	assert.strictEqual(env.savedBlob.type, 'video/mp4', 'not converted without the setting');
	assert.strictEqual(env.savedBlob.size, PARTIAL.length, 'the raw video bytes, complete');
	assert.strictEqual(Buffer.from(await env.savedBlob.arrayBuffer()).equals(PARTIAL), true,
		'byte-for-byte identical to the (corrupted) source');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp4');
	console.log('4) chunk stream, no audioOnly  ->  corrupted video saved as-is, byte-identical  OK');
}

// 5) background-fetch path with audioOnly: the REAL video is fetched,
//    its audio track decoded + saved as a .wav with the real track
{
	// A body without a readable stream -> the res.blob() branch of
	// backgroundFetchDownload.
	const pageFetch = async () => ({
		ok: true,
		headers: { get: () => null },
		blob: async () => new Blob([WITHAUDIO], { type: 'video/mp4' }),
	});
	const env = makeBgEnv({ folder: FOLDER, realAudio, pageFetch });
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: MP4, filename: 'bg.mp4', videoId: 'v4', audioOnly: true },
		(r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'background fetch + audioOnly completes');
	assert.strictEqual(env.savedBlob.type, 'audio/wav');
	const w = await readWav(env.savedBlob);
	assertWav(w, { size: 44 + AUDIO_FRAMES * 4, dataSize: AUDIO_FRAMES * 4, channels: 2, sampleRate: 44100 });
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/bg.wav`);
	console.log('5) background fetch + audioOnly  ->  real track saved as .wav  OK');
}

// 6) conflict handling + save-as dialog from the settings page reach
//    chrome.downloads on the browser-driven path
{
	const env = makeBgEnv({ extraSettings: { conflictAction: 'overwrite', saveAs: true } });
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4', videoId: 'vconf' },
		(r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls.length, 1, 'download requested');
	assert.strictEqual(env.downloadCalls[0].conflictAction, 'overwrite', 'conflictAction from settings');
	assert.strictEqual(env.downloadCalls[0].saveAs, true, 'saveAs from settings');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'still completes as before');
	console.log('6) direct + conflict settings  ->  chrome.downloads gets them  OK');
}

// 7) audio-only with MP3 format: the bundled encoder is used (fake lamejs
//    in the sandbox), the blob is audio/mpeg, the name is .mp3, and the
//    constructor got kbps (not bps)
{
	const ctorCalls = [];
	function FakeMp3Encoder(channels, sampleRate, kbps) {
		ctorCalls.push({ channels, sampleRate, kbps });
		this.encodeBuffer = () => new Int8Array(32); // one MP3 frame
		this.flush = () => new Int8Array(8);        // the tail
	}
	const env = makeBgEnv({
		folder: FOLDER,
		realAudio,
		extraSettings: { audioFormat: 'mp3', mp3Bitrate: 128, conflictAction: 'prompt' },
		lamejs: { Mp3Encoder: FakeMp3Encoder },
	});
	env.callMessage({ type: 'downloadStart', jobId: 'jmp3', total: WITHAUDIO.length,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'vmp3', audioOnly: true }, () => { });
	const port = env.openStreamPort('jmp3');
	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(0, WITHAUDIO.length / 2) });
	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(WITHAUDIO.length / 2) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await flush();

	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted on the port');
	assert(env.savedBlob, 'a blob was saved');
	assert.strictEqual(env.savedBlob.type, 'audio/mpeg');
	// The fake encoder emits one 32-byte "frame" per encodeBuffer() call
	// (one per 1152-sample block) + the 8-byte flush tail.
	const mp3Blocks = Math.ceil(AUDIO_FRAMES / 1152);
	assert.strictEqual(env.savedBlob.size, mp3Blocks * 32 + 8, 'one fake frame per block + flush tail');
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/clip.mp3`, '.mp3 name + subfolder');
	assert.strictEqual(env.downloadCalls[0].conflictAction, 'prompt', 'conflict settings apply on this path too');
	assert.strictEqual(ctorCalls.length, 1, 'encoder constructed once');
	assert.deepStrictEqual(ctorCalls[0], { channels: 2, sampleRate: 44100, kbps: 128 },
		'Mp3Encoder(channels, sampleRate, kbps)');
	console.log('7) chunk stream + MP3  ->  lamejs used, audio/mpeg saved  OK');
}

// 8) cancelDownload on an in-flight chunk stream: the stream port gets a
//    canceled result (the content script reports it, not "lost connection")
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadStart', jobId: 'jcan', total: 100,
		mime: 'video/mp4', filename: 'c.mp4', videoId: 'vcan' }, () => { });
	const port = env.openStreamPort('jcan');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	env.callMessage({ type: 'cancelDownload', videoId: 'vcan' }, () => { });
	await flush();
	assert(port.postMessages.some((m) => m && m.type === 'result' && m.ok === false && /cancel/i.test(m.error || '')),
		'canceled result posted on the port');
	console.log('8) cancelDownload (stream)  ->  canceled result on the port  OK');
}

// 9) cancelDownload on a browser-driven download: chrome.downloads.cancel
//    is called with the tracked id, and the save reports "canceled"
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4', videoId: 'vbcan' },
		(r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls.length, 1, 'download in flight');
	assert(response === null, 'still waiting for the final state');
	env.callMessage({ type: 'cancelDownload', videoId: 'vbcan' }, () => { });
	await flush();
	assert.deepStrictEqual(env.cancelCalls, [5], 'chrome.downloads.cancel called with the tracked id');
	env.fireState(5, 'canceled'); // the browser reports the canceled state
	await flush();
	assert(response && response.ok === false, 'reported as a failure');
	assert(/cancel/i.test((response && response.error) || ''), 'canceled error message');
	console.log('9) cancelDownload (browser)  ->  downloads.cancel called, canceled error  OK');
}

// 10) cancelDownload on an in-flight background fetch: the read loop stops
//     and nothing is saved. The mock reader hangs on its second read, so
//     the cancel flag is what makes the loop bail (the AbortController in
//     real code stops the pending read immediately; the mock ignores it).
{
	// Chunk 1 arrives at once; chunk 2 is held behind a gate. When the
	// test releases it, the read loop's NEXT flag check (top of the
	// iteration) sees the cancel and bails — exactly what the
	// AbortController does instantly for a real pending read.
	const first = new Uint8Array(1024);
	const second = new Uint8Array(1024);
	let i = 0;
	let release = null;
	const gate = new Promise((r) => { release = r; });
	const pageFetch = async () => ({
		ok: true,
		headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? '2048' : null) },
		body: {
			getReader: () => ({
				read: async () => {
					if (i === 0) { i = 1; return { value: first }; }
					if (i === 1) { i = 2; await gate; return { value: second }; }
					return { done: true };
				},
				cancel: async () => { },
			}),
		},
	});
	const env = makeBgEnv({ pageFetch });
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: MP4, filename: 'bg.mp4', videoId: 'vhang' },
		(r) => { response = r; });
	await flush(); // first chunk read, second read pending
	assert(response === null, 'still in flight');
	env.callMessage({ type: 'cancelDownload', videoId: 'vhang' }, () => { });
	await flush();
	assert(response === null, 'waits for the read loop to notice the flag');
	release(); // let the pending read settle -> the next flag check bails
	await flush();
	assert(response && response.ok === false, 'reported as a failure');
	assert(/cancel/i.test((response && response.error) || ''), 'canceled error message');
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing was saved');
	console.log('10) cancelDownload (bg fetch)  ->  stopped, nothing saved  OK');
}

// 11) ensureWavName: swap the extension, keep the stem, default to 'audio'
//    (the real function, loaded in a bare context: top-level functions
//    of a vm script are properties of that context's global object)
{
	const sandbox = {
		console,
		setTimeout, clearTimeout,
		chrome: {
			alarms: { onAlarm: { addListener: () => { } } },
			runtime: {
				onInstalled: { addListener: () => { } },
				onMessage: { addListener: () => { } },
				onConnect: { addListener: () => { } },
			},
			tabs: { onUpdated: { addListener: () => { } }, onRemoved: { addListener: () => { } } },
			webNavigation: { onCommitted: { addListener: () => { } } },
		},
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);
	const fn = sandbox.ensureWavName;
	assert.strictEqual(typeof fn, 'function', 'ensureWavName is reachable');
	assert.strictEqual(fn('my video.mp4'), 'my video.wav');
	assert.strictEqual(fn('clip.mkv'), 'clip.wav');
	assert.strictEqual(fn('audio'), 'audio.wav');
	assert.strictEqual(fn(''), 'audio.wav');
	const fn3 = sandbox.ensureAudioName;
	assert.strictEqual(typeof fn3, 'function', 'ensureAudioName is reachable');
	assert.strictEqual(fn3('my video.mp4', 'mp3'), 'my video.mp3');
	assert.strictEqual(fn3('clip.mkv', 'wav'), 'clip.wav');
	assert.strictEqual(fn3('', 'mp3'), 'audio.mp3', 'empty stem defaults to "audio"');
	console.log('11) ensureWavName / ensureAudioName  ->  extension swapped, stem kept  OK');
}

/* ================= content/content.js ================= */

const CS = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

function makeContentEnv({
	pageFetch = null,
	directResponse = { ok: false, error: 'direct blocked' },
	streamResult = { type: 'result', ok: true },
	settings = null,
	host = null,           // the page's hostname (location.hostname)
	blobSrc = null,        // a blob: source (MSE path) instead of the MP4 URL
	duration = NaN,        // a finite timeline lets the full-capture drive run
	buffered = null,       // [start, end] of one buffered range
	realTimers = false,    // real setTimeout: the drive's sleeps actually elapse
} = {}) {
	const sent = [];
	const onMessageListeners = [];
	const windowListeners = {};

	const videoEl = {
		currentSrc: blobSrc || MP4,
		src: blobSrc || '',
		duration,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		// Full-capture drive fields (the drive mutates + restores these):
		paused: true,
		muted: false,
		playbackRate: 1,
		maxPlaybackRate: 16,
		currentTime: 0,
		playCalls: 0,
		play() { videoEl.playCalls++; return Promise.resolve(); },
		pause() { videoEl.paused = true; },
		getAttribute: () => null,
		closest: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	};
	if (buffered) {
		videoEl.buffered = {
			length: 1,
			start: () => buffered[0],
			end: () => buffered[1],
		};
	}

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
			// The content script caches its list filters (hideHidden) from
			// here; the .then() bootstrap settles before the test's first
			// await, so the list is already filtered by the time it is read.
			local: { get: async () => ({ settings }) },
			onChanged: { addListener: () => { } },
		},
	};

	const sandboxWindow = {
		// Recorded so tests can (a) inject MSE hook messages and (b)
		// verify the blocklist shutdown removes the listener.
		addEventListener: (t, fn) => { (windowListeners[t] = windowListeners[t] || []).push(fn); },
		removeEventListener: (t, fn) => {
			const arr = windowListeners[t];
			if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); }
		},
	};
	const sandbox = {
		window: sandboxWindow,
		document, chrome,
		MutationObserver: class { observe() { } disconnect() { } },
		console,
		Date,
		setTimeout: realTimers ? setTimeout : () => 0,
		clearTimeout: realTimers ? clearTimeout : () => { },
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
		/** Deliver a MAIN-world MSE hook message to the captured
		    window 'message' listener. */
		postMse(payload) {
			for (const fn of (windowListeners['message'] || [])) {
				fn({ source: sandboxWindow, data: { __pv: '__pageVideoGrabber', ...payload } });
			}
		},
		/** How many window 'message' listeners are still attached
		    (the blocklist shutdown must remove the MSE one). */
		mseListenerCount: () => (windowListeners['message'] || []).length,
	};
}

// A streaming-body fetch so the in-page fetch path has bytes to ship.
// Fresh per test: the read cursor is one-shot.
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

// 12) audioOnly download: the browser-driven direct path is skipped (it
//     would save the video as-is) and downloadStart carries the flag
{
	const env = makeContentEnv({ pageFetch: makeStreamingFetch() });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.wav', audioOnly: true });
	assert(resp && resp.ok === true, 'audio-only download succeeds');
	assert(resp.source === 'fetch', 'went through the in-page fetch path');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadDirect'), false,
		'no browser-driven direct download for audio-only saves');
	const start = env.sent.find((m) => m.type === 'downloadStart');
	assert.strictEqual(start.audioOnly, true, 'downloadStart carries audioOnly');
	console.log('12) content audioOnly  ->  direct path skipped, flag on downloadStart  OK');
}

// 13) download WITHOUT audioOnly: the direct path is tried first (old order)
{
	const env = makeContentEnv({ pageFetch: makeStreamingFetch() });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.mp4' });
	assert(resp && resp.ok === true, 'regular download still works');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadDirect'), true,
		'direct path still tried first without the setting');
	const start = env.sent.find((m) => m.type === 'downloadStart');
	assert.strictEqual(start.audioOnly, false, 'downloadStart audioOnly defaults to false');
	console.log('13) content, no audioOnly  ->  direct path first (regression)  OK');
}

// 14) a CANCELED direct download stops the strategy chain: the error is
//     preserved and no fallback path is started (a cancel is not a
//     failure the fallbacks should paper over)
{
	const env = makeContentEnv({
		pageFetch: makeStreamingFetch(),
		directResponse: { ok: false, error: 'Download was canceled.' },
	});
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.mp4' });
	assert(resp && resp.ok === false, 'reported as a failure');
	assert(/cancel/i.test((resp && resp.error) || ''), 'the canceled error is preserved');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadStart'), false,
		'no chunk-stream fallback after a cancel');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadViaBackground'), false,
		'no background fallback after a cancel');
	console.log('14) content canceled direct  ->  chain stops, no fallback  OK');
}

// 15) a CANCELED audio-only in-page fetch also stops the chain (no
//     background fallback), same rule
{
	const env = makeContentEnv({
		pageFetch: makeStreamingFetch(),
		streamResult: { type: 'result', ok: false, error: 'Download was canceled.' },
	});
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'a.wav', audioOnly: true });
	assert(resp && resp.ok === false, 'reported as a failure');
	assert(/cancel/i.test((resp && resp.error) || ''), 'the canceled error is preserved');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadViaBackground'), false,
		'no background fallback after a cancel');
	console.log('15) content canceled audio fetch  ->  chain stops, no fallback  OK');
}

// 15b) hideHidden: the stub player has a 0×0 box, so the filter excludes
//      it from the list (reporting how many it hid) when on — and keeps it
//      when off or unset (the default)
{
	const hidden = makeContentEnv({ settings: { hideHidden: true } });
	await flush(); // the storage bootstrap settles (async) before the read
	const listHidden = await hidden.send({ type: 'listVideos' });
	assert.strictEqual(listHidden.videos.length, 0, 'zero-size player excluded');
	assert.strictEqual(listHidden.hiddenCount, 1, 'hiddenCount reported');

	const shown = makeContentEnv({ settings: { hideHidden: false } });
	await flush();
	const listShown = await shown.send({ type: 'listVideos' });
	assert.strictEqual(listShown.videos.length, 1, 'off: the player is still listed');
	assert.strictEqual(listShown.hiddenCount, 0);

	const unset = makeContentEnv({}); // no settings at all -> the default (off)
	await flush();
	const listUnset = await unset.send({ type: 'listVideos' });
	assert.strictEqual(listUnset.videos.length, 1, 'missing setting: default is off');
	console.log('15b) content hideHidden  ->  zero-size players filtered, hiddenCount reported  OK');
}

/* ================= options/options.js ================= */

const OPT = readFileSync(new URL('../options/options.js', import.meta.url), 'utf8');

function makeOptionsEnv({ settings = null } = {}) {
	const sets = [];
	const downloadCalls = [];
	const permissionRequests = [];
	let exportedBlob = null;
	const input = () => ({ value: '', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const check = () => ({ checked: false, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const select = () => ({ value: '', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const button = () => ({ listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const els = {
		'#folder': input(),
		'#siteFolders': check(),
		'#pattern': input(),
		'#conflict': select(),
		'#saveAs': check(),
		'#audioOnly': check(),
		'#audioFormat': select(),
		'#mp3Bitrate': select(),
		'#maxConcurrent': select(),
		'#uiMode': select(),
		'#hideHidden': check(),
		'#hideDuplicates': check(),
		'#liveMode': check(),
		'#fullCapture': check(),
		'#notifyOnComplete': check(),
		'#blockedSites': input(),
		'#exportSettings': button(),
		'#importSettings': button(),
		'#resetSettings': button(),
		'#importFile': {
			files: [], value: '', click: () => { },
			listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; },
		},
		'#status': { textContent: '', classList: { toggle: () => { } } },
	};
	const chrome = {
		storage: {
			local: {
				get: async () => ({ settings: settings || { downloadFolder: '', audioOnly: false } }),
				set: async (o) => { sets.push(o); },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: { download: async (opts) => { downloadCalls.push(opts); return 7; } },
		// The options page asks for the optional notifications permission
		// when the toggle is turned on; record the requests.
		permissions: {
			request: async (d) => { permissionRequests.push(d); return true; },
		},
	};
	const sandbox = {
		document: { querySelector: (sel) => els[sel] },
		chrome,
		console,
		setTimeout, clearTimeout,
		Blob,
		URL: {
			createObjectURL: (b) => { exportedBlob = b; return 'blob:fake'; },
			revokeObjectURL: () => { },
		},
		confirm: () => true, // the reset button asks; the stub says yes
	};
	vm.createContext(sandbox);
	vm.runInContext(OPT, sandbox);
	return { els, sets, downloadCalls, permissionRequests, get exportedBlob() { return exportedBlob; } };
}

// 16) options: existing settings load into the inputs
{
	const env = makeOptionsEnv({ settings: { downloadFolder: FOLDER, audioOnly: true } });
	await flush();
	assert.strictEqual(env.els['#folder'].value, FOLDER);
	assert.strictEqual(env.els['#audioOnly'].checked, true);
	console.log('16) options load  ->  persisted values shown  OK');
}

// 17) options: the folder input is sanitized on save (separators, '.',
//     '..', empty segments) and the checkbox is persisted
{
	const env = makeOptionsEnv();
	await flush();
	env.els['#folder'].value = `Videos\\\\My Channel/./..///x/`;
	env.els['#audioOnly'].checked = true;
	env.els['#folder'].listeners.input();
	await new Promise((r) => setTimeout(r, 450)); // the debounce
	assert.strictEqual(env.sets.length, 1, 'debounced into one save');
	assert.strictEqual(env.sets[0].settings.downloadFolder, 'Videos/My Channel/x',
		'sanitized to safe relative segments');
	assert.strictEqual(env.sets[0].settings.audioOnly, true);
	assert.strictEqual(env.els['#folder'].value, 'Videos/My Channel/x',
		'sanitized value reflected in the input');
	console.log('17) options save  ->  folder sanitized, audioOnly persisted  OK');
}

// 18) options: the new settings (naming, conflict, audio format, batch)
//     load into the inputs
{
	const env = makeOptionsEnv({ settings: {
		downloadFolder: FOLDER, audioOnly: true,
		filenamePattern: '{title} [{host}]', siteFolders: true,
		conflictAction: 'overwrite', saveAs: true,
		audioFormat: 'mp3', mp3Bitrate: 128, maxConcurrent: 3,
	} });
	await flush();
	assert.strictEqual(env.els['#pattern'].value, '{title} [{host}]');
	assert.strictEqual(env.els['#siteFolders'].checked, true);
	assert.strictEqual(env.els['#conflict'].value, 'overwrite');
	assert.strictEqual(env.els['#saveAs'].checked, true);
	assert.strictEqual(env.els['#audioFormat'].value, 'mp3');
	assert.strictEqual(env.els['#mp3Bitrate'].value, '128');
	assert.strictEqual(env.els['#maxConcurrent'].value, '3');
	console.log('18) options load  ->  new settings shown  OK');
}

// 19) options: the new settings are validated on save (the pattern is
//     trimmed, the concurrency is clamped to 1..4) and persisted
{
	const env = makeOptionsEnv();
	await flush();
	env.els['#pattern'].value = '  {title}  ';
	env.els['#siteFolders'].checked = true;
	env.els['#conflict'].value = 'prompt';
	env.els['#saveAs'].checked = true;
	env.els['#audioFormat'].value = 'mp3';
	env.els['#mp3Bitrate'].value = '256';
	env.els['#maxConcurrent'].value = '99'; // clamped to 4
	env.els['#pattern'].listeners.input();
	await new Promise((r) => setTimeout(r, 450)); // the debounce
	assert.strictEqual(env.sets.length, 1, 'debounced into one save');
	const s = env.sets[0].settings;
	assert.strictEqual(s.filenamePattern, '{title}', 'pattern trimmed');
	assert.strictEqual(s.siteFolders, true);
	assert.strictEqual(s.conflictAction, 'prompt');
	assert.strictEqual(s.saveAs, true);
	assert.strictEqual(s.audioFormat, 'mp3');
	assert.strictEqual(s.mp3Bitrate, 256);
	assert.strictEqual(s.maxConcurrent, 4, 'maxConcurrent clamped to 4');
	console.log('19) options save  ->  new settings validated + persisted  OK');
}

// 20) options: the list-filter settings load into the checkboxes and are
//     persisted on change
{
	const env = makeOptionsEnv({ settings: { hideHidden: true, hideDuplicates: true } });
	await flush();
	assert.strictEqual(env.els['#hideHidden'].checked, true, 'hideHidden loaded');
	assert.strictEqual(env.els['#hideDuplicates'].checked, true, 'hideDuplicates loaded');

	env.els['#hideHidden'].checked = false;
	env.els['#hideHidden'].listeners.change();
	await new Promise((r) => setTimeout(r, 450)); // the debounce
	assert.strictEqual(env.sets.length, 1, 'debounced into one save');
	assert.strictEqual(env.sets[0].settings.hideHidden, false, 'unchecked value persisted');
	assert.strictEqual(env.sets[0].settings.hideDuplicates, true, 'the other filter kept');
	console.log('20) options list filters  ->  loaded + persisted  OK');
}

// 21) options: reset writes the canonical defaults (the confirm stub says
//     yes) and the inputs reflect them
{
	const env = makeOptionsEnv({
		settings: { downloadFolder: 'A/B', audioOnly: true, mp3Bitrate: 128, hideHidden: true },
	});
	await flush();
	env.els['#resetSettings'].listeners.click();
	await flush();
	assert.strictEqual(env.sets.length, 1, 'one save');
	const s = env.sets[0].settings;
	assert.strictEqual(s.downloadFolder, '');
	assert.strictEqual(s.audioOnly, false);
	assert.strictEqual(s.mp3Bitrate, 192, 'default bitrate restored');
	assert.strictEqual(s.hideHidden, false, 'filter off again');
	assert.strictEqual(s.conflictAction, 'uniquify');
	assert.strictEqual(env.els['#audioOnly'].checked, false, 'inputs reflect the reset');
	console.log('21) options reset  ->  canonical defaults written  OK');
}

// 22) options: import normalizes + persists the file's settings (unknown
//     fields dropped, invalid values clamped); a malformed file is
//     reported and saves nothing
{
	const env = makeOptionsEnv();
	await flush();
	const good = {
		downloadFolder: '  A/..//B/  ', audioOnly: true,
		mp3Bitrate: 999, // not a known bitrate -> default
		maxConcurrent: 99, // clamped to 4
		filenamePattern: '  {title}  ', unknownField: 'ignored',
	};
	env.els['#importFile'].files = [{ name: 's.json', text: async () => JSON.stringify(good) }];
	env.els['#importFile'].listeners.change();
	await flush();
	assert.strictEqual(env.sets.length, 1, 'import saved once');
	const s = env.sets[0].settings;
	assert.strictEqual(s.downloadFolder, 'A/B', 'folder sanitized on import');
	assert.strictEqual(s.audioOnly, true);
	assert.strictEqual(s.mp3Bitrate, 192, 'invalid bitrate -> default');
	assert.strictEqual(s.maxConcurrent, 4, 'concurrency clamped');
	assert.strictEqual(s.filenamePattern, '{title}', 'pattern trimmed');
	assert.strictEqual('unknownField' in s, false, 'unknown fields dropped');
	assert.strictEqual(env.els['#audioOnly'].checked, true, 'inputs reflect the import');

	env.els['#importFile'].files = [{ name: 'bad.json', text: async () => 'not json' }];
	env.els['#importFile'].listeners.change();
	await flush();
	assert.strictEqual(env.sets.length, 1, 'the bad file saved nothing');
	assert(/Could not import/.test(env.els['#status'].textContent), 'the error is surfaced');
	console.log('22) options import  ->  normalized + persisted, bad file rejected  OK');
}

// 23) options: export downloads the current settings as a JSON file
//     (defaults filled in for unset keys)
{
	const env = makeOptionsEnv({ settings: { downloadFolder: 'A/B', audioOnly: true, hideDuplicates: true } });
	await flush();
	env.els['#exportSettings'].listeners.click();
	await flush();
	assert.strictEqual(env.downloadCalls.length, 1, 'one download');
	assert.strictEqual(env.downloadCalls[0].filename, 'page-video-downloader-settings.json');
	assert.strictEqual(env.downloadCalls[0].saveAs, true, 'the export lets the user pick a place');
	assert(env.exportedBlob, 'a blob was handed to the download');
	const out = JSON.parse(await env.exportedBlob.text());
	assert.strictEqual(out.downloadFolder, 'A/B');
	assert.strictEqual(out.audioOnly, true);
	assert.strictEqual(out.hideDuplicates, true);
	assert.strictEqual(out.mp3Bitrate, 192, 'defaults filled in for unset keys');
	console.log('23) options export  ->  JSON blob of the current settings  OK');
}

/* ================= new features: ID3, notifications, blocklist, full capture ================= */

/** Structural check of an ID3v2.3 tag (header + text frames). */
function readId3(bytes) {
	if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null; // 'ID3'
	const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14)
		| ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const frames = {};
	let off = 10;
	while (off + 10 <= 10 + size) {
		const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
		const fsz = dv.getUint32(off + 4, false); // frame size incl. the encoding byte
		frames[id] = new TextDecoder('utf-8').decode(bytes.subarray(off + 11, off + 10 + fsz))
			.replace(/\0+$/, '');
		off += 10 + fsz;
	}
	return { major: bytes[3], revision: bytes[4], size, frames };
}

/** The chunk-stream plumbing shared by the MP3 / notification tests:
    ships the REAL test video (test-withaudio.mp4) in two chunks. */
function startChunkJob(env, { jobId, filename = 'clip.mp4', videoId, audioOnly = true, title = null, host = null }) {
	env.callMessage({
		type: 'downloadStart', jobId, total: WITHAUDIO.length,
		mime: 'video/mp4', filename, videoId, audioOnly, title, host,
	}, () => { });
	const port = env.openStreamPort(jobId);
	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(0, WITHAUDIO.length / 2) });
	port._onMessage({ type: 'chunk', data: WITHAUDIO.subarray(WITHAUDIO.length / 2) });
	port._onMessage({ type: 'done' });
	return port;
}

// 24) MP3 with a title/host on the stream: an ID3v2.3 tag (TIT2 + TPE1)
//     is written in front of the encoded frames — test 7 above proves the
//     tag is absent when the stream carries no title/host
{
	function FakeMp3Encoder() {
		this.encodeBuffer = () => new Int8Array(32); // one MP3 frame
		this.flush = () => new Int8Array(8);         // the tail
	}
	const title = 'My Streamed Video';   // 17 UTF-8 bytes
	const artist = 'stream.example.com'; // 18 bytes
	const env = makeBgEnv({
		realAudio,
		extraSettings: { audioFormat: 'mp3' },
		lamejs: { Mp3Encoder: FakeMp3Encoder },
	});
	startChunkJob(env, { jobId: 'jtag', videoId: 'vtag', title, host: artist });
	await flush();
	env.fireState(5, 'complete');
	await flush();

	assert(env.savedBlob, 'a blob was saved');
	assert.strictEqual(env.savedBlob.type, 'audio/mpeg', 'still an MP3');
	// one fake 32-byte "frame" per 1152-sample block + the 8-byte flush
	// tail, then the ID3 header + the two text frames
	const mp3Bytes = Math.ceil(AUDIO_FRAMES / 1152) * 32 + 8;
	assert.strictEqual(env.savedBlob.size, mp3Bytes + 10 + (11 + 17) + (11 + 18),
		'encoded bytes + 10-byte header + the two frames');
	const bytes = new Uint8Array(await env.savedBlob.arrayBuffer());
	const id3 = readId3(bytes);
	assert(id3, 'the blob starts with an ID3 header');
	// ID3v2.3: major version 3, revision 0 (the "2" is implicit in the ID3 tag)
	assert.strictEqual(id3.major, 3, 'ID3v2.3 (a version players all read)');
	assert.strictEqual(id3.revision, 0, 'revision 0');
	assert.strictEqual(id3.size, 2 * 11 + 17 + 18, 'the tag size covers both frames');
	assert.strictEqual(id3.frames.TIT2, title, 'TIT2 = the video title');
	assert.strictEqual(id3.frames.TPE1, artist, 'TPE1 = the page host');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp3', 'the name is still .mp3');
	console.log('24) MP3 + title/host  ->  ID3v2 TIT2/TPE1 written before the frames  OK');
}

// 25) notifyOnComplete on + a finished save: one "Download complete"
//     notification naming the file
{
	const env = makeBgEnv({ extraSettings: { notifyOnComplete: true } });
	startChunkJob(env, { jobId: 'jno', videoId: 'vno', audioOnly: false });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 1, 'one notification');
	assert.strictEqual(env.notificationCalls[0].options.title, 'Download complete');
	assert(env.notificationCalls[0].options.message.includes('clip.mp4'),
		'the file name is in the message');
}

// 26) ... and a failed save: a "Download failed" notification with the reason
{
	const env = makeBgEnv({ extraSettings: { notifyOnComplete: true } });
	startChunkJob(env, { jobId: 'jnf', videoId: 'vnf', audioOnly: false });
	await flush();
	env.fireState(5, 'interrupted');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 1, 'one notification');
	assert.strictEqual(env.notificationCalls[0].options.title, 'Download failed');
	assert(env.notificationCalls[0].options.message.includes('clip.mp4'),
		'the file name is in the message');
	assert(/interrupted/i.test(env.notificationCalls[0].options.message),
		'the failure reason is in the message');
	console.log('25) notifications  ->  complete and failed saves are announced  OK');
}

// 27) a deliberate cancel stays quiet, even with the feature on
{
	const env = makeBgEnv({ extraSettings: { notifyOnComplete: true } });
	startChunkJob(env, { jobId: 'jnc', videoId: 'vnc', audioOnly: false });
	await flush();
	env.fireState(5, 'canceled');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 0, 'cancel: no notification');
}

// 28) ... and the feature is OFF by default: a finished save stays silent
{
	const env = makeBgEnv(); // no notifyOnComplete
	startChunkJob(env, { jobId: 'jnd', videoId: 'vnd', audioOnly: false });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 0, 'off by default: silent');
}

// 29) ... and without the optional permission: still silent (the worker
//     checks the permission at save time, so nobody is ever prompted)
{
	const env = makeBgEnv({ extraSettings: { notifyOnComplete: true }, notifGranted: false });
	startChunkJob(env, { jobId: 'jng', videoId: 'vng', audioOnly: false });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 0, 'no permission: silent');
	console.log('27-29) notifications  ->  quiet on cancel, off, and without permission  OK');
}

// 29a) a background fetch the server REFUSES (HTTP 403 — the
//      "Direct download failed (SERVER_FORBIDDEN) ... Fetch failed:
//      HTTP 403" case): a "Download failed" notification with a
//      human-readable reason, even with the completion toggle OFF
//      (failures are always noticed), and the content script's backstop
//      for the same video must not produce a second one
{
	const pageFetch = async () => ({ ok: false, status: 403 });
	const env = makeBgEnv({ pageFetch }); // notifyOnComplete unset (off)
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: MP4, filename: 'clip.mp4', videoId: 'v403' },
		(r) => { response = r; });
	await flush();
	assert(response && response.ok === false, 'the 403 is an error response');
	assert.match(response.error, /HTTP 403/);
	assert.strictEqual(env.notificationCalls.length, 1, 'failure is notified even with the toggle off');
	assert.strictEqual(env.notificationCalls[0].options.title, 'Download failed');
	assert(env.notificationCalls[0].options.message.includes('clip.mp4'), 'the file name is in the message');
	assert(/HTTP 403/.test(env.notificationCalls[0].options.message), 'the status is explained');
	// the content script's backstop for the SAME video must dedup
	env.callMessage({ type: 'downloadFailedNotify', videoId: 'v403', filename: 'clip.mp4',
		error: 'Direct download failed (SERVER_FORBIDDEN) and the fallbacks failed too: Fetch failed: HTTP 403' }, () => { });
	await flush();
	assert.strictEqual(env.notificationCalls.length, 1, 'the backstop dedups against the first notice');
	console.log('29a) refused background fetch  ->  one friendly "Download failed" notice  OK');
}

// 29b) ... and the bare downloads-API code (SERVER_FORBIDDEN) is
//      translated to the same human-readable 403 reason
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadFailedNotify', videoId: 'vcode', filename: 'clip.mp4',
		error: 'SERVER_FORBIDDEN' }, () => { });
	await flush();
	assert.strictEqual(env.notificationCalls.length, 1, 'one notification');
	assert.strictEqual(env.notificationCalls[0].options.title, 'Download failed');
	assert(/HTTP 403/.test(env.notificationCalls[0].options.message), 'the bare code is translated to the 403 reason');
	assert(/refus|block/i.test(env.notificationCalls[0].options.message), 'a likely reason is suggested');
	console.log('29b) SERVER_FORBIDDEN code  ->  translated in the notice  OK');
}

// 30) the site blocklist keeps the icon off: an allowed host still lights
//     it up (with the badge count), a subdomain of a listed host does not
{
	const ok = makeBgEnv({ senderUrl: 'https://example.com/', tabUrl: 'https://example.com/' });
	await flush(); // the cached blocklist settles (async storage read)
	ok.callMessage({ type: 'videosChanged', count: 3 }, () => { });
	await flush();
	const icon = ok.iconCalls.find((d) => d.path);
	assert(icon && icon.path['16'] === 'icons/icon-on-16.png', 'allowed host: icon on');
	const badge = ok.iconCalls.find((d) => d.text !== undefined);
	assert(badge && badge.text === '3', 'allowed host: the badge count');

	const bad = makeBgEnv({
		senderUrl: 'https://app.bank.example.com/pay',
		tabUrl: 'https://app.bank.example.com/',
		extraSettings: { blockedSites: ['bank.example.com'] },
	});
	await flush();
	bad.callMessage({ type: 'videosChanged', count: 5 }, () => { });
	await flush();
	assert.strictEqual(bad.iconCalls.length, 0, 'blocked subdomain: no icon change at all');
	console.log('30) blocklist (background)  ->  icon on for allowed hosts, off for blocked ones  OK');
}

// 31) full capture ON with an already-complete buffer: the drive runs
//     (starts the player), finds the buffer covers the timeline, restores
//     the element's state, and ships the capture — no waiting involved
{
	const BLOB = 'blob:http://example.com/stream1';
	const env = makeContentEnv({
		blobSrc: BLOB,
		host: 'stream.example.com',
		duration: 100,
		buffered: [0, 100], // the whole timeline is already buffered
	});
	// The MSE hook captured a few segments while the page was playing:
	env.postMse({ type: 'mse-type', blobUrl: BLOB, mimeType: 'video/mp4' });
	env.postMse({ type: 'mse-chunk', blobUrl: BLOB, data: new Uint8Array(8) });
	env.postMse({ type: 'mse-chunk', blobUrl: BLOB, data: new Uint8Array(4) });
	await flush();
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'full.mp4', fullCapture: true });
	assert(resp && resp.ok === true, 'the download succeeds');
	assert.strictEqual(resp.source, 'media-source', 'the MSE capture is used');
	const start = env.sent.find((m) => m.type === 'downloadStart');
	assert(start, 'the capture is shipped to the background');
	assert.strictEqual(start.total, 12, 'the captured bytes');
	assert.strictEqual(start.host, 'stream.example.com', 'the host rides along (ID3 artist)');
	assert.strictEqual(start.title, 'Video 1', 'the title rides along (ID3 title)');
	const v = env.videoEl;
	assert.strictEqual(v.playCalls, 1, 'the drive started the player');
	assert.strictEqual(v.muted, false, 'mute restored after the drive');
	assert.strictEqual(v.playbackRate, 1, 'the rate was restored');
	assert.strictEqual(v.paused, true, 'the pause state was restored');
	console.log('31) content full capture (complete buffer)  ->  drive runs, state restored, capture shipped  OK');
}

// 32) full capture OFF (the default): the partial capture is shipped as-is
//     and the player is never touched
{
	const BLOB = 'blob:http://example.com/stream2';
	const env = makeContentEnv({
		blobSrc: BLOB,
		duration: 100,
		buffered: [0, 40], // a partial buffer: nothing is fetched on demand
	});
	env.postMse({ type: 'mse-type', blobUrl: BLOB, mimeType: 'video/mp4' });
	env.postMse({ type: 'mse-chunk', blobUrl: BLOB, data: new Uint8Array(8) });
	await flush();
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'part.mp4' });
	assert(resp && resp.ok === true, 'the partial capture is shipped');
	assert.strictEqual(resp.source, 'media-source');
	assert.strictEqual(env.videoEl.playCalls, 0, 'off: the player is never driven');
	assert.strictEqual(env.videoEl.muted, false, 'and never muted');
	assert.strictEqual(env.videoEl.currentTime, 0, 'and never seeked');
	console.log('32) content full capture OFF  ->  player untouched, partial capture shipped  OK');
}

// 33) a cancel during the drive (real timers, so the drive's waits elapse)
//     aborts the download: nothing is shipped, the element is restored
{
	const BLOB = 'blob:http://example.com/stream3';
	const env = makeContentEnv({
		blobSrc: BLOB,
		duration: 100,
		buffered: [0, 40], // partial: the drive has to keep seeking
		realTimers: true,  // the drive's 600 ms waits actually elapse
	});
	env.postMse({ type: 'mse-type', blobUrl: BLOB, mimeType: 'video/mp4' });
	env.postMse({ type: 'mse-chunk', blobUrl: BLOB, data: new Uint8Array(8) });
	await flush();
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;

	const pending = env.send({ type: 'downloadVideo', id: vid, filename: 'c.mp4', fullCapture: true });
	// The drive is inside one of its waits now — the user cancels from
	// the popup (the popup messages the content script for exactly this).
	await new Promise((r) => setTimeout(r, 700));
	env.send({ type: 'cancelDownload', videoId: vid });
	const resp = await pending;
	assert(resp && resp.ok === false, 'reported as a failure');
	assert(/cancel/i.test((resp && resp.error) || ''), 'the canceled error is preserved');
	assert.strictEqual(env.sent.some((m) => m.type === 'downloadStart'), false, 'nothing was shipped');
	assert.strictEqual(env.videoEl.playCalls, 1, 'the drive had started the player');
	assert.strictEqual(env.videoEl.muted, false, 'mute restored even on a canceled drive');
	assert.strictEqual(env.videoEl.playbackRate, 1, 'the rate was restored');
	assert.strictEqual(env.videoEl.paused, true, 'the pause state was restored');
	console.log('33) cancel during the drive  ->  download aborted, player restored  OK');
}

// 34) the content script's side of the blocklist: on a blocked host it
//     shuts itself down (capture listener removed, empty list, downloads
//     refused); on an unlisted host it stays fully on
{
	const bad = makeContentEnv({
		settings: { blockedSites: ['example.com'] },
		host: 'app.example.com', // a subdomain of the listed host
		blobSrc: 'blob:http://app.example.com/x',
	});
	await flush(); // loadSiteBlock() settles (async storage read)
	assert.strictEqual(bad.mseListenerCount(), 0, 'the MSE capture listener is removed');
	const list = await bad.send({ type: 'listVideos' });
	assert(list && list.ok === true, 'the list answers (not an error)');
	assert.strictEqual(list.videos.length, 0, 'no videos on a blocked site');
	const resp = await bad.send({ type: 'downloadVideo', id: 'v1', filename: 'x.mp4' });
	assert(resp && resp.ok === false, 'downloads are refused');
	assert(/disabled on this site/i.test((resp && resp.error) || ''), 'a clear reason');

	const ok = makeContentEnv({
		settings: { blockedSites: ['example.com'] },
		host: 'other-site.org', // not on the list
	});
	await flush();
	const listOk = await ok.send({ type: 'listVideos' });
	assert.strictEqual(listOk.videos.length, 1, 'the player is still listed elsewhere');
	assert.strictEqual(ok.mseListenerCount(), 1, 'capture stays armed');
	console.log('34) blocklist (content)  ->  shuts down on the blocked host, stays on elsewhere  OK');
}

// 35) options: the new settings load into the controls and are saved
//     through the same validation (the blocklist is parsed to plain
//     hostnames, duplicates dropped, junk rejected)
{
	const env = makeOptionsEnv({ settings: {
		fullCapture: true, notifyOnComplete: true,
		blockedSites: ['bank.example.com', 'intranet.corp.net'],
	} });
	await flush();
	assert.strictEqual(env.els['#fullCapture'].checked, true, 'fullCapture loaded');
	assert.strictEqual(env.els['#notifyOnComplete'].checked, true, 'notifications loaded');
	assert.strictEqual(env.els['#blockedSites'].value, 'bank.example.com\nintranet.corp.net',
		'the blocklist is shown, one host per line');

	// A pasted URL (scheme + path), a duplicate, a port, and junk:
	env.els['#fullCapture'].checked = false;
	env.els['#blockedSites'].value =
		'HTTPS://Bank.Example.com/pay?x=1\nbank.example.com\napp.intranet:8443\nnot a host\n\n';
	env.els['#fullCapture'].listeners.change();
	await new Promise((r) => setTimeout(r, 450)); // the debounce
	assert.strictEqual(env.sets.length, 1, 'debounced into one save');
	const s = env.sets[0].settings;
	assert.strictEqual(s.fullCapture, false, 'the unchecked toggle is persisted');
	// Spread: the array is born in the vm sandbox, so compare a fresh copy.
	assert.deepStrictEqual([...s.blockedSites], ['bank.example.com', 'app.intranet'],
		'scheme/path/port stripped, duplicates dropped, junk rejected');
	assert.strictEqual(env.els['#blockedSites'].value, 'bank.example.com\napp.intranet',
		'the parsed list is reflected in the textarea');
	console.log('35) options new settings  ->  loaded, saved, blocklist parsed  OK');
}

// 36) options: turning the notifications toggle on asks for the optional
//     permission (and only then)
{
	const env = makeOptionsEnv();
	await flush();
	env.els['#notifyOnComplete'].checked = true;
	env.els['#notifyOnComplete'].listeners.change();
	await new Promise((r) => setTimeout(r, 450)); // the debounce
	assert.strictEqual(env.sets.length, 1, 'the toggle is saved');
	assert.strictEqual(env.sets[0].settings.notifyOnComplete, true);
	assert.strictEqual(env.permissionRequests.length, 1, 'the optional permission is requested');
	// Spread: the argument is born in the vm sandbox (different Array prototype).
	assert.deepStrictEqual(Object.keys(env.permissionRequests[0]), ['permissions']);
	assert.deepStrictEqual([...env.permissionRequests[0].permissions], ['notifications']);

	env.els['#notifyOnComplete'].checked = false;
	env.els['#notifyOnComplete'].listeners.change();
	await new Promise((r) => setTimeout(r, 450));
	assert.strictEqual(env.sets.length, 2, 'disabling it also saves');
	assert.strictEqual(env.sets[1].settings.notifyOnComplete, false);
	assert.strictEqual(env.permissionRequests.length, 1, 'no request when turning it off');
	console.log('36) options notifications  ->  the optional permission is requested on enable  OK');
}

// 37) options: reset restores the new settings to their safe defaults
//     (everything off / empty)
{
	const env = makeOptionsEnv({ settings: {
		fullCapture: true, notifyOnComplete: true, blockedSites: ['a.example.com'],
	} });
	await flush();
	env.els['#resetSettings'].listeners.click(); // the confirm stub says yes
	await flush();
	assert.strictEqual(env.sets.length, 1, 'one save');
	const s = env.sets[0].settings;
	assert.strictEqual(s.fullCapture, false, 'full capture off again');
	assert.strictEqual(s.notifyOnComplete, false, 'notifications off again');
	assert.strictEqual(s.blockedSites.length, 0, 'the blocklist is empty again');
	console.log('37) options reset  ->  the new settings return to their safe defaults  OK');
}

// 38) A direct download whose fetched name is just our name with Chrome's
//     uniquify suffix ("v (1).mp4") is a "keep both" collision rename, NOT
//     a server Content-Disposition override — it must not be renamed back
{
	const env = makeBgEnv({ folder: FOLDER, fetchFilename: 'v (1).mp4' });
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4', videoId: 'v38' },
		(r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/v.mp4`, 'subfolder prefixed');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'still completes');
	assert.strictEqual(env.updateCalls.length, 0, 'no rename back over the collision name');
	console.log('38) uniquify collision  ->  Chrome\'s "v (1).mp4" is kept, no rename  OK');
}

// 39) a stored download folder containing ".." cannot escape the download
//     directory (the background re-validates what the options page saved)
{
	const env = makeBgEnv({ folder: '../../evil' });
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4' }, () => { });
	await flush();
	assert.strictEqual(env.downloadCalls[0].filename, 'evil/v.mp4',
		"'..' segments dropped, real segments kept");
	console.log('39) folder with ".."  ->  traversal segments dropped  OK');
}

// 40) a chunk job whose stream port never connects is dropped after the
//     grace period (a leaked job would pin the keep-alive alarm forever);
//     a late port is refused
{
	const env = makeBgEnv({ jobConnectTimeoutMs: 40 });
	env.callMessage({ type: 'downloadStart', jobId: 'j40', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v40' }, () => { });
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing saved yet');
	// Let the grace period elapse — the content script never connected.
	await new Promise((r) => setTimeout(r, 80));
	const port = env.openStreamPort('j40');
	assert.strictEqual(port.disconnected, true, 'the late port is refused (job dropped)');
	console.log('40) job TTL  ->  a job with no stream port is dropped  OK');
}

// 41) subtitle cues on a second boundary: the VTT timestamp must not round
//     into 4 digits (59.99996 s -> 1:00.000, NOT the invalid 0:59.1000)
{
	const env = makeContentEnv();
	await flush(); // list built (v1 exists)
	env.videoEl.textTracks = [{
		label: 'English',
		language: 'en',
		mode: 'disabled',
		readyState: 1, // cues loaded
		cues: [{ startTime: 0, endTime: 59.99996, text: 'hi' }],
		addEventListener: () => { },
		removeEventListener: () => { },
	}];
	const resp = await env.send({ type: 'getSubtitles', id: 'v1' });
	assert(resp && resp.ok === true, 'subtitles answered');
	assert.strictEqual(resp.subs.length, 1, 'one track');
	const vtt = resp.subs[0].text;
	assert(vtt.includes('00:00.000 --> 01:00.000'),
		`expected "00:00.000 --> 01:00.000" in: ${JSON.stringify(vtt)}`);
	assert(!/\.1000\b/.test(vtt), 'no 4-digit milliseconds anywhere');
	console.log('41) vttTime carry-over  ->  59.99996 s serializes as 01:00.000  OK');
}

console.log('\nall settings tests passed');
// Test 33's real-timers environment leaves a real THUMB_WAIT_MS timer
// running in its sandbox; exit explicitly so the suite does not linger
// until that timer fires.
process.exit(0);
