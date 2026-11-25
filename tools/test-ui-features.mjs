/* Smoke tests for the five new UI features:
   - background: the uiMode setting switches the action between the
     toolbar popup (default) and the side panel (setPopup + onClicked
     opens the panel); a settings change applies immediately;
   - background: the right-click context menu items are created, and a
     click relays contextMenuDownload (audioOnly flag) to the tab's
     frames; a real error (e.g. blocked site) is notified, "no-mark"
     answers are not;
   - content: the right-click mark is set by the contextmenu listener,
     consumed by contextMenuDownload, and the download runs through the
     normal path with the SHARED naming rules (video -> .mp4 name,
     audio -> .wav name);
   - content: richer metadata — hasAudio (true/false/null), the MSE
     mimeTypes (codec badge data) and the page-level DRM flag ride the
     list snapshot;
   - content: live mode pushes a videoLiveAdded snapshot for every NEW
     video (hidden ones are skipped, off = no push);
   - popup: the speed/ETA readout above the progress bar, the live row
     appended without re-render (dedup included), the richer badges
     (codec, audio, DRM), and no audio options offered for
     no-audio videos;
   - options: uiMode / liveMode load, save, and normalize.
   Run: node tools/test-ui-features.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* deepStrictEqual compares prototypes: objects created inside the vm
   realm have a different Object.prototype than this file's literals, so
   for plain data compare through a JSON round-trip (host-realm objects). */
const same = (a, b, msg) =>
	assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), msg);

const MP4 = 'https://cdn.example.com/videos/12345.mp4';
const BLOB = 'blob:http://example.com/ms1';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const CS = readFileSync(new URL('../content/content.js', import.meta.url), 'utf8');
const POPUP = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
const OPT = readFileSync(new URL('../options/options.js', import.meta.url), 'utf8');
/* Both the popup and the content script expect the shared filename
   rules (popup.html / the manifest load them first) — the sandboxes
   must too. */
const NAMING = readFileSync(new URL('../shared/naming.js', import.meta.url), 'utf8');

/* ================= background: uiMode (popup <-> side panel) ================= */

