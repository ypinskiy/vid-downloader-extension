/* History panel tests (background.js):
   - a save is recorded the moment it gets a downloads id (both the direct
     download and the chunk-stream paths);
   - getDownloadHistory merges the LIVE chrome.downloads state (inProgress /
     complete / canceled / interrupted / removed) and the live size;
   - redownload: an http source runs the browser download again; a captured
     blob re-drives the content script (the stored tab + frame, audioOnly for
     audio entries); an unknown id is a clean error;
   - openFile -> chrome.downloads.show; an unknown id is a clean error;
   - clearHistory empties the list;
   - the list is capped at 50 entries (the oldest is dropped) and deduped by
     downloads id (the same id is never recorded twice).
   Run: node tools/test-history.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const MP4 = 'https://cdn.example.com/videos/12345.mp4';

function makeBgEnv(opts = {}) {
	const sent = [];
	const changeListeners = [];
	const progressListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const updateCalls = [];
	const showCalls = [];
	const tabSent = [];
	const notificationCalls = [];

	// A REAL in-memory storage.local: the history must persist across reads
	// (unlike the other tests' stub, which forgets every set()).
	const store = { settings: { ...(opts.settings || {}) } };
	if (opts.history) store.downloadHistory = opts.history;

	// The LIVE chrome.downloads items (merged into history reads).
	const live = new Map();

	let lastFilename = 'clip.mp4';
	let tabMessage = { ok: true };
	let tabMessageError = null;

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
			// The redownload (blob path) drives the content script here.
			sendMessage: async (tabId, msg, mOpts) => {
				tabSent.push({ tabId, msg, options: mOpts });
				if (tabMessageError) throw tabMessageError;
				return tabMessage;
			},
		},
		webNavigation: { onCommitted: { addListener: () => { } } },
		permissions: {
			contains: async () => true,
			request: async () => true,
		},
		notifications: {
			create: async (id, options) => { notificationCalls.push({ id, options }); return id; },
		},
		storage: {
			local: {
				get: async (key) => {
					if (key == null) return { ...store };
					if (typeof key === 'string') return key in store ? { [key]: store[key] } : {};
					if (Array.isArray(key)) {
						const out = {};
						for (const k of key) if (k in store) out[k] = store[k];
						return out;
					}
					if (typeof key === 'object') {
						const out = {};
						for (const k of Object.keys(key)) out[k] = (k in store) ? store[k] : key[k];
						return out;
					}
					return {};
				},
				set: async (obj) => { Object.assign(store, obj); },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (o) => {
				downloadCalls.push(o);
				lastFilename = String(o.filename || '').split('/').pop();
				return 5;
			},
			cancel: async () => { },
			show: async (id) => { showCalls.push(id); },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: {
				addListener: (fn) => progressListeners.push(fn),
				removeListener: (fn) => { const i = progressListeners.indexOf(fn); if (i >= 0) progressListeners.splice(i, 1); },
			},
			search: async (q) => {
				if (q && q.id != null) { const d = live.get(q.id); return d ? [d] : []; }
				return [...live.values()];
			},
			// The settled item keeps the requested name -> no rename noise.
			fetch: async (id) => ({ id, filename: lastFilename }),
			update: async (id, props) => { updateCalls.push(props); return { id }; },
		},
	};

	let savedBlob = null;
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
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	// A content script in an iframe of tab 42.
	const sender = { tab: { id: 42, url: 'https://example.com/page' }, frameId: 3 };

	return {
		sent,
		store,
		downloadCalls,
		updateCalls,
		showCalls,
		tabSent,
		notificationCalls,
		get savedBlob() { return savedBlob; },
		setTabMessage(r) { tabMessage = r; },
		setTabMessageError(e) { tabMessageError = e; },
		setLive(id, item) { if (item == null) live.delete(id); else live.set(id, item); },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		/** callMessage as a promise. `ret === true` means the handler will
		    answer asynchronously — wait for the callback in that case. */
		send(msg, s = sender) {
			return new Promise((resolve) => {
				let asyncResponse = false;
				for (const fn of msgListeners) {
					const ret = fn(msg, s, (r) => { resolve(r); });
					if (ret === true) asyncResponse = true;
				}
				if (!asyncResponse) resolve(undefined);
			});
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

// 1) a direct download records a history line the moment it has an id
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();
	assert.strictEqual(response, null, 'must not answer before the download settles');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'direct download ok');
	const hist = env.store.downloadHistory || [];
	assert.strictEqual(hist.length, 1, 'one history entry recorded');
	assert.strictEqual(hist[0].id, 5, 'keyed by the downloads id');
	assert.strictEqual(hist[0].url, MP4, 'the http source is stored (re-downloadable)');
	assert.strictEqual(hist[0].filename, 'clip.mp4');
	assert.strictEqual(hist[0].videoId, 'v1');
	assert.strictEqual(hist[0].tabId, 42);
	assert.strictEqual(hist[0].frameId, 3);
	assert.strictEqual(hist[0].kind, 'video');
	console.log('1) downloadDirect  ->  history entry with url + attribution  OK');
}

