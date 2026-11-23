/* Pause / resume tests (background.js): the background is the authority on
   an in-flight transfer, so it applies the pause to whichever tracker holds
   the video — a chrome.downloads save (paused / resumed in the browser), a
   chunk-stream job (incoming bytes held in a background-side queue, not
   lost), or a background fetch (the read loop blocks on its pause gate).
   A cancel while paused must release the pause wait, not hang.
   Run: node tools/test-pause-resume.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

/* ---------------- the background sandbox ---------------- */

function makeChrome({ pauseThrows = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const pauseCalls = [];
	const resumeCalls = [];
	const openCalls = [];
	const showCalls = [];
	const cancelCalls = [];
	const notificationCalls = [];
	const liveItems = new Map();  // downloads id -> { id, filename, error }
	const liveState = new Map();  // downloads id -> 'in progress' | 'paused'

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
			local: { get: async () => ({}), set: async () => { } },
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (o) => { downloadCalls.push(o); return 5; },
			cancel: async (id) => { cancelCalls.push(id); },
			show: async (id) => { showCalls.push(id); },
			open: async (id) => { openCalls.push(id); },
			pause: async (id) => {
				if (pauseThrows) throw new Error(pauseThrows);
				pauseCalls.push(id);
				liveState.set(id, 'paused');
			},
			resume: async (id) => {
				resumeCalls.push(id);
				liveState.set(id, 'in progress');
			},
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: { addListener: () => { }, removeListener: () => { } },
			search: async (q) => {
				if (q && q.id != null) { const d = liveItems.get(q.id); return d ? [d] : []; }
				return [];
			},
			fetch: async (id) => ({
				id,
				filename: (liveItems.get(id) || {}).filename || 'video.mp4',
				state: { current: liveState.get(id) || 'in progress' },
			}),
			update: async (id, props) => ({ id }),
		},
	};
	return {
		chrome, sent, changeListeners, msgListeners, connectListeners,
		downloadCalls, pauseCalls, resumeCalls, openCalls, showCalls, cancelCalls,
		notificationCalls, liveItems, liveState,
	};
}

