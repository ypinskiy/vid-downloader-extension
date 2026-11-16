/* Smoke test for the settings features:
   - background: the configured subfolder (chrome.storage.local) is
     prefixed to the chrome.downloads filename on every save path
     (direct download, chunk streams, background fetch);
   - background: "save as audio only" decodes the audio track (via the
     Web Audio API) and saves a 16-bit PCM .wav with a .wav name;
   - background: without the setting, the old behavior is unchanged
     (no folder, no conversion);
   - content: audioOnly downloads never take the browser-driven direct
     path (it would save the video as-is) and carry the audioOnly flag
     on downloadStart;
   - options: the folder input is sanitized (separators, '.', '..')
     before it is persisted.
   Run: node tools/test-settings.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const MP4 = 'https://cdn.example.com/videos/12345.mp4';
const FOLDER = 'Videos/Movies';

/* ================= background.js ================= */

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

/** A decoded-AudioBuffer stand-in: 2 ch x 8 frames @ 8 kHz. */
function makeFakeAudio() {
	return {
		numberOfChannels: 2,
		length: 8,
		sampleRate: 8000,
		getChannelData: () => new Float32Array([0, 0.5, -0.5, 1, -1, 0.25, -0.25, 0]),
	};
}

function makeBgEnv({ folder = '', fakeAudio = null, pageFetch = null, extraSettings = null, lamejs = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const progressListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const updateCalls = [];
	const cancelCalls = [];
	let savedBlob = null;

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
		permissions: { contains: async () => true, request: async () => true },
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
			fetch: async (id) => ({ id, filename: 'server-forced.mp4' }), // forces the rename path
			update: async (id, props) => { updateCalls.push(props); return { id }; },
		},
	};

	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		URL: {
			createObjectURL: (b) => { savedBlob = b; return 'blob:fake'; },
			revokeObjectURL: () => { },
		},
		Blob, atob, btoa,
	};
	if (fakeAudio) {
		// decodeAudioData is what decodeAudioTrack() relies on.
		sandbox.AudioContext = function AudioContext() {
			this.decodeAudioData = async () => fakeAudio;
			this.close = () => Promise.resolve();
		};
	}
	if (pageFetch) sandbox.fetch = pageFetch;
	if (lamejs) sandbox.lamejs = lamejs; // stands in for vendor/lame.min.js
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	// A content script in an iframe of tab 42 (sender.frameId is a
	// top-level sender property in Chrome).
	const sender = { tab: { id: 42 }, frameId: 3 };

	return {
		sent,
		downloadCalls,
		updateCalls,
		cancelCalls,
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
				onMessage: { addListener: (fn) => { port._onMessage = fn; } },
				onDisconnect: { addListener: () => { } },
				postMessage: (m) => port.postMessages.push(m),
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

// 3) chunk stream with audioOnly: the captured bytes are decoded and
//    saved as a valid 16-bit PCM .wav with a .wav name + folder
{
	const env = makeBgEnv({ folder: FOLDER, fakeAudio: makeFakeAudio() });
	let startOk = null;
	env.callMessage({ type: 'downloadStart', jobId: 'j1', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v2', audioOnly: true },
		(r) => { startOk = r && r.ok; });
	assert.strictEqual(startOk, true, 'downloadStart accepted');
	const port = env.openStreamPort('j1');
	assert(port._onMessage, 'background accepted the port');

	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await flush();

	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted on the port');
	assert(env.savedBlob, 'a blob was saved');
	assert.strictEqual(env.savedBlob.type, 'audio/wav');
	const w = await readWav(env.savedBlob);
	// 2 ch x 8 frames x 2 bytes = 32 bytes of payload
	assertWav(w, { size: 44 + 32, dataSize: 32, channels: 2, sampleRate: 8000 });
	assert.strictEqual(w.firstSample, 0, 'PCM samples present');
	assert.strictEqual(env.downloadCalls.length, 1);
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/clip.wav`,
		'audio-only save: .wav name + subfolder');
	console.log('3) chunk stream + audioOnly  ->  valid 16-bit PCM .wav saved  OK');
}

// 4) chunk stream WITHOUT audioOnly: the video bytes are saved as-is
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadStart', jobId: 'j2', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v3' }, () => { });
	const port = env.openStreamPort('j2');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete');
	await flush();

	assert.strictEqual(env.savedBlob.type, 'video/mp4', 'not converted without the setting');
	assert.strictEqual(env.savedBlob.size, 8, 'the raw video bytes');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp4');
	console.log('4) chunk stream, no audioOnly  ->  video saved as-is (regression)  OK');
}

// 5) background-fetch path with audioOnly: decoded + saved as .wav too
{
	// A body without a readable stream -> the res.blob() branch of
	// backgroundFetchDownload.
	const pageFetch = async () => ({
		ok: true,
		headers: { get: () => null },
		blob: async () => new Blob([new Uint8Array(16)], { type: 'video/mp4' }),
	});
	const env = makeBgEnv({ folder: FOLDER, fakeAudio: makeFakeAudio(), pageFetch });
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: MP4, filename: 'bg.mp4', videoId: 'v4', audioOnly: true },
		(r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'background fetch + audioOnly completes');
	assert.strictEqual(env.savedBlob.type, 'audio/wav');
	const w = await readWav(env.savedBlob);
	assertWav(w, { channels: 2, sampleRate: 8000 });
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/bg.wav`);
	console.log('5) background fetch + audioOnly  ->  .wav saved  OK');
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
		fakeAudio: makeFakeAudio(),
		extraSettings: { audioFormat: 'mp3', mp3Bitrate: 128, conflictAction: 'prompt' },
		lamejs: { Mp3Encoder: FakeMp3Encoder },
	});
	env.callMessage({ type: 'downloadStart', jobId: 'jmp3', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'vmp3', audioOnly: true }, () => { });
	const port = env.openStreamPort('jmp3');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await flush();

	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted on the port');
	assert(env.savedBlob, 'a blob was saved');
	assert.strictEqual(env.savedBlob.type, 'audio/mpeg');
	assert.strictEqual(env.savedBlob.size, 40, 'encoded bytes (32 + flush 8)');
	assert.strictEqual(env.downloadCalls[0].filename, `${FOLDER}/clip.mp3`, '.mp3 name + subfolder');
	assert.strictEqual(env.downloadCalls[0].conflictAction, 'prompt', 'conflict settings apply on this path too');
	assert.strictEqual(ctorCalls.length, 1, 'encoder constructed once');
	assert.deepStrictEqual(ctorCalls[0], { channels: 2, sampleRate: 8000, kbps: 128 },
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
	pageFetch,
	directResponse = { ok: false, error: 'direct blocked' },
	streamResult = { type: 'result', ok: true },
	settings = null,
}) {
	const sent = [];
	const onMessageListeners = [];

	const videoEl = {
		currentSrc: MP4,
		src: '',
		duration: NaN,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		getAttribute: () => null,
		closest: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	};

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

	const sandbox = {
		window: { addEventListener: () => { } },
		document, chrome,
		MutationObserver: class { observe() { } },
		console,
		Date,
		setTimeout: () => 0, clearTimeout: () => { },
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		fetch: pageFetch,
	};
	vm.createContext(sandbox);
	vm.runInContext(CS, sandbox);

	return {
		sent,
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
		'#hideHidden': check(),
		'#hideDuplicates': check(),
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
	return { els, sets, downloadCalls, get exportedBlob() { return exportedBlob; } };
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

console.log('\nall settings tests passed');
