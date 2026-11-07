/* Smoke test for background.js's downloadDirect handler (primary path for
   direct files): it must NOT respond until the download settles, must
   report interrupted/canceled downloads as errors (so the content script
   can fall back), and must enforce the requested filename only once the
   download is complete (when the server's name is final).
   Run: node tools/test-direct-download.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const CODE = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));

function makeBgEnv({ itemFilename, itemError }) {
	const calls = []; // chrome.downloads.* calls, in order
	const changeListeners = [];
	const msgListeners = [];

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
			sendMessage: async () => { throw new Error('no receiver'); },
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
			download: async (opts) => { calls.push(['download', opts]); return 5; },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			search: async ({ id }) => [{ id, filename: itemFilename, error: itemError || undefined }],
			fetch: async (id) => { calls.push(['fetch', id]); return { id, filename: itemFilename }; },
			update: async (id, props) => { calls.push(['update', id, props]); return { id }; },
		},
	};

	const sandbox = {
		chrome,
		console,
		setTimeout, clearTimeout,
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		Blob, atob, btoa,
	};
	vm.createContext(sandbox);
	vm.runInContext(CODE, sandbox);

	return {
		calls,
		callMessage(msg, onResponse) {
			for (const fn of msgListeners) fn(msg, {}, onResponse);
		},
		fireState(id, state) {
			for (const fn of changeListeners) fn({ id, state: { current: state } });
		},
	};
}

const WANTED = 'my video.mp4';
const MSG = { type: 'downloadDirect', url: 'https://cdn.example.com/videos/12345.mp4', filename: WANTED };

// 1) completes -> responds ok only AFTER the state event; filename enforced after settle
{
	const env = makeBgEnv({ itemFilename: 'server-forced.mp4' });
	let response = null;
	env.callMessage(MSG, (r) => { response = r; });
	await tick(); // download() resolves, waitDownloadState registers
	assert.strictEqual(response, null, 'must NOT respond before the download settles');

	env.fireState(5, 'complete');
	await tick();
	assert(response && response.ok === true, 'must respond ok after completion');
	assert.strictEqual(response.id, 5);
	assert(env.calls.some((c) => c[0] === 'fetch'), 'should inspect the settled download item');
	assert(env.calls.some((c) => c[0] === 'update' && c[2].filename === WANTED),
		'should rename the server-forced name back to the requested one');
	console.log('1) complete  ->  waits, then enforces filename  OK');
}

// 2) interrupted -> error (so the content script can fall back); no rename
{
	const env = makeBgEnv({ itemFilename: 'x.mp4', itemError: 'SERVER_RETURNED_403_ERROR' });
	let response = null;
	env.callMessage(MSG, (r) => { response = r; });
	await tick();

	env.fireState(5, 'interrupted');
	await tick();
	assert(response && response.ok === false, 'interrupted must be an error response');
	assert.match(response.error, /SERVER_RETURNED_403_ERROR/);
	assert(!env.calls.some((c) => c[0] === 'update'), 'no filename enforcement on interruption');
	console.log('2) interrupted  ->  error with the server reason  OK');
}

// 3) canceled -> error
{
	const env = makeBgEnv({ itemFilename: 'x.mp4' });
	let response = null;
	env.callMessage(MSG, (r) => { response = r; });
	await tick();

	env.fireState(5, 'canceled');
	await tick();
	assert(response && response.ok === false, 'canceled must be an error response');
	assert.match(response.error, /[Cc]anceled/);
	console.log('3) canceled  ->  error  OK');
}

console.log('\nall direct-download tests passed');
