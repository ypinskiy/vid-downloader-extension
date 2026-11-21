/* Smoke tests for the popup's per-video controls and naming:
   - the audio toggle defaults to the global audio-only setting;
   - checking/unchecking it flips that video's download between
     audio-only (.wav) and full video, and the button label follows;
   - the download message carries the row's choice, not the global one;
   - re-rendering (refresh) resets the toggle to the global setting;
   - the per-video rename (✎) wins over the derived filename;
   - the filename pattern and site folders shape the final name;
   - Download-all starts every idle row, paced by maxConcurrent;
   - a click on the in-flight row sends cancelDownload.
   Run: node tools/test-popup-audio-toggle.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };

const POPUP = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');
/* popup.js delegates its filename rules to the shared module (popup.html
   loads it first); the sandbox must too, or the popup throws at startup. */
const NAMING = readFileSync(new URL('../shared/naming.js', import.meta.url), 'utf8');

/* ---------- minimal DOM stub (just enough for the popup) ---------- */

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
		closest(sel) {
			for (let p = el.parentElement; p; p = p.parentElement) {
				if (simpleMatches(p, sel)) return p;
			}
			return null;
		},
		classList: {
			add(c) { setCls(el, true, c); },
			remove(...cs) { cs.forEach((c) => setCls(el, false, c)); },
			contains(c) { return clsOf(el).includes(c); },
		},
	};
	// renderList() clears the list with innerHTML = '' — honor that.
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
	if (sel.startsWith('#')) return el.id === sel.slice(1);
	if (sel.startsWith('.')) {
		const want = sel.split('.').filter(Boolean);
		const have = clsOf(el);
		return want.every((c) => have.includes(c));
	}
	return el.tagName === sel.toUpperCase();
}

/** querySelector for this stub: simple selectors plus descendant chains
    (".a b" = a b somewhere under the first a). Enough for the popup. */
function query(root, sel) {
	const parts = sel.trim().split(/\s+/);
	if (parts.length === 1) {
		for (const el of walk(root)) if (simpleMatches(el, parts[0])) return el;
		return null;
	}
	const first = query(root, parts[0]);
	return first ? query(first, parts.slice(1).join(' ')) : null;
}

/* ---------- popup environment ---------- */