function makeEnv({ pauseThrows = null, fetchStub = null } = {}) {
	const parts = makeChrome({ pauseThrows });
	let savedBlob = null;
	const sandbox = {
		chrome: parts.chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		__RETRY_DELAY_MS: 0, // the one automatic retry is instant (jitter aside)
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
	if (fetchStub) sandbox.fetch = fetchStub;
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	const sender = { tab: { id: 42, url: 'https://example.com/page' }, frameId: 3 };
	const {
		sent, changeListeners, msgListeners, connectListeners,
		downloadCalls, pauseCalls, resumeCalls, openCalls, showCalls, cancelCalls,
		notificationCalls, liveItems, liveState,
	} = parts;
	return {
		sent,
		downloadCalls,
		pauseCalls,
		resumeCalls,
		openCalls,
		showCalls,
		cancelCalls,
		notificationCalls,
		get savedBlob() { return savedBlob; },
		setItem(id, props) { liveItems.set(id, { id, ...props }); },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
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

const VIDEO_URL = 'https://cdn.example.com/clip.mp4';
const readBlobBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
const sameBytes = (a, b) => {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};

/** A background-fetch env whose body reader holds its SECOND read open on a
    gate: the transfer is in flight at a deterministic point, so a pause can
    be applied while a read is pending, and the loop's next pause-gate check
    (or cancel release) is observable. */
function makeGatedFetchEnv(chunks) {
	let release;
	const gate = new Promise((r) => { release = r; });
	let readIndex = 0;
	const reader = {
		read: async () => {
			const i = readIndex;
			if (i >= chunks.length) return { done: true, value: undefined };
			if (i === 1) await gate; // the second read is in flight at the gate
			readIndex++;
			return { done: false, value: chunks[i] };
		},
		cancel: async () => { },
	};
	const fetchStub = async (url) => {
		return {
			ok: true, status: 200,
			headers: { get: (n) => (String(n).toLowerCase() === 'content-type' ? 'video/mp4' : null) },
			body: { getReader: () => reader },
		};
	};
	const env = makeEnv({ fetchStub });
	const out = { ...env };
	// Re-expose the live getters (the spread above would have copied the
	// null value captured at spread time).
	Object.defineProperty(out, 'savedBlob', { get: () => env.savedBlob });
	Object.defineProperty(out, 'readIndex', { get: () => readIndex });
	out.release = release;
	return out;
}

// 1) direct download: the pause is applied IN THE BROWSER (downloads.pause /
//    resume), getPauseState reports it, and the download still completes
{
	const env = makeEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: VIDEO_URL, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();
	env.setItem(5, { filename: 'clip.mp4' });

	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(pauseRes.ok, true, 'the pause applied');
	assert.strictEqual(pauseRes.paused, true);
	assert.deepStrictEqual(env.pauseCalls, [5], 'downloads.pause was called with the in-flight id');

	const st = await env.send({ type: 'getPauseState', videoId: 'v1' });
	assert.strictEqual(st.active, true);
	assert.strictEqual(st.paused, true, 'the browser says paused');

	const resumeRes = await env.send({ type: 'resumeDownload', videoId: 'v1' });
	assert.strictEqual(resumeRes.ok, true, 'the resume applied');
	assert.strictEqual(resumeRes.paused, false);
	assert.deepStrictEqual(env.resumeCalls, [5], 'downloads.resume was called with the in-flight id');

	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the paused download still completes');
	assert.strictEqual(response.id, 5);
	console.log('1) direct download  ->  pause/resume in the browser, then complete  OK');
}

// 2) no active transfer for the video -> a clean, translated error
{
	const env = makeEnv();
	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'nobody' });
	assert.strictEqual(pauseRes.ok, false);
	assert.strictEqual(pauseRes.error, 'This download is not active.');
	const resumeRes = await env.send({ type: 'resumeDownload', videoId: 'nobody' });
	assert.strictEqual(resumeRes.ok, false);
	assert.strictEqual(resumeRes.error, 'This download is not active.');
	console.log('2) no active transfer  ->  "This download is not active."  OK');
}

// 3) the browser refuses the pause (e.g. already settled) -> ok:false with the reason
{
	const env = makeEnv({ pauseThrows: 'Download is not pausable' });
	env.callMessage({ type: 'downloadDirect', url: VIDEO_URL, filename: 'clip.mp4', videoId: 'v1' }, () => { });
	await flush();
	const res = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(res.ok, false, 'the refusal is surfaced');
	assert.strictEqual(res.error, 'Download is not pausable');
	// Settle the (still in-flight) download so its wait timer cannot outlive
	// the test (and keep the process from lingering).
	env.setItem(5, { filename: 'clip.mp4' });
	env.fireState(5, 'complete');
	await flush();
	console.log('3) browser refusal  ->  ok:false with the browser reason  OK');
}

// 4) chunk job: a chunk lands, the pause HOLDS the next chunk (suspended, not
//    lost), the resume drains it, and the saved file has ALL bytes in order
{
	const env = makeEnv();
	env.callMessage({
		type: 'downloadStart', jobId: 'j1', total: 8,
		mime: 'video/mp4', filename: 'clip.mp4', videoId: 'v1',
	}, () => { });
	const port = env.openStreamPort('j1');
	port._onMessage({ type: 'chunk', data: new Uint8Array([1, 1, 1, 1]) });
	await flush();

	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(pauseRes.ok, true, 'the pause applied to the job');
	assert.strictEqual(pauseRes.paused, true);

	let st = await env.send({ type: 'getPauseState', videoId: 'v1' });
	assert.strictEqual(st.active, true);
	assert.strictEqual(st.paused, true);

	// A chunk that arrives while paused is held (not dropped, not saved yet).
	port._onMessage({ type: 'chunk', data: new Uint8Array([2, 2, 2, 2]) });
	await flush();
	assert.strictEqual(port.postMessages.length, 0, 'nothing settles while paused');

	// Resume: the held bytes are folded in, then the save completes.
	const resumeRes = await env.send({ type: 'resumeDownload', videoId: 'v1' });
	assert.strictEqual(resumeRes.ok, true, 'the resume applied');
	assert.strictEqual(resumeRes.paused, false);

	st = await env.send({ type: 'getPauseState', videoId: 'v1' });
	assert.strictEqual(st.active, true);
	assert.strictEqual(st.paused, false);

	port._onMessage({ type: 'done' });
	const posted = () => port.postMessages.some((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	for (let i = 0; i < 5 && !posted(); i++) {
		env.fireState(5, 'complete');
		await flush();
	}
	assert(posted(), 'the job settled');
	const result = port.postMessages.find((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	assert(result.ok === true, 'the job completed');
	assert(env.savedBlob, 'a blob was saved');
	assert(sameBytes(await readBlobBytes(env.savedBlob), new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2])),
		'the held bytes are kept, and in order');
	console.log('4) chunk job  ->  pause holds bytes, resume drains them  OK');
}

// 5) state errors: resuming a running job says "not paused"; pausing an
//    already-paused job says "not active"
{
	const env = makeEnv();
	env.callMessage({
		type: 'downloadStart', jobId: 'j1', total: 4,
		mime: 'video/mp4', filename: 'c.mp4', videoId: 'v1',
	}, () => { });
	const port = env.openStreamPort('j1');
	port._onMessage({ type: 'chunk', data: new Uint8Array(4) });
	await flush();

	let res = await env.send({ type: 'resumeDownload', videoId: 'v1' });
	assert.strictEqual(res.ok, false, 'it is not paused');
	assert.strictEqual(res.error, 'This download is not paused.');

	res = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(res.ok, true, 'now it is paused');
	res = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(res.ok, false, 'still paused');
	assert.strictEqual(res.error, 'This download is not active.');
	console.log('5) state errors  ->  "not paused" / "not active"  OK');
}

// 6) background fetch: the pause gate blocks the read loop; the resume lets
//    the same transfer finish with no lost bytes
{
	const env = makeGatedFetchEnv([new Uint8Array([7, 7]), new Uint8Array([9, 9])]);
	const URL6 = 'https://cdn.example.com/big.mp4';
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: URL6, filename: 'big.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();
	assert.strictEqual(env.readIndex, 1, 'the first chunk is read; the second is at the gate');
	assert.strictEqual(response, null, 'still transferring');

	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(pauseRes.ok, true, 'the gate paused');
	assert.strictEqual(pauseRes.paused, true);
	const st = await env.send({ type: 'getPauseState', videoId: 'v1' });
	assert.strictEqual(st.active, true);
	assert.strictEqual(st.paused, true);
	const resumeRes = await env.send({ type: 'resumeDownload', videoId: 'v1' });
	assert.strictEqual(resumeRes.ok, true, 'the gate resumed');
	assert.strictEqual(resumeRes.paused, false);

	env.release();
	await flush(10); // the save registers its state listener in microtasks
	env.fireState(5, 'complete');
	await flush(30);
	assert(response && response.ok === true, 'the transfer finished after the resume');
	assert.strictEqual(env.downloadCalls.length, 1, 'one save');
	assert(env.savedBlob, 'a blob was saved');
	assert(sameBytes(await readBlobBytes(env.savedBlob), new Uint8Array([7, 7, 9, 9])),
		'no bytes lost in the pause');
	console.log('6) background fetch  ->  pause gate suspends, resume finishes  OK');
}

// 7) cancel while paused: the pause wait is released AS A CANCEL (no hang),
//    nothing is saved
{
	const env = makeGatedFetchEnv([new Uint8Array([1]), new Uint8Array([2])]);
	const URL7 = 'https://cdn.example.com/slow.mp4';
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: URL7, filename: 'slow.mp4', videoId: 'v2' }, (r) => { response = r; });
	await flush();

	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'v2' });
	assert.strictEqual(pauseRes.ok, true, 'paused at the gate');

	// The in-flight read settles; the next loop iteration hits the pause gate.
	env.release();
	await flush();
	const st = await env.send({ type: 'getPauseState', videoId: 'v2' });
	assert.strictEqual(st.paused, true, 'the read loop is held at the gate');

	// Cancel: must release the pause wait and settle as canceled (not hang).
	let cancelRes = null;
	env.callMessage({ type: 'cancelDownload', videoId: 'v2' }, (r) => { cancelRes = r; });
	assert(cancelRes && cancelRes.ok === true, 'cancel acknowledged');
	await flush(50);
	assert(response && response.ok === false, 'the transfer settled (no hang)');
	assert.strictEqual(response.error, 'Download was canceled.');
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing was saved');
	console.log('7) cancel while paused  ->  released as a cancel, nothing saved  OK');
}

