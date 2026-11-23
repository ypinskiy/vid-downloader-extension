/* Retry tests (background.js): a TRANSIENT network failure (a dropped
   connection, a timeout, a rate limit, a 5xx) is retried exactly ONCE
   before the strategy falls through or fails; a CANCEL and a HARD refusal
   (401/403/404/410) are never retried — a user stop must not be redone,
   and a 403 is not going to become a 200. The one retry is instant in
   these tests (sandbox __RETRY_DELAY_MS = 0).
   Run: node tools/test-retry.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
/* The retry delay is 0 in the sandbox, but the code adds up to 250 ms of
   jitter — give it a beat beyond that. */
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

const VIDEO = 'https://cdn.example.com/clip.mp4';
const MANIFEST = 'https://stream.example.com/master.m3u8';
const PLAYLIST = 'https://stream.example.com/playlist.m3u8';
const SEG0 = 'https://stream.example.com/seg0';
const SEG1 = 'https://stream.example.com/seg1';
const MASTER_TEXT = [
	'#EXTM3U',
	'#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
	'playlist.m3u8',
	'',
].join('\n');
const PLAYLIST_TEXT = '#EXTM3U\n#EXTINF:9.5,\nseg0\n#EXTINF:10,\nseg1\n#EXT-X-ENDLIST\n';

function makeBgEnv({ routes = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const msgListeners = [];
	const downloadCalls = [];
	const fetchCalls = [];
	const notificationCalls = [];
	const liveItems = new Map(); // downloads id -> { id, filename, error }

	const routeTable = new Map();
	if (routes) for (const [u, r] of routes) routeTable.set(String(u), r);

	function makeReader(chunks) {
		let i = 0;
		return {
			read: async () => (i < chunks.length
				? { done: false, value: chunks[i++] }
				: { done: true, value: undefined }),
			cancel: async () => { },
		};
	}
	function buildResp(spec) {
		const headers = spec.headers || {};
		const get = (n) => headers[String(n).toLowerCase()] || null;
		const body = spec.body ? new Uint8Array(spec.body) : new Uint8Array(0);
		const resp = {
			ok: spec.ok !== false && (spec.status || 200) < 400,
			status: spec.status || 200,
			headers: { get },
			text: async () => (spec.text != null ? spec.text : body.toString('utf8')),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		};
		if (spec.chunks) resp.body = { getReader: () => makeReader(spec.chunks) };
		return resp;
	}
	const fetchStub = async (url) => {
		fetchCalls.push(String(url));
		const route = routeTable.get(String(url));
		if (!route) throw new Error('no route for ' + url);
		if (typeof route.respond === 'function') return buildResp(route.respond());
		return buildResp(route);
	};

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
			onConnect: { addListener: () => { } },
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
			fetch: async (id) => ({
				id,
				filename: (liveItems.get(id) || {}).filename || 'video.mp4',
				state: { current: 'in progress' },
			}),
			update: async (id, props) => ({ id }),
		},
	};

	let savedBlob = null;
	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		__RETRY_DELAY_MS: 0, // instant retry (the jitter still adds <= 250 ms)
		__JOB_CONNECT_TIMEOUT_MS: 60000,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{
				createObjectURL: (b) => { savedBlob = b; return 'blob:fake'; },
				revokeObjectURL: () => { },
			},
		),
		Blob, atob, btoa,
		fetch: fetchStub,
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	const sender = { tab: { id: 42, url: 'https://example.com/page' }, frameId: 3 };
	return {
		sent,
		downloadCalls,
		fetchCalls,
		notificationCalls,
		get savedBlob() { return savedBlob; },
		setItem(id, props) { liveItems.set(id, { id, ...props }); },
		addRoute(url, spec) { routeTable.set(String(url), spec); },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
	};
}

const readBlobBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
const sameBytes = (a, b) => {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};

/* ================= direct downloads ================= */

// 1) a transient interrupt (NETWORK_EMPTY) is retried exactly once
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();
	assert.strictEqual(env.downloadCalls.length, 1, 'the first attempt is in flight');

	env.setItem(5, { filename: 'clip.mp4', error: 'NETWORK_EMPTY' });
	env.fireState(5, 'interrupted');
	await settle();
	assert.strictEqual(env.downloadCalls.length, 2, 'exactly ONE retry was made');

	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the retry succeeded');
	assert.strictEqual(response.id, 5);
	console.log('1) direct: NETWORK_EMPTY  ->  one retry, then complete  OK');
}