// 2) a chunk-stream save records a line WITHOUT a url (a captured blob: has
//    no http source) but WITH the tab + video id (the re-download path)
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadStart', jobId: 'j1', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v2' }, () => { });
	const port = env.openStreamPort('j1');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'done' });
	await flush();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await flush();
	assert(port.postMessages.some((m) => m && m.ok === true), 'save result posted on the port');
	const hist = env.store.downloadHistory || [];
	assert.strictEqual(hist.length, 1);
	assert.strictEqual(hist[0].url, null, 'no http source for a captured blob');
	assert.strictEqual(hist[0].videoId, 'v2');
	assert.strictEqual(hist[0].tabId, 42, 'the tab is stored (redownload drives the content script)');
	assert.strictEqual(hist[0].frameId, 3);
	console.log('2) chunk stream  ->  history entry without url  OK');
}

// 3) getDownloadHistory merges the LIVE state + size from chrome.downloads
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);

	const top = async () => {
		const resp = await env.send({ type: 'getDownloadHistory' });
		assert.strictEqual(resp.ok, true);
		return resp.history[0];
	};

	env.setLive(5, { id: 5, state: 'inProgress', fileSize: 123456, filename: 'clip.mp4' });
	assert.strictEqual((await top()).state, 'inProgress', 'a running download shows in progress');
	assert.strictEqual((await top()).size, 123456, 'the live size is shown');

	env.setLive(5, { id: 5, state: 'complete', fileSize: 987654, filename: 'clip.mp4' });
	assert.strictEqual((await top()).state, 'complete');
	assert.strictEqual((await top()).size, 987654);

	env.setLive(5, { id: 5, state: 'canceled', fileSize: 10, filename: 'clip.mp4' });
	assert.strictEqual((await top()).state, 'canceled', 'a canceled download shows canceled');

	env.setLive(5, { id: 5, state: 'interrupted', error: 'SERVER_RETURNED_403_ERROR', fileSize: 0, filename: 'clip.mp4' });
	assert.strictEqual((await top()).state, 'interrupted', 'an interrupted download shows interrupted');

	env.setLive(5, null); // the user removed it from the download folder
	const h = await top();
	assert.strictEqual(h.state, 'unknown', 'a removed download shows as unknown');
	assert.strictEqual(h.size, null, 'no live size left');
	assert.strictEqual(h.filename, 'clip.mp4', 'the recorded filename survives the removal');
	console.log('3) getDownloadHistory  ->  live state + size merged  OK');
}

