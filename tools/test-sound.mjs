/* Completion-sound tests (background.js): a short two-tone "ding" (Web
   Audio, 880 Hz + 1174.66 Hz) plays locally when a video or audio save
   completes. It is its OWN setting (completionSound), OFF by default, and
   independent of the notification gate (it plays with notifications off).
   It is debounced per video, so an "also audio" double save (video then
   audio) dings ONCE; plain file saves (thumbnails / subtitles) never ding;
   two DIFFERENT videos ding twice.
   Run: node tools/test-sound.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

const VIDEO = 'https://cdn.example.com/clip.mp4';

/* ---------------- a recording Web Audio stand-in ---------------- */

function makeAudioStub() {
	const created = []; // every AudioContext constructed (sound + decoders)
	const oscs = [];    // every oscillator (the "ding" tones)
	class FakeOsc {
		constructor() { this.type = ''; this.frequency = { value: 0 }; this.started = null; this.stopped = null; }
		connect() { }
		start(t) { this.started = t; }
		stop(t) { this.stopped = t; }
	}
	class FakeGain {
		constructor() { this.gain = { setValueAtTime: () => { }, exponentialRampToValueAtTime: () => { } }; }
		connect() { }
	}
	const FAKE_BUFFER = {
		numberOfChannels: 1,
		length: 882,
		sampleRate: 44100,
		duration: 0.02,
		getChannelData: () => new Float32Array(882),
	};
	class FakeAudioContext {
		constructor() { this.currentTime = 0; this.destination = {}; this.closed = false; created.push(this); }
		createOscillator() { const o = new FakeOsc(); oscs.push(o); return o; }
		createGain() { return new FakeGain(); }
		decodeAudioData() { return Promise.resolve(FAKE_BUFFER); }
		close() { this.closed = true; return Promise.resolve(); }
	}
	return { created, oscs, Ctx: FakeAudioContext };
}

/* ---------------- the background sandbox ---------------- */

function makeBgEnv({ settings = {}, audio = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const notificationCalls = [];
	const liveItems = new Map();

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
				if (d && d.origins) return true;
				return !(d && d.permissions && d.permissions.includes('notifications'));
			},
			request: async () => true,
		},
		notifications: {
			create: async (id, options) => { notificationCalls.push({ id, options }); return id; },
			clear: (id) => { },
			onButtonClicked: { addListener: () => { } },
		},
		storage: {
			local: {
				get: async (key) => (key === 'settings' ? { settings: { ...settings } } : {}),
				set: async () => { },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (o) => { downloadCalls.push(o); return 5; },
			cancel: async () => { }, show: async () => { }, open: async () => { },
			pause: async () => { }, resume: async () => { },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: { addListener: () => { }, removeListener: () => { } },
			search: async (q) => {
				if (q && q.id != null) { const d = liveItems.get(q.id); return d ? [d] : []; }
				return [];
			},
			fetch: async (id) => ({ id, filename: (liveItems.get(id) || {}).filename || 'video.mp4', state: { current: 'in progress' } }),
			update: async (id, props) => ({ id }),
		},
	};

	let savedBlob = null;
	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		__RETRY_DELAY_MS: 0,
		__JOB_CONNECT_TIMEOUT_MS: 60000,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{
				createObjectURL: (b) => { savedBlob = b; return 'blob:fake'; },
				revokeObjectURL: () => { },
			},
		),
		Blob, atob, btoa,
	};
	if (audio) sandbox.AudioContext = audio.Ctx;
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	const sender = { tab: { id: 42, url: 'https://example.com/page' }, frameId: 3 };
	return {
		sent,
		downloadCalls,
		notificationCalls,
		get savedBlob() { return savedBlob; },
		setItem(id, props) { liveItems.set(id, { id, ...props }); },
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

const readBlobBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());

/* Start a direct download that completes. */
async function completeDirect(env, filename, videoId) {
	env.setItem(5, { filename });
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename, videoId }, () => { });
	await flush();
	env.fireState(5, 'complete');
	await flush();
}

