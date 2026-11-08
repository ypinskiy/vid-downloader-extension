/* Smoke test for the download-progress pipeline:
   - background: downloadDirect must relay chrome.downloads onProgress
     events to the popup as videoDownloadProgress (tagged with the
     sender's frame id + video id), and remove the listener on settle;
   - background: chunk-stream jobs must push received/total progress,
     throttled to one push per 100 ms;
   - background: content-script videoProgressReport / videoDownloadState
     messages must be relayed to the popup tagged with the sender's
     frame id;
   - content: an in-page fetch with a streaming body must report
     videoProgressReport ticks (videoId + received/total, final tick
     complete), and downloadStart must carry the video id.
   Run: node tools/test-download-progress.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const MP4 = 'https://cdn.example.com/videos/12345.mp4';

/* ================= background.js ================= */

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

function makeBgEnv() {
	const sent = [];              // chrome.runtime.sendMessage payloads, in order
	const changeListeners = [];   // chrome.downloads.onChanged
	const progressListeners = []; // chrome.downloads.onProgress
	const msgListeners = [];
	const connectListeners = [];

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
		downloads: {
			download: async () => 5,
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
			update: async (id, props) => ({ id }),
		},
	};

	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		Blob, atob, btoa,
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	// A content script in an iframe of tab 42 (sender.frameId is a
	// top-level sender property in Chrome).
	const sender = { tab: { id: 42 }, frameId: 3 };

	return {
		sent,
		progressListeners,
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
		fireProgress(delta) { for (const fn of progressListeners) fn(delta); },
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

const progressTicks = (env) => env.sent.filter((m) => m.type === 'videoDownloadProgress');

// 1) downloadDirect: live progress relayed with frame + video attribution;
//    other downloads' events ignored; listener removed on settle
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4', videoId: 'v7' },
		(r) => { response = r; });
	await tick();
	assert.strictEqual(env.progressListeners.length, 1, 'onProgress listener registered while waiting');

	env.fireProgress({ id: 5, bytesReceived: 42, totalBytes: 100 });
	env.fireProgress({ id: 5, bytesReceived: 100, totalBytes: 100 });
	env.fireProgress({ id: 99, bytesReceived: 1, totalBytes: 2 }); // someone else's download
	await tick();

	const ticks = progressTicks(env);
	assert.strictEqual(ticks.length, 2, 'only this download\'s ticks are pushed');
	// field-wise: the ticks are created in the vm realm, so deepStrictEqual
	// against a test-realm literal would fail on the prototype
	const expectTick = (t, received, total) => {
		assert.strictEqual(t.type, 'videoDownloadProgress');
		assert.strictEqual(t.frameId, 3);
		assert.strictEqual(t.videoId, 'v7');
		assert.strictEqual(t.received, received);
		assert.strictEqual(t.total, total);
	};
	expectTick(ticks[0], 42, 100);
	expectTick(ticks[1], 100, 100);

	env.fireState(5, 'complete');
	await tick();
	assert(response && response.ok === true, 'still completes as before');
	assert.strictEqual(env.progressListeners.length, 0, 'listener removed after settle');
	console.log('1) direct download  ->  onProgress relayed + cleaned up  OK');
}

// 2) downloadDirect WITHOUT a videoId (unknown sender) -> no progress pushes
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: MP4, filename: 'v.mp4' },
		(r) => { response = r; });
	await tick();
	env.fireProgress({ id: 5, bytesReceived: 42, totalBytes: 100 });
	env.fireState(5, 'complete');
	await tick();
	assert(response && response.ok === true);
	assert.strictEqual(progressTicks(env).length, 0, 'no videoId -> nothing pushed');
	console.log('2) direct download without videoId  ->  no progress pushes  OK');
}

// 3) chunk stream: progress pushed (throttled), full save flow still works
{
	const env = makeBgEnv();
	env.callMessage({ type: 'downloadStart', jobId: 'job1', total: 12,
		mime: 'video/mp4', filename: 'v.mp4', videoId: 'v8' }, (r) => {
		assert(r && r.ok === true, 'downloadStart accepted');
	});
	const port = env.openStreamPort('job1');
	assert(port._onMessage, 'background accepted the port');

	// three 4-byte chunks back-to-back -> ONE throttled push (the other
	// two are coalesced into it), attributed correctly
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	await tick();
	let ticks = progressTicks(env);
	assert.strictEqual(ticks.length, 1, 'throttled to a single mid-stream push');
	assert.strictEqual(ticks[0].frameId, 3);
	assert.strictEqual(ticks[0].videoId, 'v8');
	assert.strictEqual(ticks[0].total, 12);
	assert(ticks[0].received >= 4 && ticks[0].received <= 12, 'mid-stream value within range');

	// 'done' -> a final push reaches the full transfer
	port._onMessage({ type: 'done' });
	await tick();
	env.fireState(5, 'complete'); // the saveBlob() inside finishJob waits for it
	await tick();
	ticks = progressTicks(env);
	const last = ticks[ticks.length - 1];
	assert.strictEqual(last.received, 12, 'final push reaches the full transfer');
	assert.strictEqual(last.total, 12);
	assert(port.postMessages.some((m) => m && m.ok === true), 'result posted on the port');
	console.log('3) chunk stream  ->  throttled progress, save flow intact  OK');
}