function makeBgUiEnv({ settings = {} } = {}) {
	const setPopupCalls = [];
	const sidePanelOpens = [];
	const clickListeners = [];
	const changeListeners = [];
	let storedSettings = { ...settings };

	const chrome = {
		alarms: { create: () => { }, clear: () => { }, onAlarm: { addListener: () => { } } },
		action: {
			setIcon: async () => { }, setBadgeBackgroundColor: async () => { }, setBadgeText: async () => { },
			setPopup: (d) => { setPopupCalls.push(d); },
			onClicked: { addListener: (fn) => clickListeners.push(fn) },
		},
		sidePanel: { open: (d) => { sidePanelOpens.push(d); } },
		runtime: {
			onInstalled: { addListener: () => { } },
			onMessage: { addListener: () => { } },
			onConnect: { addListener: () => { } },
			sendMessage: async () => { throw new Error('no receiver'); },
		},
		tabs: {
			get: async () => { throw new Error('no tab'); },
			onUpdated: { addListener: () => { } },
			onRemoved: { addListener: () => { } },
			query: async () => [{ id: 42, url: 'https://example.com/' }],
		},
		webNavigation: { onCommitted: { addListener: () => { } } },
		permissions: { contains: async () => true, request: async () => true },
		storage: {
			local: { get: async () => ({ settings: storedSettings }), set: async () => { } },
			onChanged: { addListener: (fn) => changeListeners.push(fn) },
		},
	};
	const sandbox = {
		chrome, console, Date, setTimeout, clearTimeout,
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		Blob, atob, btoa,
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	return {
		setPopupCalls, sidePanelOpens, clickListeners,
		// Real chrome: set -> onChanged -> the next get() returns the new
		// value (applyUiMode re-reads the settings on the change).
		fireChange(newValue) {
			storedSettings = { ...storedSettings, ...newValue };
			for (const fn of changeListeners) fn({ settings: { newValue } }, 'local');
		},
		fireClick(tab) { for (const fn of clickListeners) fn(tab); },
	};
}

// A1) default settings -> popup mode (the action keeps its popup)
{
	const env = makeBgUiEnv();
	await flush();
	same(env.setPopupCalls, [{ popup: 'popup/popup.html' }]);
	console.log('A1) uiMode default    ->  popup mode (setPopup with the popup page)  OK');
}

// A2) uiMode: sidePanel -> the popup is removed (icon click routes to onClicked)
{
	const env = makeBgUiEnv({ settings: { uiMode: 'sidePanel' } });
	await flush();
	same(env.setPopupCalls, [{ popup: null }]);
	console.log('A2) uiMode sidePanel  ->  popup removed (setPopup null)  OK');
}

// A3) with no popup set, an icon click opens the side panel for that tab
{
	const env = makeBgUiEnv({ settings: { uiMode: 'sidePanel' } });
	await flush();
	assert.strictEqual(env.clickListeners.length, 1, 'onClicked listener registered');
	env.fireClick({ id: 42 });
	await flush();
	same(env.sidePanelOpens, [{ tabId: 42 }]);
	console.log('A3) icon click (no popup)  ->  side panel opens for the tab  OK');
}

// A4) switching the setting at runtime applies immediately (no reload)
{
	const env = makeBgUiEnv();
	await flush();
	env.fireChange({ uiMode: 'sidePanel' });
	await flush();
	assert.strictEqual(env.setPopupCalls.length, 2, 're-applied on change');
	same(env.setPopupCalls[1], { popup: null });
	env.fireChange({ uiMode: 'popup' });
	await flush();
	same(env.setPopupCalls[2], { popup: 'popup/popup.html' });
	console.log('A4) settings change  ->  uiMode applied immediately, both directions  OK');
}

/* ================= background: right-click context menu ================= */

function makeBgMenuEnv({ responses = {} } = {}) {
	const menuCalls = [];
	const tabSent = [];
	const notifications = [];
	const clickListeners = [];

	const chrome = {
		alarms: { create: () => { }, clear: () => { }, onAlarm: { addListener: () => { } } },
		action: {
			setIcon: async () => { }, setBadgeBackgroundColor: async () => { }, setBadgeText: async () => { },
		},
		contextMenus: {
			removeAll: (cb) => { menuCalls.push(['removeAll']); if (cb) cb(); },
			create: (d) => { menuCalls.push(['create', d]); return d.id; },
			onClicked: { addListener: (fn) => clickListeners.push(fn) },
		},
		runtime: {
			onInstalled: { addListener: () => { } },
			onMessage: { addListener: () => { } },
			onConnect: { addListener: () => { } },
			sendMessage: async () => { throw new Error('no receiver'); },
		},
		tabs: {
			get: async () => { throw new Error('no tab'); },
			onUpdated: { addListener: () => { } },
			onRemoved: { addListener: () => { } },
			query: async () => [{ id: 42, url: 'https://example.com/' }],
			sendMessage: async (tabId, msg, opts) => {
				tabSent.push({ msg, frameId: opts && opts.frameId });
				return (opts && responses[opts.frameId]) || { ok: false, error: 'no-mark' };
			},
		},
		webNavigation: {
			onCommitted: { addListener: () => { } },
			getAllFrames: async () => [{ frameId: 0 }, { frameId: 7 }],
		},
		permissions: { contains: async () => true, request: async () => true },
		notifications: { create: async (id, o) => { notifications.push(o); return id; } },
		storage: {
			local: { get: async () => ({ settings: {} }), set: async () => { } },
			onChanged: { addListener: () => { } },
		},
	};
	const sandbox = {
		chrome, console, Date, setTimeout, clearTimeout,
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		Blob, atob, btoa,
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	return {
		menuCalls, tabSent, notifications,
		fireMenuClick(menuItemId) { for (const fn of clickListeners) fn({ menuItemId }, { id: 42, url: 'https://example.com/' }); },
	};
}

// B1) the two items exist, scoped to <video> elements
{
	const env = makeBgMenuEnv();
	await flush();
	const created = env.menuCalls.filter((c) => c[0] === 'create').map((c) => c[1]);
	assert.strictEqual(created.length, 2, 'both items created');
	const dl = created.find((c) => c.id === 'pvd-download');
	const au = created.find((c) => c.id === 'pvd-audio');
	same(dl, { id: 'pvd-download', title: 'Download video', contexts: ['video'] });
	same(au, { id: 'pvd-audio', title: 'Save as audio only', contexts: ['video'] });
	console.log('B1) context menu  ->  "Download video" + "Save as audio only" on videos  OK');
}

// B2) a click is relayed to every frame of the tab, with the right flag
{
	const env = makeBgMenuEnv({ responses: { 0: { ok: true }, 7: { ok: false, error: 'no-mark' } } });
	await flush();
	env.fireMenuClick('pvd-download');
	await flush();
	assert.strictEqual(env.tabSent.length, 2, 'both frames asked');
	for (const s of env.tabSent) {
		assert.strictEqual(s.msg.type, 'contextMenuDownload');
		assert.strictEqual(s.msg.audioOnly, false);
	}
	assert.deepStrictEqual(env.tabSent.map((s) => s.frameId).sort((a, b) => a - b), [0, 7]);
	assert.strictEqual(env.notifications.length, 0, 'a success needs no notice');
	console.log('B2) menu click  ->  broadcast to all frames, audioOnly=false, success silent  OK');
}

// B3) "Save as audio only" carries audioOnly=true
{
	const env = makeBgMenuEnv({ responses: { 0: { ok: true } } });
	await flush();
	env.fireMenuClick('pvd-audio');
	await flush();
	assert.strictEqual(env.tabSent[0].msg.audioOnly, true);
	console.log('B3) "Save as audio only"  ->  audioOnly=true relayed  OK');
}

// B4) no frame handled it and one gave a real error (blocked site) -> notify
{
	const env = makeBgMenuEnv({
		responses: {
			0: { ok: false, error: 'The extension is disabled on this site.' },
			7: { ok: false, error: 'no-mark' },
		},
	});
	await flush();
	env.fireMenuClick('pvd-download');
	await flush();
	assert.strictEqual(env.notifications.length, 1, 'the real error is surfaced');
	assert.strictEqual(env.notifications[0].title, 'Download failed');
	assert.match(env.notifications[0].message, /disabled on this site/);
	console.log('B4) blocked-site error  ->  failure notification (no-mark ignored)  OK');
}

/* ================= content: right-click mark + shared naming ================= */

function makeContentMenuEnv({ settings = null } = {}) {
	const sent = [];
	const onMessageListeners = [];
	const docListeners = {};

	const videoEl = {
		nodeType: 1,
		tagName: 'VIDEO',
		parentElement: null,
		currentSrc: MP4,
		src: MP4,
		duration: NaN,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		getAttribute: () => null,
		closest: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 320, height: 180 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	};
	const document = {
		documentElement: {},
		contains: () => true,
		querySelector: () => null,
		querySelectorAll: (sel) => (sel === 'video' ? [videoEl] : []),
		addEventListener: (t, fn) => { docListeners[t] = fn; },
	};
	const chrome = {
		runtime: {
			onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
			sendMessage: async (msg) => {
				sent.push(msg);
				if (msg.type === 'downloadDirect') return { ok: true };
				if (msg.type === 'downloadViaBackground') return { ok: true, filename: msg.filename };
				return { ok: true };
			},
		},
		// The tab context for the shared naming rules ({host}/tab title).
		tabs: { query: async () => [{ id: 1, url: 'https://page.example.com/watch', title: 'Watch page' }] },
		storage: {
			local: { get: async () => ({ settings }) },
			onChanged: { addListener: () => { } },
		},
	};
	const sandboxWindow = {
		addEventListener: () => { },
		removeEventListener: () => { },
	};
	const sandbox = {
		window: sandboxWindow,
		document, chrome,
		MutationObserver: class { observe() { } disconnect() { } },
		console, Date,
		setTimeout: () => 0, clearTimeout: () => { },
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		location: { hostname: 'page.example.com', href: 'https://page.example.com/watch' },
	};
	vm.createContext(sandbox);
	vm.runInContext(NAMING, sandbox);
	vm.runInContext(CS, sandbox);

	return {
		sent, videoEl,
		rightClick(target) { docListeners['contextmenu']({ target }); },
		send(msg) {
			return new Promise((resolve) => {
				let settled = false;
				const respond = (r) => { if (!settled) { settled = true; resolve(r); } };
				for (const fn of onMessageListeners) {
					if (fn(msg, {}, respond) === true) return; // async: respond() settles
				}
				setTimeout(() => respond(undefined), 0);
			});
		},
	};
}

// C1) no right-click happened in this frame -> "no-mark"
{
	const env = makeContentMenuEnv();
	const resp = await env.send({ type: 'contextMenuDownload', audioOnly: false });
	same(resp, { ok: false, error: 'no-mark' });
	assert(!env.sent.some((m) => m.type === 'downloadDirect'), 'no download started');
	console.log('C1) context menu, no mark  ->  ignored by this frame  OK');
}

// C2) right-click then "Download video": the shared rules name the file
{
	const env = makeContentMenuEnv();
	env.rightClick(env.videoEl);
	const resp = await env.send({ type: 'contextMenuDownload', audioOnly: false });
	assert.strictEqual(resp.ok, true, `download ran (${JSON.stringify(resp)})`);
	const dd = env.sent.find((m) => m.type === 'downloadDirect');
	assert.ok(dd, 'the browser-direct path was used for the http file');
	assert.strictEqual(dd.filename, '12345.mp4', 'named by the shared rules (source file name)');
	console.log('C2) right-click + Download  ->  shared naming, normal download path  OK');
}

// C3) the mark is consumed: a second click in this frame does nothing
{
	const env = makeContentMenuEnv();
	env.rightClick(env.videoEl);
	await env.send({ type: 'contextMenuDownload', audioOnly: false });
	const resp = await env.send({ type: 'contextMenuDownload', audioOnly: false });
	same(resp, { ok: false, error: 'no-mark' });
	assert.strictEqual(env.sent.filter((m) => m.type === 'downloadDirect').length, 1, 'one download only');
	console.log('C3) mark consumed  ->  no double download  OK');
}

// C4) "Save as audio only": the audio name + the audio path (no direct)
{
	const env = makeContentMenuEnv();
	env.rightClick(env.videoEl);
	const resp = await env.send({ type: 'contextMenuDownload', audioOnly: true });
	assert.strictEqual(resp.ok, true, `audio download ran (${JSON.stringify(resp)})`);
	assert(!env.sent.some((m) => m.type === 'downloadDirect'), 'direct path would save the video as-is');
	const bg = env.sent.find((m) => m.type === 'downloadViaBackground');
	assert.ok(bg, 'the bytes were shipped for audio decoding');
	assert.strictEqual(bg.audioOnly, true);
	assert.strictEqual(bg.filename, '12345.wav', 'the audio format extension is applied');
	console.log('C4) right-click + audio  ->  .wav name, audio-decode path  OK');
}

/* ================= content: richer metadata (audio / codecs / DRM) ================= */

function makeMetaEnv({ video = {} } = {}) {
	const sent = [];
	const onMessageListeners = [];
	const windowListeners = {};

	const videoEl = Object.assign({
		tagName: 'VIDEO',
		parentElement: null,
		currentSrc: MP4,
		src: MP4,
		duration: NaN,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		getAttribute: () => null,
		closest: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => ({ top: 0, left: 0, width: 320, height: 180 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	}, video);
	const document = {
		documentElement: {},
		contains: () => true,
		querySelector: () => null,
		querySelectorAll: (sel) => (sel === 'video' ? [videoEl] : []),
	};
	const chrome = {
		runtime: {
			onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return { ok: true }; },
		},
		storage: {
			local: { get: async () => ({ settings: null }) },
			onChanged: { addListener: () => { } },
		},
	};
	const sandboxWindow = {
		addEventListener: (t, fn) => { (windowListeners[t] = windowListeners[t] || []).push(fn); },
		removeEventListener: () => { },
	};
	const sandbox = {
		window: sandboxWindow,
		document, chrome,
		MutationObserver: class { observe() { } disconnect() { } },
		console, Date,
		setTimeout: () => 0, clearTimeout: () => { },
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		location: { hostname: 'page.example.com', href: 'https://page.example.com/' },
	};
	vm.createContext(sandbox);
	vm.runInContext(NAMING, sandbox);
	vm.runInContext(CS, sandbox);

	return {
		sent,
		postHook(data) { for (const fn of windowListeners['message']) fn({ source: sandboxWindow, data }); },
		list() {
			return new Promise((resolve) => {
				let settled = false;
				const respond = (r) => { if (!settled) { settled = true; resolve(r); } };
				for (const fn of onMessageListeners) {
					if (fn({ type: 'listVideos' }, {}, respond) === true) return;
				}
				setTimeout(() => respond(undefined), 0);
			});
		},
	};
}

// D1) direct file WITH an audio track (metadata loaded) -> hasAudio true
{
	const env = makeMetaEnv({ video: { readyState: 1, audioTracks: [{}] } });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].hasAudio, true);
	console.log('D1) hasAudio  ->  true when audioTracks exist after metadata  OK');
}

// D2) direct file WITHOUT an audio track -> hasAudio false
{
	const env = makeMetaEnv({ video: { readyState: 1, audioTracks: [] } });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].hasAudio, false);
	console.log('D2) hasAudio  ->  false for a silent file  OK');
}

