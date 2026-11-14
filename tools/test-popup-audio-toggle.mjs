/* Smoke test for the per-video "audio" toggle in the popup:
   - the toggle defaults to the global audio-only setting;
   - checking/unchecking it flips that video's download between
     audio-only (.wav) and full video, and the button label follows;
   - the download message carries the row's choice, not the global one;
   - re-rendering (refresh) resets the toggle to the global setting.
   Run: node tools/test-popup-audio-toggle.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };

const POPUP = readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8');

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

function makePopupEnv({ audioOnly = false } = {}) {
	const sent = []; // chrome.tabs.sendMessage / runtime.sendMessage payloads

	const video = {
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

	const byId = {};
	for (const id of ['status', 'list', 'empty', 'audioNote', 'refresh', 'settings']) {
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
				if (msg.type === 'listVideos') return { ok: true, videos: [video] };
				return { ok: true, source: 'fetch' };
			},
			reload: async () => { },
		},
		webNavigation: { getAllFrames: async () => [{ frameId: 0 }] },
		runtime: {
			onMessage: { addListener: () => { } },
			sendMessage: async (msg) => { sent.push(msg); return {}; },
			openOptionsPage: async () => { },
		},
		permissions: {
			contains: async () => true,
			request: async () => true,
			onAdded: { addListener: () => { } },
		},
		storage: {
			local: { get: async () => ({ settings: { downloadFolder: '', audioOnly } }) },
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
		URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => { } },
		Blob,
	};
	vm.createContext(sandbox);
	vm.runInContext(POPUP, sandbox);

	return {
		byId,
		sent,
		/** The single rendered video row (li.row). */
		get row() { return query(body, '.row'); },
		toggleInput: () => query(query(body, '.row'), '.audio-toggle input'),
		downloadBtn: () => query(query(body, '.row'), '.download'),
		/** Latest downloadVideo message sent to the content script. */
		lastDownloadMsg() {
			return [...sent].reverse().find((m) => m.type === 'downloadVideo');
		},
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

console.log('\nall popup audio-toggle tests passed');