// 8) a paused chunk job can still be canceled: the result lands on the port
{
	const env = makeEnv();
	env.callMessage({
		type: 'downloadStart', jobId: 'j1', total: 8,
		mime: 'video/mp4', filename: 'c.mp4', videoId: 'v1',
	}, () => { });
	const port = env.openStreamPort('j1');
	port._onMessage({ type: 'chunk', data: new Uint8Array([1, 1, 1, 1]) });
	await flush();

	const pauseRes = await env.send({ type: 'pauseDownload', videoId: 'v1' });
	assert.strictEqual(pauseRes.ok, true, 'paused');
	port._onMessage({ type: 'chunk', data: new Uint8Array([2, 2, 2, 2]) }); // held

	let cancelRes = null;
	env.callMessage({ type: 'cancelDownload', videoId: 'v1' }, (r) => { cancelRes = r; });
	await flush();
	assert(cancelRes && cancelRes.ok === true, 'cancel acknowledged');
	const result = port.postMessages.find((m) => m && m.type !== 'chunk' && m.ok !== undefined);
	assert(result && result.ok === false, 'the job settles as canceled');
	assert.match(String(result.error), /canceled/i);
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing was saved');
	console.log('8) cancel a paused chunk job  ->  settles as canceled  OK');
}

console.log('\nall pause/resume tests passed');