// D3) no metadata yet -> unknown (null), not a false negative
{
	const env = makeMetaEnv({ video: { readyState: 0, audioTracks: [] } });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].hasAudio, null);
	console.log('D3) hasAudio  ->  null (unknown) before metadata loads  OK');
}

// D4) MSE video: the SourceBuffer types ride along (codec + audio info)
{
	const env = makeMetaEnv({ video: { currentSrc: BLOB, src: BLOB } });
	env.postHook({ __pv: '__pageVideoGrabber', type: 'mse-type', blobUrl: BLOB, mimeType: 'video/mp4;codecs=avc1.4d401f' });
	env.postHook({ __pv: '__pageVideoGrabber', type: 'mse-type', blobUrl: BLOB, mimeType: 'audio/mp4;codecs=mp4a.40.2' });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].hasAudio, true, 'an audio/* buffer means audio');
	assert.strictEqual(resp.videos[0].mimeTypes.length, 2, 'both buffer types recorded');
	assert.match(resp.videos[0].mimeTypes[0], /avc1/);
	assert.match(resp.videos[0].mimeTypes[1], /mp4a/);
	console.log('D4) MSE types  ->  recorded per buffer, hasAudio from them  OK');
}

// D5) direct file on a browser WITHOUT the audioTracks API (Chrome):
//     the answer is "unknown", never a false "no audio"
{
	const env = makeMetaEnv({ video: { readyState: 1 } });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].hasAudio, null);
	console.log('D5) hasAudio  ->  null (unknown) when the audioTracks API is missing  OK');
}

