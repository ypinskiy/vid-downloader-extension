'use strict';

const $ = (s) => document.querySelector(s);

const MIME_EXT = {
	'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv',
	'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/mpeg': 'mpg',
};

let activeTab = null;
let tabTitle = 'video';
let tabHostname = '';


/* Small helper so all logs are easy to filter in DevTools */
const log = (...args) => console.log('[video-dl popup]', ...args);
const logErr = (...args) => console.error('[video-dl popup]', ...args);

$('#refresh').addEventListener('click', () => main());
main();

async function main() {
	log('main() started');

	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	activeTab = tab;
	tabTitle = (tab && tab.title) ? tab.title : 'video';
	try {
		tabHostname = tab ? new URL(tab.url).hostname : '';
	} catch {
		tabHostname = '';
	}

	log('active tab:', { id: tab && tab.id, url: tab && tab.url, title: tab && tab.title });

	if (!tab || !tab.url || !/^https?:/i.test(tab.url)) {
		log('tab is not an http(s) page -> showing unsupported message');
		setStatus('This extension only works on regular web pages.');
		showEmpty('Open a normal http(s) page with videos, then click the extension icon.');
		return;
	}

	setStatus('Scanning…');
	hideEmpty();

	let frames = [];
	try {
		frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
		log(`webNavigation.getAllFrames -> ${frames.length} frame(s):`,
			frames.map((f) => f.frameId));
	} catch (e) {
		logErr('webNavigation.getAllFrames failed, falling back to top frame only:', e);
		frames = [{ frameId: 0 }];
	}

	const results = await Promise.allSettled(
		frames.map(async (frame) => {
			let resp;
			try {
				resp = await chrome.tabs.sendMessage(
					tab.id,
					{ type: 'listVideos' },
					{ frameId: frame.frameId }
				);
			} catch (e) {
				logErr(`frame ${frame.frameId}: sendMessage failed:`, e.message || e);
				throw e;
			}
			if (!resp || !resp.ok) {
				logErr(`frame ${frame.frameId}: content script responded with error:`, resp && resp.error);
				throw new Error((resp && resp.error) || 'Frame did not respond');
			}
			log(`frame ${frame.frameId}: OK, ${resp.videos.length} video(s)`,
				resp.videos.map((v) => v.title));
			return resp.videos.map((v) => ({ ...v, frameId: frame.frameId }));
		})
	);

	const failedCount = results.filter((r) => r.status === 'rejected').length;
	const videos = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
	log(`merged: ${videos.length} video(s) total, ${failedCount}/${frames.length} frame(s) failed`);

	if (videos.length === 0 && failedCount === frames.length) {
		log('all frames failed -> showing reload hint');
		showReloadHint();
		return;
	}
	renderList(videos);
}

/* ---------------- rendering ---------------- */

function renderList(videos) {
	const list = $('#list');
	list.innerHTML = '';
	if (!videos.length) {
		list.hidden = true;
		log('renderList: empty list');
		setStatus('No videos detected on this page.');
		showEmpty('No <video> elements were found on this page.');
		return;
	}
	list.hidden = false;
	hideEmpty();
	log(`renderList: rendering ${videos.length} row(s)`);
	for (const video of videos) {
		log(`  row -> frameId=${video.frameId} id=${video.id} kind=${video.kind}` +
			` src=${(video.src || '').slice(0, 80)}... title="${video.title}"`);
		list.appendChild(makeRow(video));
	}
}

function makeRow(video) {
	const li = document.createElement('li');
	li.className = 'row';

	const thumb = document.createElement('div');
	thumb.className = 'thumb';
	if (video.thumbnail) {
		const img = document.createElement('img');
		img.src = video.thumbnail;
		img.alt = '';
		img.referrerPolicy = 'no-referrer'; // some CDNs check the Referer header
		img.addEventListener('error', () => {
			log(`thumbnail failed to load in popup: ${String(video.thumbnail).slice(0, 80)}`);
			thumb.textContent = '🎬';
		});
		thumb.appendChild(img);
	} else {
		thumb.textContent = '🎬';
		log(`no thumbnail for "${video.title}" (cross-origin without CORS and no poster attribute)`);
	}


	const meta = document.createElement('div');
	meta.className = 'meta';

	const title = document.createElement('div');
	title.className = 'title';
	title.textContent = video.title;

	const filename = buildFilename(video);
	const badges = document.createElement('div');
	badges.className = 'badges';
	badges.append(
		badge(kindLabel(video.kind)),
		...(video.duration ? [badge(formatDuration(video.duration))] : []),
		...(video.size ? [badge(formatBytes(video.size))] : []),
		badge(filename, 'filename')
	);

	meta.append(title, badges);

	const btn = document.createElement('button');
	btn.className = 'download';
	btn.textContent = 'Download';
	btn.addEventListener('click', () => handleDownload(btn, video));

	li.append(thumb, meta, btn);
	return li;
}

