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

function makeBgEnv({ folder = '', fakeAudio = null, pageFetch = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const progressListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const updateCalls = [];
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
				get: async () => ({ settings: { downloadFolder: folder, audioOnly: false } }),
				set: async () => { },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (opts) => { downloadCalls.push(opts); return 5; },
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
		// decodeAudioData is what audioOnlyToWavBlob() relies on.
		sandbox.AudioContext = function AudioContext() {
			this.decodeAudioData = async () => fakeAudio;
			this.close = () => Promise.resolve();
		};
	}
	if (pageFetch) sandbox.fetch = pageFetch;
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	// A content script in an iframe of tab 42 (sender.frameId is a
	// top-level sender property in Chrome).
	const sender = { tab: { id: 42 }, frameId: 3 };

	return {
		sent,
		downloadCalls,
		updateCalls,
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

// 6) ensureWavName: swap the extension, keep the stem, default to 'audio'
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
	console.log('6) ensureWavName  ->  extension swapped, stem kept  OK');
}

/* ================= content/content.js ================= */

const CS = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

function makeContentEnv({ pageFetch }) {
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
				if (msg.type === 'downloadDirect') return { ok: false, error: 'direct blocked' };
				return { ok: true };
			},
			connect: () => {
				const port = {
					onMessage: { addListener: (fn) => { port._result = fn; } },
					onDisconnect: { addListener: () => { } },
					postMessage: (m) => { if (m.type === 'done') port._result({ type: 'result', ok: true }); },
					disconnect: () => { },
				};
				return port;
			},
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

// 7) audioOnly download: the browser-driven direct path is skipped (it
//    would save the video as-is) and downloadStart carries the flag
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
	console.log('7) content audioOnly  ->  direct path skipped, flag on downloadStart  OK');
}

// 8) download WITHOUT audioOnly: the direct path is tried first (old order)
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
	console.log('8) content, no audioOnly  ->  direct path first (regression)  OK');
}

/* ================= options/options.js ================= */

const OPT = readFileSync(new URL('../options/options.js', import.meta.url), 'utf8');

function makeOptionsEnv({ settings = null } = {}) {
	const sets = [];
	const els = {
		'#folder': { value: '', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } },
		'#audioOnly': { checked: false, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } },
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
	};
	const sandbox = {
		document: { querySelector: (sel) => els[sel] },
		chrome,
		console,
		setTimeout, clearTimeout,
	};
	vm.createContext(sandbox);
	vm.runInContext(OPT, sandbox);
	return { els, sets };
}

// 9) options: existing settings load into the inputs
{
	const env = makeOptionsEnv({ settings: { downloadFolder: FOLDER, audioOnly: true } });
	await flush();
	assert.strictEqual(env.els['#folder'].value, FOLDER);
	assert.strictEqual(env.els['#audioOnly'].checked, true);
	console.log('9) options load  ->  persisted values shown  OK');
}

// 10) options: the folder input is sanitized on save (separators, '.',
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
	console.log('10) options save  ->  folder sanitized, audioOnly persisted  OK');
}

console.log('\nall settings tests passed');