// 4) relays from the content script are tagged with the sender's frame id
{
	const env = makeBgEnv();
	const status = { state: 'done', filename: 'v.mp4', error: null, source: 'fetch', truncated: false };
	env.callMessage({ type: 'videoProgressReport', videoId: 'v9', received: 5, total: 10 }, () => { });
	env.callMessage({ type: 'videoDownloadState', id: 'v9', status }, () => { });
	await tick();
	const tickMsg = env.sent.find((m) => m.type === 'videoDownloadProgress');
	assert.strictEqual(tickMsg.frameId, 3, 'progress relay tagged with sender frame id');
	assert.strictEqual(tickMsg.videoId, 'v9');
	assert.strictEqual(tickMsg.received, 5);
	assert.strictEqual(tickMsg.total, 10);
	const state = env.sent.find((m) => m.type === 'videoDownloadState');
	assert.strictEqual(state.frameId, 3, 'state relay tagged with sender frame id');
	assert.strictEqual(state.id, 'v9');
	assert.strictEqual(state.status.state, 'done');
	assert.strictEqual(state.status.filename, 'v.mp4');
	console.log('4) content-script relays  ->  tagged with sender frameId  OK');
}

// 5) relay from a sender without a tab (e.g. the popup) -> ignored, no crash
{
	const env = makeBgEnv();
	env.callMessage({ type: 'videoProgressReport', videoId: 'v9', received: 5, total: 10 }, () => { }, {});
	env.callMessage({ type: 'videoDownloadState', id: 'v9', status: { state: 'done' } }, () => { }, {});
	assert.strictEqual(env.sent.length, 0, 'no tab in sender -> nothing relayed');
	console.log('5) relays from non-tab senders  ->  ignored  OK');
}

/* ================= content/content.js ================= */

const CS = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');

function makeContentEnv({ pageFetch }) {
	const sent = []; // chrome.runtime.sendMessage payloads, in order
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
				// The direct path is blocked in this env, so the in-page
				// fetch path (the one under test) runs instead.
				if (msg.type === 'downloadDirect') return { ok: false, error: 'direct blocked' };
				return { ok: true };
			},
			// Fake background: accepts the chunk stream, ok on done.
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

// 6) in-page fetch with a streaming body reports progress; the final
//    tick is complete; downloadStart + state announcements carry ids
{
	// three reads of 1 KiB, 1 KiB, 512 B; Content-Length announces 2560
	const values = [new Uint8Array(1024), new Uint8Array(1024), new Uint8Array(512)];
	const total = values.reduce((a, v) => a + v.byteLength, 0);
	let i = 0;
	const streamingFetch = async () => ({
		ok: true,
		headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(total) : null) },
		body: {
			getReader: () => ({
				read: async () => (i < values.length ? { value: values[i++] } : { done: true }),
			}),
		},
	});

	const env = makeContentEnv({ pageFetch: streamingFetch });
	const list = await env.send({ type: 'listVideos' });
	assert(list && list.ok && list.videos.length === 1, 'listVideos returns one video');
	const vid = list.videos[0].id;

	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'test.mp4' });
	assert(resp && resp.ok === true, 'in-page fetch download succeeds');
	assert.strictEqual(resp.source, 'fetch');

	// progress reports: at least the final tick, all for this video,
	// final tick complete (received === total)
	const reports = env.sent.filter((m) => m.type === 'videoProgressReport');
	assert(reports.length >= 1, 'at least one progress report');
	assert(reports.length <= values.length, 'one report per read at most');
	for (const r of reports) {
		assert.strictEqual(r.videoId, vid, 'report carries the video id');
		assert.ok(r.received > 0 && r.received <= total, 'received within the file');
		assert.strictEqual(r.total, total, 'total from Content-Length');
	}
	const last = reports[reports.length - 1];
	assert.strictEqual(last.received, total, 'final tick is complete');

	// the chunk job carries the video id (for the background's pushes)
	const start = env.sent.find((m) => m.type === 'downloadStart');
	assert.strictEqual(start.videoId, vid, 'downloadStart carries the video id');

	// state announcements bookend the transfer, final one says done
	const states = env.sent.filter((m) => m.type === 'videoDownloadState');
	assert.strictEqual(states.length, 2, 'start + end announcements');
	assert.strictEqual(states[0].status.state, 'downloading');
	assert.strictEqual(states[1].status.state, 'done');
	assert.strictEqual(states[1].id, vid);
	console.log('6) in-page streaming fetch  ->  progress reports + ids  OK');
}

// 7) in-page fetch WITHOUT a readable body (older mock) still works and
//    sends no progress reports (nothing to report)
{
	const blobFetch = async () => ({
		ok: true,
		blob: async () => new Blob([new Uint8Array(4096)], { type: 'video/mp4' }),
	});
	const env = makeContentEnv({ pageFetch: blobFetch });
	const list = await env.send({ type: 'listVideos' });
	const vid = list.videos[0].id;
	const resp = await env.send({ type: 'downloadVideo', id: vid, filename: 'test.mp4' });
	assert(resp && resp.ok === true, 'blob() fallback download succeeds');
	assert.strictEqual(env.sent.filter((m) => m.type === 'videoProgressReport').length, 0,
		'no streaming body -> no reports');
	assert.strictEqual(env.sent.find((m) => m.type === 'downloadStart').videoId, vid);
	console.log('7) non-streaming fallback  ->  works, no reports  OK');
}

console.log('\nall download-progress tests passed');