// D6) the page requested a key system -> every row carries the DRM flag
{
	const env = makeMetaEnv();
	env.postHook({ __pv: '__pageVideoGrabber', type: 'drm-detected', keySystem: 'com.example.drm' });
	const resp = await env.list();
	assert.strictEqual(resp.videos[0].drm, true);
	console.log('D6) DRM  ->  page-level flag set from the EME hook  OK');
}

/* ================= content: live mode (push new videos) ================= */

function makeLiveEnv({ settings = null, hidden = false } = {}) {
	const sent = [];
	const changeListeners = [];
	const onMessageListeners = [];

	const mkVideo = () => ({
		tagName: 'VIDEO',
		parentElement: null,
		currentSrc: MP4,
		src: MP4,
		duration: NaN,
		readyState: 0,
		videoWidth: 0,
		videoHeight: 0,
		getAttribute: () => null,
		closest: () => null,
		querySelector: () => null,
		getBoundingClientRect: () => (hidden ? { top: 0, left: 0, width: 0, height: 0 } : { top: 0, left: 0, width: 320, height: 180 }),
		addEventListener: () => { },
		removeEventListener: () => { },
	});
	const vids = [mkVideo()];
	const document = {
		documentElement: {},
		contains: () => true,
		querySelector: () => null,
		querySelectorAll: (sel) => (sel === 'video' ? vids : []),
	};
	const chrome = {
		runtime: {
			onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return { ok: true }; },
		},
		storage: {
			local: { get: async () => ({ settings }) },
			onChanged: { addListener: (fn) => changeListeners.push(fn) },
		},
	};
	const sandboxWindow = { addEventListener: () => { }, removeEventListener: () => { } };
	const sandbox = {
		window: sandboxWindow,
		document, chrome,
		MutationObserver: class { observe() { } disconnect() { } },
		console, Date,
		setTimeout, clearTimeout, // real: the notifyChange debounce must elapse
		crypto, CSS: { escape: (s) => s }, URL, Blob, atob, btoa,
		location: { hostname: 'page.example.com', href: 'https://page.example.com/' },
	};
	vm.createContext(sandbox);
	vm.runInContext(NAMING, sandbox);
	vm.runInContext(CS, sandbox);

	return {
		sent,
		addVideo() { vids.push(mkVideo()); },
		fireSettings(newValue) { for (const fn of changeListeners) fn({ settings: { newValue } }, 'local'); },
	};
}