// 1) OFF by default: a completed save plays nothing (the API is present, so
//    it is the setting that gates it)
{
	const audio = makeAudioStub();
	const env = makeBgEnv({ audio }); // completionSound unset -> default false
	await completeDirect(env, 'clip.mp4', 'v1');
	assert.strictEqual(audio.created.length, 0, 'no AudioContext at all: the sound is off by default');
	console.log('1) default  ->  no sound  OK');
}

// 2) ON: a two-tone ding on completion, independent of notifications
{
	const audio = makeAudioStub();
	const env = makeBgEnv({ audio, settings: { completionSound: true, notifyOnComplete: false } });
	await completeDirect(env, 'clip.mp4', 'v1');
	assert.strictEqual(audio.oscs.length, 2, 'the two-tone ding');
	assert.strictEqual(audio.oscs[0].frequency.value, 880, 'first tone A5');
	assert.strictEqual(audio.oscs[1].frequency.value, 1174.66, 'second tone D6');
	assert(audio.oscs.every((o) => o.started != null), 'both tones were started');
	assert.strictEqual(env.notificationCalls.length, 0, 'the sound does not need notifications');
	console.log('2) enabled  ->  880 Hz + 1174.66 Hz ding, notifications off  OK');
}

// 3) debounced per video: an "also audio" double save (video, then audio)
//    dings ONCE
{
	const audio = makeAudioStub();
	const env = makeBgEnv({ audio, settings: { completionSound: true } });
	env.callMessage({
		type: 'downloadStart', jobId: 'j1', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v1', alsoAudio: true,
	}, () => { });
	const port = env.openStreamPort('j1');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'done' });
	const posted = () => port.postMessages.some((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	for (let i = 0; i < 6 && !posted(); i++) {
		env.fireState(5, 'complete');
		await flush(5);
	}
	assert(posted(), 'the job settled');
	const result = port.postMessages.find((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	assert(result.ok === true, 'the double save succeeded');
	assert.strictEqual(env.downloadCalls.length, 2, 'the video AND a separate audio file were saved');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.mp4');
	assert.strictEqual(env.downloadCalls[1].filename, 'clip.wav');
	assert.strictEqual(audio.oscs.length, 2, 'the double save dings ONCE (per-video debounce)');
	assert.strictEqual(audio.oscs[0].frequency.value, 880);
	assert.strictEqual(audio.oscs[1].frequency.value, 1174.66);
	// The last save was the audio: a RIFF (WAV) file.
	const wav = await readBlobBytes(env.savedBlob);
	assert.strictEqual(String.fromCharCode(wav[0], wav[1], wav[2], wav[3]), 'RIFF', 'the audio file is a WAV');
	console.log('3) "also audio"  ->  two saves, one ding  OK');
}

// 4) plain file saves (thumbnails / subtitles) are not downloads the user
//    waits for: they never ding
{
	const audio = makeAudioStub();
	const env = makeBgEnv({ audio, settings: { completionSound: true } });
	let response = null;
	env.callMessage({
		type: 'saveFile',
		text: 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello\n',
		filename: 'subs.vtt',
	}, (r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the file was saved');
	assert.strictEqual(audio.created.length, 0, 'a kind=file save does not ding');
	console.log('4) saveFile (subtitles)  ->  saved, no ding  OK');
}

// 5) the debounce is PER VIDEO: two different videos ding twice
{
	const audio = makeAudioStub();
	const env = makeBgEnv({ audio, settings: { completionSound: true } });
	await completeDirect(env, 'a.mp4', 'v1');
	await completeDirect(env, 'b.mp4', 'v2');
	assert.strictEqual(audio.oscs.length, 4, 'two different videos ding twice');
	assert.strictEqual(audio.oscs[0].frequency.value, 880);
	assert.strictEqual(audio.oscs[1].frequency.value, 1174.66);
	assert.strictEqual(audio.oscs[2].frequency.value, 880);
	assert.strictEqual(audio.oscs[3].frequency.value, 1174.66);
	console.log('5) two videos  ->  two dings  OK');
}

console.log('\nall completion-sound tests passed');
