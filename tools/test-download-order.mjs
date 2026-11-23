/* Smoke test for the download strategy ordering in content/content.js:
   direct http(s) files must go through downloadDirect FIRST (instant
   initiation), with the in-page fetch and the background fetch kept as
   fallbacks in that order; blob:/data: URLs never touch downloadDirect.
   Run: node tools/test-download-order.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const CODE = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');
const MP4 = 'https://cdn.example.com/videos/12345.mp4';

const failFetch = async () => { throw new TypeError('Failed to fetch (CORS)'); };
const okBlobFetch = async () => ({
	ok: true,
	blob: async () => new Blob([new Uint8Array(3 * 1024 * 1024 + 1)], { type: 'video/mp4' }),
});
const directOk = { ok: true, id: 7 };
const bgOk = { ok: true, state: 'complete' };

function makeEnv({ directResult, pageFetch, backgroundResult, src }) {
	const calls = []; // chrome.runtime.sendMessage types, in order
	const onMessageListeners = [];

	const videoEl = {
		currentSrc: src,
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
				if (msg.type === 'videosChanged') return { ok: true }; // badge chatter, not a download attempt
				calls.push(msg.type);
				if (msg.type === 'downloadDirect') return directResult;
				if (msg.type === 'downloadViaBackground') return backgroundResult;
				if (msg.type === 'downloadStart') return { ok: true };
				throw new Error('unexpected runtime message: ' + msg.type);
			},
			// Fake "background": accepts the chunk stream and reports ok on done.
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
		// Short timers (the retry sleep, the 250 ms change debounce) fire for
		// real; long ones (the 5-minute thumbnail wait) never do — so a pending
		// thumb wait can't hold the process open for five minutes.
		setTimeout: (fn, ms) => (ms != null && ms > 1000) ? 0 : globalThis.setTimeout(fn, ms),
		clearTimeout: (id) => { if (id) globalThis.clearTimeout(id); },
		__RETRY_DELAY_MS: 0, // the one automatic retry is instant (jitter aside)
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		fetch: pageFetch,
	};
	vm.createContext(sandbox);
	vm.runInContext(CODE, sandbox);

	return {
		calls,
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

const download = async (env) => {
	const list = await env.send({ type: 'listVideos' });
	assert(list && list.ok && list.videos.length === 1, 'listVideos must return one video');
	return env.send({ type: 'downloadVideo', id: list.videos[0].id, filename: 'test.mp4' });
};

// 1) direct file, direct download succeeds -> downloadDirect first, nothing else
{
	const env = makeEnv({ directResult: directOk, pageFetch: failFetch, backgroundResult: bgOk, src: MP4 });
	const resp = await download(env);
	assert.strictEqual(resp.ok, true, 'download should succeed');
	assert.strictEqual(resp.source, 'direct');
	// videoDownloadState announces the start and the end to the popup
	// (so a popup that did not initiate the download still updates).
	assert.deepStrictEqual(env.calls,
		['videoDownloadState', 'downloadDirect', 'videoDownloadState'],
		'downloadDirect must be the only attempt, bookended by state announcements');
	console.log('1) direct URL, direct download works  ->  downloadDirect first  OK');
}

// 2) direct download fails, in-page fetch blocked (CORS) -> background fetch
{
	const env = makeEnv({
		directResult: { ok: false, error: 'SERVER_RETURNED_403_ERROR' },
		pageFetch: failFetch,
		backgroundResult: bgOk,
		src: MP4,
	});
	const resp = await download(env);
	assert.strictEqual(resp.ok, true, 'background fallback should succeed');
	assert.strictEqual(resp.source, 'background');
	assert.deepStrictEqual(env.calls,
		['videoDownloadState', 'downloadDirect', 'downloadViaBackground', 'videoDownloadState'],
		'fallback order must be: direct -> in-page (fetch throws) -> background');
	console.log('2) direct fails, in-page blocked  ->  background fetch fallback  OK');
}

// 3) everything fails -> error reports the direct failure AND the fallback failure
{
	const env = makeEnv({
		directResult: { ok: false, error: 'direct blocked' },
		pageFetch: failFetch,
		backgroundResult: { ok: false, error: 'bg blocked' },
		src: MP4,
	});
	const resp = await download(env);
	assert.strictEqual(resp.ok, false, 'all attempts failed');
	assert.match(resp.error, /direct blocked/, 'error should carry the direct-download failure');
	assert.match(resp.error, /bg blocked/, 'error should carry the last fallback failure');
	// The final failure also asks the background for a user notification
	// (downloadFailedNotify), so a closed popup cannot hide it.
	assert.deepStrictEqual(env.calls,
		['videoDownloadState', 'downloadDirect', 'downloadViaBackground', 'videoDownloadState', 'downloadFailedNotify'],
		'state announcements bookend the attempts, and the final failure is notified');
	console.log('3) all paths fail  ->  error mentions both attempts  OK');
}

// 4) blob: URL -> in-page fetch path only, downloadDirect never touched
{
	const env = makeEnv({
		directResult: directOk,
		pageFetch: okBlobFetch,
		backgroundResult: bgOk,
		src: 'blob:https://example.com/xyz',
	});
	const resp = await download(env);
	assert.strictEqual(resp.ok, true, 'blob download should succeed');
	assert.strictEqual(resp.source, 'blob');
	assert.deepStrictEqual(env.calls,
		['videoDownloadState', 'downloadStart', 'videoDownloadState'],
		'blob path ships through the chunk port, bookended by state announcements');
	assert(!env.calls.includes('downloadDirect'), 'blob: URLs must never use downloadDirect');
	console.log('4) blob: URL  ->  chunk path, never downloadDirect  OK');
}

console.log('\nall download-ordering tests passed');