const SETTLE = 380; // the 250 ms notifyChange debounce + margin

// E1) live mode on: a newly added video is pushed as a full row snapshot
{
	const env = makeLiveEnv({ settings: { liveMode: true } });
	await sleep(SETTLE); // initial notifyChange: records the baseline, pushes nothing
	assert(!env.sent.some((m) => m.type === 'videoLiveAdded'), 'first pass pushes nothing');

	env.addVideo();
	env.fireSettings({ liveMode: true }); // settings change -> refresh + notify
	await sleep(SETTLE);

	const adds = env.sent.filter((m) => m.type === 'videoLiveAdded');
	assert.strictEqual(adds.length, 1, 'exactly one push for the new video');
	assert.strictEqual(adds[0].video.id, 'v2');
	assert.strictEqual(adds[0].video.title, 'Video 2');
	assert.ok(adds[0].video.status, 'the snapshot carries the row status');
	console.log('E1) live mode  ->  new video pushed as a row snapshot  OK');
}

// E2) live mode off: new videos are NOT pushed (the initial list has them)
{
	const env = makeLiveEnv({ settings: { liveMode: false } });
	await sleep(SETTLE);
	env.addVideo();
	env.fireSettings({ liveMode: false });
	await sleep(SETTLE);
	assert(!env.sent.some((m) => m.type === 'videoLiveAdded'));
	console.log('E2) live mode off  ->  no pushes  OK');
}

// E3) hidden players are not pushed (the popup would hide them anyway)
{
	const env = makeLiveEnv({ settings: { liveMode: true, hideHidden: true }, hidden: true });
	await sleep(SETTLE);
	env.addVideo();
	env.fireSettings({ liveMode: true, hideHidden: true });
	await sleep(SETTLE);
	assert(!env.sent.some((m) => m.type === 'videoLiveAdded'), 'zero-size players are skipped');
	console.log('E3) live mode  ->  hidden (zero-size) videos are not pushed  OK');
}

/* ================= popup: speed/ETA, live rows, badges, no-audio ================= */