function makePopupEnv({ audioOnly = false, settings = null, videos = null, holdDownloads = false,
	downloadResponse = null, frames = null, videosByFrame = null } = {}) {
	const sent = []; // chrome.tabs.sendMessage / runtime.sendMessage payloads
	const permOnAdded = []; // chrome.permissions.onAdded listeners

	const defaultVideo = {
		id: 'v1',
		title: 'Test Video',
		titleFromPage: true,
		// The popup re-picks the title from these candidates, so give it
		// one (a page-provided name) to keep the filename deterministic.
		titleCandidates: [{ text: 'Test Video', domWeight: 100 }],
		src: 'blob:http://example.com/abc',
		kind: 'blob',
		mime: 'video/mp4',
		size: null,
		duration: 10,
		thumbnail: 'data:image/jpeg;base64,AAAA',
		status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
	};
	const videoList = videos || [defaultVideo];
	const storedSettings = settings || { downloadFolder: '', audioOnly };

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
			sendMessage: async (_tabId, msg, opts = {}) => {
				sent.push(msg);
				if (msg.type === 'listVideos') {
					// Per-frame lists (multi-frame tests); the popup stamps
					// the answering frame's id onto the videos itself.
					if (videosByFrame) return { ok: true, videos: videosByFrame[opts.frameId] || [] };
					return { ok: true, videos: videoList };
				}
				// A held download never settles, so the row stays in its
				// in-flight (Cancel) state for the cancel tests.
				if (msg.type === 'downloadVideo' && holdDownloads) return new Promise(() => { });
				if (msg.type === 'downloadVideo' && downloadResponse) return downloadResponse;
				return { ok: true, source: 'fetch' };
			},
			reload: async () => { },
		},
		webNavigation: { getAllFrames: async () => frames || [{ frameId: 0 }] },
		runtime: {
			onMessage: { addListener: () => { } },
			sendMessage: async (msg) => { sent.push(msg); return {}; },
			openOptionsPage: async () => { },
		},
		permissions: {
			contains: async () => true,
			request: async () => true,
			onAdded: { addListener: (fn) => permOnAdded.push(fn) },
		},
		storage: {
			local: { get: async () => ({ settings: storedSettings }) },
			onChanged: { addListener: () => { } },
		},
	};

	const sandbox = {
		document,
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		Promise,
		// The real URL constructor (popup.js parses the tab URL for the
		// hostname) plus the object-URL statics (thumbnail splicing).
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
		byId,
		sent,
		/** The single rendered video row (li.row). */
		get row() { return query(body, '.row'); },
		/** All rendered rows, in DOM order. */
		rows: () => walk(body).filter((el) => clsOf(el).includes('row')),
		toggleInput: () => query(query(body, '.row'), '.audio-toggle input'),
		/** The row's full-capture checkbox (stream rows only; null on
		    url rows). */
		fullCapInput: () => query(query(body, '.row'), '.fullcap-toggle input'),
		downloadBtn: () => query(query(body, '.row'), '.download'),
		downloadBtnOf: (row) => query(row, '.download'),
		renameOpen: (row) => query(row, '.rename-open'),
		renameInput: (row) => query(row, '.rename input'),
		/** Latest downloadVideo message sent to the content script. */
		lastDownloadMsg() {
			return [...sent].reverse().find((m) => m.type === 'downloadVideo');
		},
		downloadMsgs: () => sent.filter((m) => m.type === 'downloadVideo'),
		/** Fire chrome.permissions.onAdded (host permission granted while
		    the popup was open) and let the retry handlers settle. */
		firePermAdded: async () => { for (const fn of permOnAdded) fn({ permission: 'https://*/*' }); await settle(); },
	};
}

// 1) global OFF -> toggle starts unchecked, button says "Download"
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	assert(env.row, 'row rendered');
	assert.strictEqual(env.toggleInput().checked, false, 'toggle defaults to the setting (off)');
	assert.strictEqual(env.downloadBtn().textContent, 'Download');
	console.log('1) global off  ->  toggle off, button "Download"  OK');
}

// 2) toggle checked -> button "Audio", the download asks for audio (.wav)
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	const cb = env.toggleInput();
	cb.checked = true;
	cb.listeners.change();
	assert.strictEqual(env.downloadBtn().textContent, 'Audio', 'button label follows the toggle');

	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert(msg, 'downloadVideo sent');
	assert.strictEqual(msg.audioOnly, true, 'audioOnly reflects the row toggle, not the global');
	assert.strictEqual(msg.filename, 'Test Video.wav', '.wav name for an audio-only save');
	console.log('2) toggle on  ->  button "Audio", audioOnly=true + .wav  OK');
}

// 3) global ON -> toggle starts checked; unchecking it downloads the
//    full video (audioOnly=false, original extension)
{
	const env = makePopupEnv({ audioOnly: true });
	await settle();
	assert.strictEqual(env.toggleInput().checked, true, 'toggle defaults to the setting (on)');
	assert.strictEqual(env.downloadBtn().textContent, 'Audio');

	env.toggleInput().checked = false;
	env.toggleInput().listeners.change();
	assert.strictEqual(env.downloadBtn().textContent, 'Download', 'label back to video');

	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.audioOnly, false, 'audioOnly=false wins over the global on');
	assert.strictEqual(msg.filename, 'Test Video.mp4', 'original extension kept');
	console.log('3) global on, toggle off  ->  full video downloaded  OK');
}

// 4) re-render (refresh) resets the toggle to the global setting
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	env.toggleInput().checked = true; // user's temporary choice
	env.byId.refresh.listeners.click(); // the refresh button re-runs main()
	await settle();
	assert.strictEqual(env.toggleInput().checked, false, 'toggle reset after re-render');
	assert.strictEqual(env.downloadBtn().textContent, 'Download');
	console.log('4) refresh  ->  per-video choice reset to the setting  OK');
}