// 2) a 403 is a HARD refusal: exactly one attempt, a final error
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();

	env.setItem(5, { filename: 'x', error: 'SERVER_RETURNED_403_ERROR' });
	env.fireState(5, 'interrupted');
	await settle();
	assert(response && response.ok === false, 'the 403 is a final error');
	assert.match(response.error, /SERVER_RETURNED_403_ERROR/);
	assert.strictEqual(env.downloadCalls.length, 1, 'a hard refusal is never retried');
	console.log('2) direct: 403  ->  exactly one attempt, final error  OK');
}

// 3) a cancel is never retried
{
	const env = makeBgEnv();
	let response = null;
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await flush();

	env.fireState(5, 'canceled');
	await settle();
	assert(response && response.ok === false, 'a cancel is a final error');
	assert.match(response.error, /[Cc]anceled/);
	assert.strictEqual(env.downloadCalls.length, 1, 'a user stop is never redone');
	console.log('3) direct: canceled  ->  exactly one attempt  OK');
}

/* ================= background fetches ================= */

// 4) HTTP 503 is transient: one retry, then the transfer completes
{
	const env = makeBgEnv();
	let calls = 0;
	env.addRoute(VIDEO, {
		respond: () => {
			calls++;
			return calls === 1
				? { status: 503 }
				: { chunks: [new Uint8Array([1, 2]), new Uint8Array([3, 4])], headers: { 'content-type': 'video/mp4' } };
		},
	});
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await settle();
	assert.strictEqual(env.fetchCalls.length, 2, 'the 503 was retried once');
	assert.strictEqual(response, null, 'still saving');

	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the retry saved');
	assert.strictEqual(env.downloadCalls.length, 1, 'one save');
	assert(sameBytes(await readBlobBytes(env.savedBlob), new Uint8Array([1, 2, 3, 4])),
		'the retried transfer has the full body');
	console.log('4) bg fetch: HTTP 503  ->  one retry, then saved  OK');
}

// 5) HTTP 403 is final: exactly one fetch, an error
{
	const env = makeBgEnv();
	env.addRoute(VIDEO, { respond: () => ({ status: 403 }) });
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await settle();
	assert.strictEqual(env.fetchCalls.length, 1, 'a 403 is never retried');
	assert(response && response.ok === false, 'a final error');
	assert.match(response.error, /HTTP 403/);
	assert.strictEqual(env.downloadCalls.length, 0, 'nothing was saved');
	console.log('5) bg fetch: HTTP 403  ->  exactly one fetch  OK');
}

// 6) a transient failure is retried ONCE, not until it succeeds: two 503s
//    (attempt + retry) then the final error
{
	const env = makeBgEnv();
	env.addRoute(VIDEO, { respond: () => ({ status: 503 }) });
	let response = null;
	env.callMessage({ type: 'downloadViaBackground', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, (r) => { response = r; });
	await settle();
	assert.strictEqual(env.fetchCalls.length, 2, 'attempt + one retry, then it stops');
	assert(response && response.ok === false, 'the final failure is the retry failure');
	assert.match(response.error, /HTTP 503/);
	console.log('6) bg fetch: 503 twice  ->  retried exactly once  OK');
}

/* ================= streams ================= */

// 7) a failed manifest fetch (a network error) is retried once; the stream
//    then completes
{
	const env = makeBgEnv({
		routes: new Map([
			[MANIFEST, { text: MASTER_TEXT }],
			[PLAYLIST, { text: PLAYLIST_TEXT }],
			[SEG0, { body: new Uint8Array([1, 2, 3, 4]), headers: { 'content-type': 'video/mp4' } }],
			[SEG1, { body: new Uint8Array([5, 6]), headers: { 'content-type': 'video/mp4' } }],
		]),
	});
	let manifestCalls = 0;
	env.addRoute(MANIFEST, {
		respond: () => {
			manifestCalls++;
			if (manifestCalls === 1) throw new Error('Failed to fetch');
			return { text: MASTER_TEXT };
		},
	});
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MANIFEST, variant: 'auto',
		filename: 'clip.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });
	await settle();
	assert.deepStrictEqual(
		env.fetchCalls,
		[MANIFEST, MANIFEST, PLAYLIST, SEG0, SEG1],
		'the failed manifest fetch is retried once, then the stream runs');
	assert.strictEqual(response, null, 'still saving');

	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the retried stream saved');
	assert(sameBytes(await readBlobBytes(env.savedBlob), new Uint8Array([1, 2, 3, 4, 5, 6])),
		'the segments were concatenated');
	console.log('7) stream: failed manifest  ->  one retry, then saved  OK');
}

console.log('\nall retry tests passed');