/* DOM stub: the same minimal element model the other popup tests use,
   extended with attribute selectors — the popup matches rows by
   [data-frame-id] / [data-vid-id]. */
function makeEl(tag) {
	const el = {
		tagName: String(tag).toUpperCase(),
		id: '',
		children: [],
		listeners: {},
		style: {},
		hidden: false,
		disabled: false,
		checked: false,
		value: '',
		textContent: '',
		title: '',
		type: '',
		className: '',
		dataset: {},
		parentElement: null,
		appendChild(c) { el.children.push(c); c.parentElement = el; return c; },
		append(...cs) { for (const c of cs) el.appendChild(c); },
		addEventListener(t, fn) { el.listeners[t] = fn; },
		querySelector(sel) { return query(el, sel); },
		querySelectorAll(sel) { return walk(el).filter((c) => simpleMatches(c, sel)); },
		classList: {
			add(c) { setCls(el, true, c); },
			remove(...cs) { cs.forEach((c) => setCls(el, false, c)); },
			contains(c) { return clsOf(el).includes(c); },
		},
	};
	Object.defineProperty(el, 'innerHTML', {
		get: () => el._innerHTML || '',
		set: (v) => { el._innerHTML = v; if (v === '') el.children.length = 0; },
	});
	return el;
}
const clsOf = (el) => (el.className || '').split(/\s+/).filter(Boolean);
function setCls(el, on, c) {
	const s = new Set(clsOf(el));
	if (on) s.add(c); else s.delete(c);
	el.className = [...s].join(' ');
}
function walk(root) {
	const out = [];
	(function rec(el) { for (const c of el.children) { out.push(c); rec(c); } })(root);
	return out;
}
function simpleMatches(el, sel) {
	// ".row[data-frame-id=\"0\"]" — a leading id/class plus [attr=value] parts.
	const m = sel.match(/^(?:([#.])?([^\[\]]+))((?:\[[^\]]+\])*)$/);
	if (!m) return el.tagName === sel.toUpperCase();
	const [, kind, name, attrs] = m;
	if (kind === '#' && el.id !== name) return false;
	if (kind === '.' && !clsOf(el).includes(name)) return false;
	if (!name && !kind) return false;
	for (const a of attrs.match(/\[[^\]]+\]/g) || []) {
		const am = a.match(/^\[([a-zA-Z-]+)\s*=\s*"([^"]*)"\]$/);
		if (!am) return false;
		// data-frame-id <-> dataset.frameId (camelCase), like the real DOM.
		const key = am[1].replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
		if (String((el.dataset && el.dataset[key]) ?? '') !== am[2]) return false;
	}
	return true;
}
function query(root, sel) {
	const parts = sel.trim().split(/\s+/);
	if (parts.length === 1) {
		for (const el of walk(root)) if (simpleMatches(el, parts[0])) return el;
		return null;
	}
	const first = query(root, parts[0]);
	return first ? query(first, parts.slice(1).join(' ')) : null;
}

function makePopupEnv({ settings = {}, video = null } = {}) {
	const sent = [];
	const msgListeners = [];

	const defaultVideo = {
		id: 'v1',
		title: 'Test Video',
		titleFromPage: true,
		titleCandidates: [{ text: 'Test Video', domWeight: 100 }],
		src: 'blob:http://example.com/abc',
		kind: 'blob',
		mime: 'video/mp4',
		size: null,
		duration: 10,
		thumbnail: 'data:image/jpeg;base64,AAAA',
		sources: [],
		hasSubtitles: false,
		status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
	};
	const videoList = [video || defaultVideo];
	const storedSettings = { downloadFolder: '', audioOnly: false, ...settings };

	const byId = {};
	for (const id of ['status', 'list', 'empty', 'audioNote', 'refresh', 'settings', 'downloadAll']) {
		const el = makeEl(id === 'list' ? 'ul' : 'div');
		el.id = id;
		byId[id] = el;
	}
	const body = makeEl('body');
	body.append(...Object.values(byId));

	const document = {
		body,
		createElement: (tag) => makeEl(tag),
		querySelector(sel) {
			if (sel.startsWith('#')) return byId[sel.slice(1)] || null;
			return query(body, sel);
		},
	};

	const chrome = {
		tabs: {
			query: async () => [{ id: 42, url: 'https://example.com/', title: 'Example' }],
			sendMessage: async (_tabId, msg) => {
				sent.push(msg);
				if (msg.type === 'listVideos') return { ok: true, videos: videoList };
				return { ok: true, source: 'fetch' };
			},
			reload: async () => { },
		},
		webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
		runtime: {
			onMessage: { addListener: (fn) => msgListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return { ok: true }; },
			openOptionsPage: async () => { },
		},
		permissions: {
			contains: async () => true,
			request: async () => true,
			onAdded: { addListener: () => { } },
		},
		storage: {
			local: { get: async () => ({ settings: storedSettings }) },
			onChanged: { addListener: () => { } },
		},
	};

	const sandbox = {
		document, chrome, console,
		Date,
		setTimeout, clearTimeout,
		Promise,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{ createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		),
		Blob,
	};
	vm.createContext(sandbox);
	vm.runInContext(NAMING, sandbox); // shared filename rules (popup.js expects them)
	vm.runInContext(POPUP, sandbox);

	return {
		body,
		fire(msg) { for (const fn of msgListeners) fn(msg); },
		rows: () => walk(body).filter((el) => clsOf(el).includes('row')),
		row: () => walk(body).find((el) => clsOf(el).includes('row')),
	};
}

// F1) progress ticks -> a speed + ETA line appears above the bar
{
	const env = makePopupEnv();
	await flush();
	const row = env.row();
	const meta = query(row, '.progress-meta');
	assert.ok(meta, 'the row carries a progress-meta element');
	assert.strictEqual(meta.hidden, true, 'hidden until there is something to say');

	env.fire({ type: 'videoDownloadProgress', frameId: 0, videoId: 'v1', received: 500000, total: 4000000 });
	await sleep(120);
	env.fire({ type: 'videoDownloadProgress', frameId: 0, videoId: 'v1', received: 1500000, total: 4000000 });
	await flush();
	assert.strictEqual(meta.hidden, false, 'the readout is shown while transferring');
	assert.match(meta.textContent, /MB\/s/, 'shows the smoothed speed');
	assert.match(meta.textContent, /left/, 'shows the ETA');
	assert.match(meta.textContent, /\d/, 'a number is involved');
	console.log(`F1) speed/ETA  ->  "${meta.textContent}"  OK`);
}

// F2) the done state still lands on the bar (pushed state machinery)
{
	const env = makePopupEnv();
	await flush();
	const row = env.row();
	env.fire({ type: 'videoDownloadProgress', frameId: 0, videoId: 'v1', received: 500000, total: 4000000 });
	await sleep(80);
	env.fire({ type: 'videoDownloadProgress', frameId: 0, videoId: 'v1', received: 1500000, total: 4000000 });
	env.fire({ type: 'videoDownloadState', frameId: 0, id: 'v1', status: { state: 'done', filename: 'Test Video.mp4' } });
	await flush();
	const bar = query(row, '.progress');
	assert.ok(bar.classList.contains('done'), 'the bar lands on done');
	const meta = query(row, '.progress-meta');
	assert.match(meta.textContent, /MB\/s/, 'the final speed reading stays for the fade');
	console.log('F2) done state  ->  bar done + last speed shown  OK');
}

// F3) live mode: a pushed video becomes a new row (no re-render, deduped)
{
	const env = makePopupEnv({ settings: { liveMode: true } });
	await flush();
	assert.strictEqual(env.rows().length, 1);

	const late = {
		id: 'v2',
		title: 'Late arrival',
		titleFromPage: true,
		titleCandidates: [{ text: 'Late arrival', domWeight: 50 }],
		src: 'blob:http://example.com/late',
		kind: 'blob',
		mime: 'video/mp4',
		size: null,
		duration: 30,
		thumbnail: null,
		sources: [],
		hasSubtitles: false,
		status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
	};
	env.fire({ type: 'videoLiveAdded', frameId: 0, video: late });
	await flush();
	assert.strictEqual(env.rows().length, 2, 'a second row appeared');
	const rows = env.rows();
	assert.strictEqual(rows[1].dataset.vidId, 'v2', 'keyed by the new video id');
	assert.strictEqual(rows[0].dataset.vidId, 'v1', 'the existing row is untouched');

	env.fire({ type: 'videoLiveAdded', frameId: 0, video: late }); // duplicate push
	await flush();
	assert.strictEqual(env.rows().length, 2, 'the duplicate is not re-added');
	console.log('F3) live row  ->  appended once, existing rows kept  OK');
}

// F4) live mode off: a stray push is ignored
{
	const env = makePopupEnv({ settings: { liveMode: false } });
	await flush();
	env.fire({ type: 'videoLiveAdded', frameId: 0, video: { id: 'v2', title: 'X', src: 'blob:x', kind: 'blob', status: { state: 'idle' } } });
	await flush();
	assert.strictEqual(env.rows().length, 1, 'no row without live mode');
	console.log('F4) live row  ->  ignored when live mode is off  OK');
}

// F5) richer badges: resolution, audio, codecs, DRM
{
	const env = makePopupEnv({
		video: {
			id: 'v1',
			title: 'Test Video',
			titleFromPage: true,
			titleCandidates: [{ text: 'Test Video', domWeight: 100 }],
			src: 'blob:http://example.com/abc',
			kind: 'blob',
			mime: 'video/mp4',
			mimeTypes: ['video/mp4;codecs=avc1.4d401f', 'audio/mp4;codecs=mp4a.40.2'],
			hasAudio: true,
			drm: true,
			size: 2 * 1024 * 1024,
			duration: 75,
			resolution: '640x360',
			thumbnail: 'data:image/jpeg;base64,AAAA',
			sources: [],
			hasSubtitles: false,
			status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
		},
	});
	await flush();
	const row = env.row();
	const badges = walk(row).filter((el) => clsOf(el).includes('badge')).map((el) => el.textContent);
	assert.ok(badges.includes('640x360'), 'resolution badge');
	assert.ok(badges.includes('♪ audio'), 'audio badge');
	assert.ok(badges.includes('H.264 + AAC'), 'codec badge from the MSE types');
	assert.ok(badges.includes('DRM'), 'DRM warning badge');
	console.log('F5) badges  ->  resolution / audio / H.264 + AAC / DRM  OK');
}

// F6) no-audio video: the audio options are not offered at all (a silent
//     video cannot yield an audio file), the warning badge still explains
{
	const env = makePopupEnv({
		video: {
			id: 'v1',
			title: 'Silent clip',
			titleFromPage: true,
			titleCandidates: [{ text: 'Silent clip', domWeight: 100 }],
			src: 'blob:http://example.com/silent',
			kind: 'blob',
			mime: 'video/mp4',
			mimeTypes: ['video/mp4;codecs=avc1.4d401f'],
			hasAudio: false,
			size: null,
			duration: 10,
			thumbnail: 'data:image/jpeg;base64,AAAA',
			sources: [],
			hasSubtitles: false,
			status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
		},
	});
	await flush();
	const row = env.row();
	assert.strictEqual(query(row, '.audio-toggle'), null, '"audio only" not offered');
	assert.strictEqual(query(row, '.also-toggle'), null, '"also audio" not offered');
	const badges = walk(row).filter((el) => clsOf(el).includes('badge')).map((el) => el.textContent);
	assert.ok(badges.includes('no audio'), 'the warning badge is shown');
	console.log('F6) no audio  ->  no audio options, warning badge only  OK');
}

/* ================= options: uiMode / liveMode ================= */

function makeOptionsEnv({ settings = null } = {}) {
	const sets = [];
	const input = () => ({ value: '', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const check = () => ({ checked: false, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const select = () => ({ value: '', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const button = () => ({ listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
	const els = {
		'#folder': input(), '#siteFolders': check(), '#pattern': input(),
		'#conflict': select(), '#saveAs': check(), '#audioOnly': check(),
		'#audioFormat': select(), '#mp3Bitrate': select(), '#maxConcurrent': select(),
		'#uiMode': select(),
		'#hideHidden': check(), '#hideDuplicates': check(),
		'#liveMode': check(), '#fullCapture': check(), '#notifyOnComplete': check(),
		'#blockedSites': input(),
		'#exportSettings': button(), '#importSettings': button(), '#resetSettings': button(),
		'#importFile': { files: [], value: '', click: () => { }, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } },
		'#status': { textContent: '', classList: { toggle: () => { } } },
	};
	const chrome = {
		storage: {
			local: { get: async () => ({ settings }), set: async (o) => { sets.push(o); } },
			onChanged: { addListener: () => { } },
		},
		downloads: { download: async () => 1 },
		permissions: { request: async () => true },
	};
	const sandbox = {
		document: { querySelector: (sel) => els[sel] },
		chrome, console, setTimeout, clearTimeout,
		Blob,
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		confirm: () => true,
	};
	vm.createContext(sandbox);
	vm.runInContext(OPT, sandbox);
	return { els, sets };
}

// G1) the new settings load into the controls
{
	const env = makeOptionsEnv({ settings: { uiMode: 'sidePanel', liveMode: true } });
	await flush();
	assert.strictEqual(env.els['#uiMode'].value, 'sidePanel');
	assert.strictEqual(env.els['#liveMode'].checked, true);
	console.log('G1) options  ->  uiMode + liveMode load  OK');
}

// G2) saving: liveMode persists, a bogus uiMode normalizes to the default
{
	const env = makeOptionsEnv();
	await flush();
	env.els['#uiMode'].value = 'bogus-value';
	env.els['#liveMode'].checked = true;
	env.els['#uiMode'].listeners.change();
	await sleep(450); // the debounce
	assert.strictEqual(env.sets.length, 1);
	assert.strictEqual(env.sets[0].settings.uiMode, 'popup', 'normalized to the default');
	assert.strictEqual(env.sets[0].settings.liveMode, true);
	console.log('G2) options  ->  saved + normalized (uiMode, liveMode)  OK');
}

console.log('\nall UI feature tests passed');