// 5) rename (✎): the name the user typed wins over the derived one, and
//    the extension is appended when missing
{
	const env = makePopupEnv();
	await settle();
	const row = env.row;
	env.renameOpen(row).listeners.click(); // opens the inline editor
	const input = env.renameInput(row);
	input.value = 'My custom name';
	input.listeners.keydown({ key: 'Enter' }); // commit
	assert.strictEqual(row.querySelector('.rename').hidden, true, 'editor closed after commit');

	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.filename, 'My custom name.mp4', 'override + extension appended');
	console.log('5) rename  ->  the typed name wins over the derived one  OK');
}

// 6) filename pattern + site folders shape the requested name
{
	const env = makePopupEnv({
		settings: { downloadFolder: '', audioOnly: false, filenamePattern: '{title} [{host}]', siteFolders: true },
	});
	await settle();
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.filename, 'example.com/Test Video [example.com].mp4',
		'site folder + pattern expansion');
	console.log('6) pattern + site folders  ->  shape the requested name  OK');
}

// 7) audio + MP3 setting: the requested extension follows the format
{
	const env = makePopupEnv({
		settings: { downloadFolder: '', audioOnly: false, audioFormat: 'mp3' },
	});
	await settle();
	const cb = env.toggleInput();
	cb.checked = true;
	cb.listeners.change();
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.filename, 'Test Video.mp3', '.mp3 for the MP3 setting');
	console.log('7) audio + MP3 setting  ->  .mp3 requested  OK');
}

const makeV = (id, title) => ({
	id,
	title,
	titleFromPage: true,
	titleCandidates: [{ text: title, domWeight: 100 }],
	src: `blob:http://example.com/${id}`,
	kind: 'blob',
	mime: 'video/mp4',
	size: null,
	duration: 10,
	thumbnail: 'data:image/jpeg;base64,AAAA',
	status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
});

// 8) Download-all starts every idle row, paced by maxConcurrent (the
//    held downloads never settle, so a pool of 1 starts exactly one)
{
	const two = [makeV('v1', 'First'), makeV('v2', 'Second')];

	const env2 = makePopupEnv({
		settings: { audioOnly: false, maxConcurrent: 2 },
		videos: two,
		holdDownloads: true,
	});
	await settle();
	assert.strictEqual(env2.rows().length, 2, 'two rows rendered');
	env2.byId.downloadAll.listeners.click();
	await settle();
	assert.strictEqual(env2.downloadMsgs().length, 2, 'pool of 2 -> both rows started');

	const env1 = makePopupEnv({
		settings: { audioOnly: false, maxConcurrent: 1 },
		videos: two,
		holdDownloads: true,
	});
	await settle();
	env1.byId.downloadAll.listeners.click();
	await settle();
	assert.strictEqual(env1.downloadMsgs().length, 1,
		'pool of 1 -> the second row waits for the (never finishing) first');
	console.log('8) download-all  ->  starts idle rows, paced by maxConcurrent  OK');
}

// 9) an in-flight row: the button is an enabled Cancel; clicking it sends
//    cancelDownload and settles the row as canceled
{
	const env = makePopupEnv({ holdDownloads: true });
	await settle();
	const btn = env.downloadBtn();
	btn.listeners.click(); // start (held in flight)
	await settle();
	assert.strictEqual(btn.textContent, 'Cancel', 'in-flight button is the cancel button');
	assert.strictEqual(btn.disabled, false, 'still enabled (it is the cancel button)');
	assert(btn.classList.contains('cancel'), 'carries the cancel class');

	btn.listeners.click(); // cancel
	await settle();
	const cancelMsg = [...env.sent].reverse().find((m) => m.type === 'cancelDownload');
	assert(cancelMsg, 'cancelDownload sent to the background');
	assert.strictEqual(cancelMsg.videoId, 'v1');
	assert.strictEqual(btn.textContent, 'Retry', 'row settled on the error state');
	assert(/canceled/i.test(btn.title || ''), 'the canceled error is on the button');
	console.log('9) cancel  ->  cancelDownload sent, row settled as canceled  OK');
}

