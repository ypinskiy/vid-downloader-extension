/* Notification action-button tests (background.js): a COMPLETED download
   that has a downloads id gets two action buttons — "Open file"
   (chrome.downloads.open) and "Show in folder" (chrome.downloads.show).
   Button 1 opens the file (falling back to the folder when open fails),
   button 2 reveals it in its folder, and the notification clears itself
   either way. A FAILURE notice has nothing to open, so it carries no
   buttons; and with the "notify on complete" setting off, a completion is
   not notified at all.
   Run: node tools/test-notif-actions.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

const VIDEO = 'https://cdn.example.com/clip.mp4';

function makeBgEnv({ settings = {}, notifGranted = true, openThrows = null } = {}) {
	const sent = [];
	const changeListeners = [];
	const msgListeners = [];
	const downloadCalls = [];
	const openCalls = [];
	const showCalls = [];
	const clearCalls = [];
	const buttonListeners = [];
	const notificationCalls = [];
	const liveItems = new Map();
	const fetchCalls = [];
	const routeTable = new Map();
	function buildResp(spec) {
		const headers = spec.headers || {};
		const get = (n) => headers[String(n).toLowerCase()] || null;
		return {
			ok: spec.ok !== false && (spec.status || 200) < 400,
			status: spec.status || 200,
			headers: { get },
			text: async () => '',
			arrayBuffer: async () => new Uint8Array(0).buffer,
		};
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
				return !(d && d.permissions && d.permissions.includes('notifications')) || notifGranted;
			},
			request: async () => true,
		},
		notifications: {
			create: async (id, options) => { notificationCalls.push({ id, options }); return id; },
			clear: (id) => { clearCalls.push(id); return Promise.resolve(); },
			onButtonClicked: { addListener: (fn) => buttonListeners.push(fn) },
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
			cancel: async () => { },
			show: async (id) => { showCalls.push(id); },
			open: async (id) => {
				openCalls.push(id);
				if (openThrows) throw new Error(openThrows);
			},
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

	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		__RETRY_DELAY_MS: 0,
		__JOB_CONNECT_TIMEOUT_MS: 60000,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{ createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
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
		addRoute(url, spec) { routeTable.set(String(url), spec); },
		openCalls,
		showCalls,
		clearCalls,
		notificationCalls,
		setItem(id, props) { liveItems.set(id, { id, ...props }); },
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		fireButton(notificationId, buttonIndex) {
			for (const fn of buttonListeners) fn(notificationId, buttonIndex);
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
	};
}

/* Start a direct download that completes; returns the env + notice. */
async function completedDownload(env) {
	env.setItem(5, { filename: 'clip.mp4' });
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, () => { });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	const notice = env.notificationCalls.find((n) => n.options.title === 'Download complete');
	assert(notice, 'a completion notice was raised');
	return notice;
}

// 1) a completed download notifies with the two action buttons
{
	const env = makeBgEnv({ settings: { notifyOnComplete: true } });
	const notice = await completedDownload(env);
	assert.strictEqual(env.notificationCalls.length, 1, 'one notice');
	assert.strictEqual(notice.options.message, 'clip.mp4', 'the saved filename');
	assert.strictEqual(notice.options.buttons.length, 2, 'two action buttons');
	assert.strictEqual(notice.options.buttons[0].title, 'Open file');
	assert.strictEqual(notice.options.buttons[1].title, 'Show in folder');
	console.log('1) completion  ->  "Open file" + "Show in folder" buttons  OK');
}

// 2) button 1 ("Open file") opens the file, then clears the notice
{
	const env = makeBgEnv({ settings: { notifyOnComplete: true } });
	const notice = await completedDownload(env);
	env.fireButton(notice.id, 0);
	await flush();
	assert.deepStrictEqual(env.openCalls, [5], 'downloads.open with the download id');
	assert.strictEqual(env.showCalls.length, 0, 'open does not also show');
	assert.deepStrictEqual(env.clearCalls, [notice.id], 'the notice cleared itself');
	console.log('2) button 1  ->  open the file, clear the notice  OK');
}

// 3) button 2 ("Show in folder") reveals the file, then clears the notice
{
	const env = makeBgEnv({ settings: { notifyOnComplete: true } });
	const notice = await completedDownload(env);
	env.fireButton(notice.id, 1);
	await flush();
	assert.deepStrictEqual(env.showCalls, [5], 'downloads.show with the download id');
	assert.strictEqual(env.openCalls.length, 0, 'show does not also open');
	assert.deepStrictEqual(env.clearCalls, [notice.id], 'the notice cleared itself');
	console.log('3) button 2  ->  show in folder, clear the notice  OK');
}

// 4) "Open file" that fails (the file is gone) falls back to the folder
{
	const env = makeBgEnv({
		settings: { notifyOnComplete: true },
		openThrows: 'no such file',
	});
	const notice = await completedDownload(env);
	env.fireButton(notice.id, 0);
	await flush();
	assert.deepStrictEqual(env.openCalls, [5], 'it tried to open first');
	assert.deepStrictEqual(env.showCalls, [5], 'and fell back to showing the folder');
	assert.deepStrictEqual(env.clearCalls, [notice.id], 'the notice cleared itself');
	console.log('4) open fails  ->  falls back to show-in-folder  OK');
}

// 5) a FINAL failure (all paths exhausted, the background fetch gave up on a
//    403) notifies WITHOUT buttons (nothing to open); a button click on such
//    a notice just dismisses it
{
	const env = makeBgEnv({ settings: { notifyOnComplete: true } });
	env.addRoute(VIDEO, { respond: () => ({ status: 403 }) });
	env.callMessage({ type: 'downloadViaBackground', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, () => { });
	await settle();

	const notice = env.notificationCalls.find((n) => n.options.title === 'Download failed');
	assert(notice, 'the failure is notified (a closed popup would hide it)');
	assert.match(notice.options.message, /HTTP 403/, 'the notice explains the 403');
	assert.strictEqual(notice.options.buttons, undefined, 'a failure carries no action buttons');

	env.fireButton(notice.id, 0);
	await flush();
	assert.strictEqual(env.openCalls.length, 0, 'nothing was opened');
	assert.strictEqual(env.showCalls.length, 0, 'nothing was revealed');
	assert.deepStrictEqual(env.clearCalls, [notice.id], 'the notice still clears');
	console.log('5) final failure  ->  no buttons; a click just dismisses  OK');
}

// 6) "notify on complete" off: a completion is NOT notified
//    (failures still would be — that gate is only for the done notice)
{
	const env = makeBgEnv(); // notifyOnComplete defaults to false
	env.setItem(5, { filename: 'clip.mp4' });
	env.callMessage({ type: 'downloadDirect', url: VIDEO, filename: 'clip.mp4', videoId: 'v1' }, () => { });
	await flush();
	env.fireState(5, 'complete');
	await flush();
	assert.strictEqual(env.notificationCalls.length, 0, 'no completion notice when the setting is off');
	console.log('6) notify off  ->  no completion notice  OK');
}

console.log('\nall notification-action tests passed');