// 4) redownload of an http entry re-runs the browser download
{
	const env = makeBgEnv();
	let first = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'clip.mp4', videoId: 'v1' }, (r) => { first = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(first && first.ok === true);
	assert.strictEqual(env.downloadCalls.length, 1);

	let response = null;
	env.callMessage({ type: 'redownload', historyId: 5 }, (r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'redownload answered ok');
	assert.strictEqual(response.id, 5);
	assert.strictEqual(env.downloadCalls.length, 2, 'the browser download ran again');
	assert.strictEqual(env.downloadCalls[1].url, MP4, 'from the stored source');
	assert.strictEqual((env.store.downloadHistory || []).length, 1, 'same downloads id -> still one line');
	console.log('4) redownload (http)  ->  re-runs the direct download  OK');
}

// 5) redownload of a captured-blob entry re-drives the content script
{
	const env = makeBgEnv();
	env.store.downloadHistory = [{
		id: 77, url: null, filename: 'captured.mp4',
		startedAt: Date.now(), videoId: 'v9', tabId: 42, frameId: 3, kind: 'video',
	}];
	const response = await env.send({ type: 'redownload', historyId: 77 });
	assert(response && response.ok === true, 'redownload answered ok');
	assert.strictEqual(env.tabSent.length, 1, 'the content script is driven');
	const t = env.tabSent[0];
	assert.strictEqual(t.tabId, 42, 'to the stored tab');
	assert.strictEqual(t.msg.type, 'downloadVideo');
	assert.strictEqual(t.msg.id, 'v9');
	assert.strictEqual(t.msg.filename, 'captured.mp4');
	assert.strictEqual(t.msg.audioOnly, false, 'a video entry re-requests the video');
	assert.strictEqual(t.options.frameId, 3, 'in the stored frame');
	console.log('5) redownload (blob)  ->  downloadVideo to the stored tab/frame  OK');
}

// 5b) an audio entry re-requests audio only
{
	const env = makeBgEnv();
	env.store.downloadHistory = [{
		id: 78, url: null, filename: 'captured.wav',
		startedAt: Date.now(), videoId: 'a1', tabId: 42, frameId: 0, kind: 'audio',
	}];
	const response = await env.send({ type: 'redownload', historyId: 78 });
	assert(response && response.ok === true);
	assert.strictEqual(env.tabSent[0].msg.audioOnly, true, 'an audio entry re-requests audio only');
	assert.strictEqual(env.tabSent[0].options.frameId, 0);
	console.log('5b) redownload (audio)  ->  audioOnly flag  OK');
}

// 5c) the content script is gone (the tab closed): a clean error, not a crash
{
	const env = makeBgEnv();
	env.setTabMessageError(new Error('Could not establish connection. Receiving end does not exist.'));
	env.store.downloadHistory = [{
		id: 79, url: null, filename: 'captured.mp4',
		startedAt: Date.now(), videoId: 'v9', tabId: 42, frameId: 3, kind: 'video',
	}];
	const response = await env.send({ type: 'redownload', historyId: 79 });
	assert(response && response.ok === false, 'a dead tab is an error');
	assert.match(response.error, /no longer be repeated/i);
	console.log('5c) redownload (dead tab)  ->  clean error  OK');
}

// 6) redownload of an unknown id -> a clean "can no longer be repeated"
{
	const env = makeBgEnv();
	const response = await env.send({ type: 'redownload', historyId: 999 });
	assert(response && response.ok === false);
	assert.match(response.error, /no longer be repeated/i);
	console.log('6) redownload unknown  ->  clear error  OK');
}

// 7) openFile shows the file in the download folder; an unknown id errors
{
	const env = makeBgEnv();
	env.store.downloadHistory = [{
		id: 5, url: MP4, filename: 'clip.mp4',
		startedAt: Date.now(), videoId: null, tabId: null, frameId: null, kind: 'video',
	}];
	const response = await env.send({ type: 'openFile', historyId: 5 });
	assert(response && response.ok === true, 'openFile ok');
	assert.deepStrictEqual(env.showCalls, [5], 'downloads.show called with the id');

	const bad = await env.send({ type: 'openFile', historyId: 4242 });
	assert(bad && bad.ok === false, 'an unknown id errors');
	assert.match(bad.error, /no longer exist/i);
	console.log('7) openFile  ->  downloads.show / unknown id errors  OK');
}

// 8) clearHistory empties the list
{
	const env = makeBgEnv({ history: [
		{ id: 1, url: 'https://a.example/1.mp4', filename: '1.mp4', startedAt: 1, videoId: null, tabId: null, frameId: null, kind: 'video' },
		{ id: 2, url: null, filename: '2.mp4', startedAt: 2, videoId: null, tabId: null, frameId: null, kind: 'video' },
	] });
	assert.strictEqual((await env.send({ type: 'getDownloadHistory' })).history.length, 2, 'two seeded entries');
	const res = await env.send({ type: 'clearHistory' });
	assert(res && res.ok === true);
	assert.strictEqual((env.store.downloadHistory || []).length, 0, 'the stored list is empty');
	assert.strictEqual((await env.send({ type: 'getDownloadHistory' })).history.length, 0, 'reads are empty too');
	console.log('8) clearHistory  ->  list emptied  OK');
}

// 9) the list is capped at 50 entries: the oldest is dropped
{
	// The seeded ids must not collide with the stub's downloads id (5) —
	// a collision would exercise the dedupe path, not the cap.
	const seed = [];
	for (let i = 101; i <= 150; i++) {
		seed.push({ id: i, url: `https://cdn.example.com/${i}.mp4`, filename: `${i}.mp4`,
			startedAt: i, videoId: null, tabId: null, frameId: null, kind: 'video' });
	}
	const env = makeBgEnv({ history: seed });
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'new.mp4' }, (r) => { response = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);
	const hist = env.store.downloadHistory || [];
	assert.strictEqual(hist.length, 50, 'capped at 50');
	assert.strictEqual(hist[0].id, 5, 'the newest save is on top');
	assert(hist.every((e) => e.id !== 150), 'the oldest entry (id 150) was dropped');
	assert(hist.some((e) => e.id === 101), 'the rest of the history survives');
	console.log('9) cap  ->  50 entries, oldest dropped  OK');
}

// 10) the same downloads id is never recorded twice
{
	const env = makeBgEnv();
	let r1 = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'a.mp4', videoId: 'v1' }, (r) => { r1 = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(r1 && r1.ok === true);
	let r2 = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'b.mp4', videoId: 'v1' }, (r) => { r2 = r; });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert(r2 && r2.ok === true);
	const hist = env.store.downloadHistory || [];
	assert.strictEqual(hist.length, 1, 'same downloads id -> one line');
	assert.strictEqual(hist[0].id, 5);
	console.log('10) dedupe  ->  one entry per downloads id  OK');
}

console.log('\nall history tests passed');