// 10) hideDuplicates: the same source in two rows collapses to one (the
//     first occurrence wins); off by default, both rows are shown
{
	const dup = [makeV('v1', 'First'), { ...makeV('v2', 'Second'), src: 'blob:http://example.com/v1' }];

	const env = makePopupEnv({ settings: { audioOnly: false, hideDuplicates: true }, videos: dup });
	await settle();
	assert.strictEqual(env.rows().length, 1, 'the duplicate row is hidden');
	assert.strictEqual(env.row.querySelector('.title').textContent, 'First', 'the first occurrence wins');

	const envOff = makePopupEnv({ settings: { audioOnly: false }, videos: dup });
	await settle();
	assert.strictEqual(envOff.rows().length, 2, 'off by default: both rows shown');
	console.log('10) hideDuplicates  ->  same source collapsed to the first row, off by default  OK');
}

// 11) new pattern tokens: {index} {frame} {resolution} {duration} {size}
//     expand from the row's data (unknown values would expand to nothing)
{
	const v = {
		...makeV('v1', 'Token Video'),
		src: 'https://files.example.com/clip.mp4',
		kind: 'url',
		size: 2 * 1024 * 1024,
		duration: 75,
		resolution: '640x360',
	};
	const env = makePopupEnv({
		settings: { audioOnly: false, filenamePattern: '{index} {title} [{frame} {resolution} {duration} {size}]' },
		videos: [v],
	});
	await settle();
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	// 75 s -> "1:15" (the colon is sanitized to "_" for Windows);
	// 2 MiB -> "2.0 MB"; {frame} of the top frame is the tab's host.
	assert.strictEqual(msg.filename, '01 Token Video [example.com 640x360 1_15 2.0 MB].mp4');
	console.log('11) pattern tokens  ->  {index} {frame} {resolution} {duration} {size} expanded  OK');
}

// 12) two rows: {index} counts the final list position (01, 02, ...)
{
	const two = [makeV('v1', 'First'), makeV('v2', 'Second')];
	const env = makePopupEnv({
		settings: { audioOnly: false, filenamePattern: '{index}-{title}' },
		videos: two,
	});
	await settle();
	assert.strictEqual(env.rows().length, 2);
	env.downloadBtnOf(env.rows()[1]).listeners.click();
	await settle();
	const msg = [...env.downloadMsgs()].pop();
	assert.strictEqual(msg.filename, '02-Second.mp4', 'the second row gets 02');
	console.log('12) {index}  ->  counts the row position in the list  OK');
}

// 13) stream rows get a full-capture toggle (off by default); checking it
//     rides along as fullCapture=true on the download message
{
	const env = makePopupEnv({ audioOnly: false });
	await settle();
	const cb = env.fullCapInput();
	assert(cb, 'stream rows get a full-capture toggle');
	assert.strictEqual(cb.checked, false, 'off by default');
	cb.checked = true;
	env.downloadBtn().listeners.click();
	await settle();
	const msg = env.lastDownloadMsg();
	assert.strictEqual(msg.fullCapture, true, 'fullCapture=true on the message');
	console.log('13) full capture toggle  ->  on stream rows, rides the download message  OK');
}

// 14) the global fullCapture setting is the row toggle's default
{
	const env = makePopupEnv({
		audioOnly: false,
		settings: { downloadFolder: '', audioOnly: false, fullCapture: true },
	});
	await settle();
	assert.strictEqual(env.fullCapInput().checked, true, 'the toggle defaults to the setting (on)');
	env.downloadBtn().listeners.click();
	await settle();
	assert.strictEqual(env.lastDownloadMsg().fullCapture, true, 'and rides the message');
	console.log('14) full capture setting on  ->  the row toggle starts checked  OK');
}