function badge(text, cls = '') {
	const b = document.createElement('span');
	b.className = `badge ${cls}`.trim();
	b.textContent = text;
	b.title = text;
	return b;
}

function showEmpty(text) {
	$('#list').hidden = true;
	const el = $('#empty');
	el.hidden = false;
	el.textContent = text || '';
}
function hideEmpty() { $('#empty').hidden = true; }
function setStatus(text) { $('#status').textContent = text; }

function showReloadHint() {
	$('#list').hidden = true;
	const el = $('#empty');
	el.hidden = false;
	el.textContent = '';
	const p = document.createElement('p');
	p.textContent = 'Could not reach the page. If you just installed the extension, reload the page first.';
	const btn = document.createElement('button');
	btn.textContent = 'Reload page';
	btn.addEventListener('click', () => { chrome.tabs.reload(activeTab.id); window.close(); });
	el.append(p, btn);
}

/* ---------------- filename rules ----------------
   Preference order:
	 1. Name of the video, from nearby page elements (label / heading / ...)
	 2. Name of the source file (only for directly linked files, not streams)
	 3. Tab title
	 4. Hostname + timestamp
   The name "file" is never used. An extension is appended when missing. */

const FORBIDDEN_BASES = new Set(['file']); // add other generic names here if needed

function sanitizeFilename(name) {
	return (name || '')
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 150);
}

/** Sanitized name, or null if empty / forbidden (rejects "file" and "file.mp4") */
function usableBase(name) {
	const s = sanitizeFilename(name);
	if (!s) return null;
	const withoutExt = s.replace(/\.[a-z0-9]{2,5}$/i, '');
	if (FORBIDDEN_BASES.has(withoutExt.toLowerCase())) return null;
	return s;
}

function extensionFor(mime) {
	return MIME_EXT[(mime || '').split(';')[0].trim().toLowerCase()] || null;
}

function baseNameFromUrl(src) {
	try {
		const url = new URL(src);
		if (!/^https?:$/.test(url.protocol)) return null;
		const seg = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
		return seg && seg.length <= 120 && /\.[a-z0-9]{2,5}$/i.test(seg) ? seg : null;
	} catch {
		return null;
	}
}

function timestamp() {
	const d = new Date();
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
		`-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function buildFilename(video) {
	const ext = extensionFor(video.mime) || 'mp4';
	const hasExt = (s) => /\.[a-z0-9]{2,5}$/i.test(s);
	const finish = (s) => (hasExt(s) ? s : `${s}.${ext}`);

	// 1. Name of the video, from nearby page elements (real titles only)
	if (video.titleFromPage) {
		const s = usableBase(video.title);
		if (s) { log(`buildFilename: page name -> "${finish(s)}"`); return finish(s); }
	}

	// 2. Name of the source file (linked files only, not blob:/MSE streams)
	if (video.kind === 'url') {
		const s = usableBase(baseNameFromUrl(video.src));
		if (s) { log(`buildFilename: source file name -> "${finish(s)}"`); return finish(s); }
	}

	// 3. Tab title
	const t = usableBase(tabTitle);
	if (t) { log(`buildFilename: tab title -> "${finish(t)}"`); return finish(t); }

	// 4. Hostname + timestamp
	const host = usableBase(tabHostname) || 'video';
	const out = `${host}-${timestamp()}.${ext}`;
	log(`buildFilename: hostname+time -> "${out}"`);
	return out;
}


/* ---------------- downloading ---------------- */

async function handleDownload(btn, video) {
	const filename = buildFilename(video);
	log(`download requested: frameId=${video.frameId} index=${video.id} kind=${video.kind}`);
	btn.disabled = true;
	btn.classList.remove('done', 'error');
	btn.textContent = 'Working…';

	try {
		const resp = await chrome.tabs.sendMessage(
			activeTab.id,
			{ type: 'downloadVideo', index: video.id, filename },
			{ frameId: video.frameId }
		);
		log('download response:', resp);
		if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'Download failed');
		btn.classList.add('done');
		btn.textContent = '✓ Saved';
		btn.title = filename;
	} catch (err) {
		logErr('download failed:', err.message || err);
		btn.classList.add('error');
		btn.textContent = 'Retry';
		btn.title = String(err.message || err);
	} finally {
		btn.disabled = false;
	}
}

/* ---------------- helpers ---------------- */

function kindLabel(kind) {
	if (kind === 'url') return 'direct file';
	if (kind === 'blob') return 'blob: stream';
	return 'no source yet';
}
function formatDuration(sec) {
	sec = Math.round(sec);
	const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
	const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
	return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}
function formatBytes(n) {
	const units = ['B', 'KB', 'MB', 'GB'];
	let i = 0;
	while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
	return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}