// 15) non-stream (url) rows: no toggle at all, and the message says
//     fullCapture=false (a plain file has no player to drive)
{
	const v = {
		...makeV('v1', 'Plain File'),
		src: 'https://files.example.com/clip.mp4',
		kind: 'url',
		size: 2 * 1024 * 1024,
		duration: 75,
	};
	const env = makePopupEnv({ audioOnly: false, videos: [v] });
	await settle();
	assert.strictEqual(env.fullCapInput(), null, 'url rows have no full-capture toggle');
	env.downloadBtn().listeners.click();
	await settle();
	assert.strictEqual(env.lastDownloadMsg().fullCapture, false, 'no drive for plain files');
	console.log('15) full capture on url rows  ->  no toggle, fullCapture=false  OK');
}

// 16) a blocked site: the popup shows the disabled notice and never scans
//     the page (no listVideos message at all)
{
	const env = makePopupEnv({
		settings: { downloadFolder: '', audioOnly: false, blockedSites: ['example.com'] },
	});
	await settle();
	assert.strictEqual(env.byId['list'].hidden, true, 'no list');
	assert.strictEqual(env.byId['empty'].hidden, false, 'the notice is shown');
	assert(env.byId['empty'].children.some((c) => /disabled on this site/i.test(c.textContent || '')),
		'it explains why');
	assert(env.byId['empty'].children.some((c) => c.tagName === 'BUTTON'),
		'and points at the settings');
	assert(env.sent.every((m) => m.type !== 'listVideos'), 'the page is never scanned');
	console.log('16) blocked site  ->  the disabled notice, no scan  OK');
}

// 17) a truncated response (MSE capture hit the 1.5 GiB cap): the button
//     still says "saved", but the hover note and status line say PARTIAL
{
	const env = makePopupEnv({
		downloadResponse: { ok: true, source: 'media-source', truncated: true },
	});
	await settle();
	env.downloadBtn().listeners.click();
	await settle();
	const btn = env.downloadBtn();
	assert.strictEqual(btn.textContent, '✓ Saved', 'the file counts as saved');
	assert(/PARTIAL capture/i.test(btn.title || ''), 'the hover note says PARTIAL capture');
	assert(/PARTIAL/i.test(env.byId['status'].textContent), 'the status line says PARTIAL');
	assert(/1\.5 GiB/i.test(env.byId['status'].textContent), 'and it names the cap');
	console.log('17) truncated response  ->  saved + PARTIAL note on button and status  OK');
}

// 18) two frames whose content scripts each report a video with the SAME
//     per-frame id (v1): when the host permission is granted later, BOTH
//     pending thumbnails must be retried (the retry map is keyed by
//     frame+id, not id alone — id alone would clobber one of them)
{
	const clip = (title, src) => ({
		id: 'v1', // the same per-frame id in both frames
		title,
		titleFromPage: true,
		titleCandidates: [{ text: title, domWeight: 100 }],
		src,
		kind: 'url',
		mime: 'video/mp4',
		size: 5 * 1024 * 1024, // sized: no size probes, keeps the count clean
		duration: 10,
		thumbnail: null, // placeholder row -> late-thumbnail path
		status: { state: 'idle', filename: null, error: null, source: null, truncated: false },
	});
	const env = makePopupEnv({
		frames: [{ frameId: 0 }, { frameId: 1 }],
		videosByFrame: {
			0: [clip('Clip 0', 'https://a.example.com/v.mp4')],
			1: [clip('Clip 1', 'https://b.example.com/v.mp4')],
		},
	});
	await settle();
	assert.strictEqual(env.rows().length, 2, 'both frames produced a row');
	const count = () => env.sent.filter((m) => m.type === 'videoThumbnail').length;
	const before = count();
	assert.strictEqual(before, 2, 'both rows requested a thumbnail on render');
	await env.firePermAdded(); // host permission granted while the popup is open
	const after = count();
	assert.strictEqual(after - before, 2, 'both pending thumbnails were retried (one per frame)');
	console.log('18) retry-map keying  ->  two frames with the same v1 are both retried  OK');
}

console.log('\nall popup tests passed');
