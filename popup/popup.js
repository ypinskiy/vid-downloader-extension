'use strict';

const $ = (s) => document.querySelector(s);

/* The filename rules are shared with the content script (the right-click
   context menu must name a file exactly like a row download does) —
   shared/naming.js is loaded before this file (popup.html) and attaches
   the pure functions to globalThis. */
const NAMING = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlNaming;
const MIME_EXT = NAMING.MIME_EXT;

/* i18n — shared/i18n.js (popup.html) attaches PageVideoDlI18n to
   globalThis. Every user-facing string is written L(key,
   englishFallback[, subs]): the translation when available, the English
   text when not (test sandboxes never load the i18n file, so they keep
   asserting the English strings). */
const I18N = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlI18n || null;
const L = (key, fallback, subs) => {
	if (I18N && typeof I18N.t === 'function') {
		const out = I18N.t(key, fallback, subs);
		if (out != null) return out;
	}
	if (subs != null) {
		const arr = Array.isArray(subs) ? subs : [subs];
		return String(fallback).replace(/\$(\d+)/g, (m, n) => {
			const i = Number(n) - 1;
			return i >= 0 && i < arr.length ? String(arr[i]) : m;
		});
	}
	return String(fallback);
};

/* Side panel detection: sidepanel/sidepanel.html embeds this page in an
   iframe; a plain popup has no parent frame. In the panel the page lives
   on (it is not closed when focus leaves), so it also re-scans on its own
   when the tab or the page changes. */
const IN_SIDE_PANEL = (() => {
	try { return window.self !== window.top; } catch { return false; }
})();
if (IN_SIDE_PANEL) {
	try { document.documentElement.classList.add('side-panel'); } catch { /* no documentElement (tests) */ }
}

let activeTab = null;
let tabTitle = 'video';
let tabHostname = '';

/* Settings (written by the options page, read fresh on every open).
   audioOnly / the naming fields change what a Download click asks for;
   the download folder, conflict handling and save-as are applied by the
   background at save time (no popup involvement). */
let audioOnly = false;
let filenamePattern = ''; // '' = the built-in naming rules
let siteFolders = false;  // save into a per-site subfolder (hostname)
let audioFormat = 'wav';  // 'wav' | 'mp3'
let maxConcurrent = 1;    // Download-all pool size (1..4)
let hideDuplicates = false; // collapse repeated sources (same file, several frames)
let fullCapture = false; // drive MSE players through the whole stream (per-row toggle)
let blockedSites = [];   // hosts where the extension is off (subdomains included)
let liveMode = false;    // the list keeps growing: new videos are pushed in as they appear

/* Small helper so all logs are easy to filter in DevTools */
const log = (...args) => console.log('[video-dl popup]', ...args);
const logErr = (...args) => console.error('[video-dl popup]', ...args);

const audioNote = $('#audioNote'); // absent in test stubs: guarded where used
$('#refresh').addEventListener('click', () => main());
$('#settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
const downloadAllBtn = $('#downloadAll');
if (downloadAllBtn) downloadAllBtn.addEventListener('click', downloadAll);

/* ---------------- download history ----------------
   The header's 🕘 button swaps the video list for the last N extension
   downloads (the background records every chrome.downloads save and
   merges it with the live downloads state). All elements are optional:
   test sandboxes only stub the core ids, so every lookup is guarded. */
const historyBtn = $('#history');
const historyView = $('#historyView');
const historyList = $('#historyList');
const historyEmpty = $('#historyEmpty');
const historyClear = $('#historyClear');
const historyBack = $('#historyBack');
let historyItems = null;   // the last getDownloadHistory answer (cache)
let historyLoading = false;

function historyVisible() { return !!(historyView && !historyView.hidden); }

async function fetchHistory() {
	let resp;
	try {
		resp = await chrome.runtime.sendMessage({ type: 'getDownloadHistory' });
	} catch (e) {
		logErr('getDownloadHistory failed:', (e && e.message) || e);
		return;
	}
	if (!resp || !resp.ok) {
		setStatus(L('histError', 'Could not load the download history.', (resp && resp.error) || ''));
		return;
	}
	historyItems = Array.isArray(resp.history) ? resp.history : [];
	renderHistory();
}

function historyStateLabel(state) {
	switch (state) {
		case 'inProgress': return L('histInProgress', 'In progress');
		case 'complete': return L('histComplete', 'Complete');
		case 'canceled': return L('histCanceled', 'Canceled');
		case 'interrupted': return L('histInterrupted', 'Interrupted');
		default: return L('histUnknown', 'Removed');
	}
}

function historyKindLabel(kind) {
	if (kind === 'audio') return L('histKindAudio', 'audio');
	if (kind === 'file') return L('histKindFile', 'file');
	return L('histKindVideo', 'video');
}

function renderHistory() {
	if (!historyView) return;
	if (historyList) {
		if (typeof historyList.innerHTML === 'string' || historyList.innerHTML == null) historyList.innerHTML = '';
	}
	if (!historyList) return;
	const items = historyItems || [];
	if (historyEmpty) historyEmpty.hidden = items.length > 0;
	for (const item of items) {
		const li = document.createElement('li');
		li.className = 'hist-row';
		li.dataset.dlId = item.id != null ? String(item.id) : '';

		const main = document.createElement('div');
		main.className = 'hist-main';
		const titleEl = document.createElement('div');
		titleEl.className = 'hist-title';
		const name = String(item.filename || 'file').split(/[\\/]/).pop() || 'file';
		titleEl.textContent = name;
		titleEl.title = name;
		const metaEl = document.createElement('div');
		metaEl.className = 'hist-meta';
		const when = item.startedAt
			? (typeof Date !== 'undefined' ? new Date(item.startedAt).toLocaleString() : '')
			: '';
		metaEl.textContent = [historyKindLabel(item.kind), historyStateLabel(item.state), when].filter(Boolean).join(' · ');
		main.append(titleEl, metaEl);
		li.appendChild(main);

		const actions = document.createElement('div');
		actions.className = 'hist-actions';
		if (item.state === 'complete') {
			const openBtn = document.createElement('button');
			openBtn.type = 'button';
			openBtn.textContent = L('histOpen', 'Open file');
			openBtn.addEventListener('click', () => openHistoryItem(item, openBtn));
			actions.appendChild(openBtn);
		}
		if (item.state !== 'inProgress') {
			const againBtn = document.createElement('button');
			againBtn.type = 'button';
			againBtn.textContent = L('histRedownload', 'Download again');
			againBtn.addEventListener('click', () => redownloadHistoryItem(item, againBtn));
			actions.appendChild(againBtn);
		}
		li.appendChild(actions);
		historyList.appendChild(li);
	}
}

async function openHistoryItem(item, btn) {
	if (btn) { btn.disabled = true; }
	try {
		const resp = await chrome.runtime.sendMessage({ type: 'openFile', historyId: item.id });
		if (resp && resp.ok) {
			if (btn) {
				btn.textContent = '✓';
				clearTimeout(btn._histTimer);
				btn._histTimer = setTimeout(() => { btn.textContent = L('histOpen', 'Open file'); btn.disabled = false; }, 1500);
			}
		} else {
			setStatus(L('histOpenError', 'Could not open the file (it may no longer exist).', (resp && resp.error) || ''));
			if (btn) btn.disabled = false;
		}
	} catch (e) {
		setStatus(L('histOpenError', 'Could not open the file (it may no longer exist).', (e && e.message) || e));
		if (btn) btn.disabled = false;
	}
}

async function redownloadHistoryItem(item, btn) {
	if (btn) { btn.disabled = true; }
	try {
		const resp = await chrome.runtime.sendMessage({ type: 'redownload', historyId: item.id });
		if (!resp || !resp.ok) {
			setStatus(L('histNoRedownload', 'This download can no longer be repeated.', (resp && resp.error) || ''));
			if (btn) btn.disabled = false;
			return;
		}
		// The background started the transfer; it is now part of the
		// history's live state — refresh so the row shows "in progress".
		await fetchHistory();
	} catch (e) {
		setStatus(L('histNoRedownload', 'This download can no longer be repeated.', (e && e.message) || e));
		if (btn) btn.disabled = false;
	}
}

if (historyBtn) {
	historyBtn.addEventListener('click', () => {
		if (historyVisible()) {
			// Back to the videos: re-scan (cheap, and the row states are
			// re-read from the content scripts either way).
			if (historyView) historyView.hidden = true;
			if (audioNote) audioNote.hidden = !audioOnly;
			main();
			return;
		}
		const listEl = $('#list');
		const emptyEl = $('#empty');
		if (listEl) listEl.hidden = true;
		if (emptyEl) emptyEl.hidden = true;
		if (audioNote) audioNote.hidden = true;
		historyView.hidden = false;
		if (!historyItems) fetchHistory();
		else renderHistory();
	});
}
if (historyClear) {
	historyClear.addEventListener('click', async () => {
		try {
			const resp = await chrome.runtime.sendMessage({ type: 'clearHistory' });
			if (resp && resp.ok) {
				historyItems = [];
				renderHistory();
				setStatus(L('histCleared', 'History cleared.'));
			}
		} catch { /* the background is unreachable */ }
	});
}
if (historyBack) {
	historyBack.addEventListener('click', () => {
		if (historyView) historyView.hidden = true;
		if (audioNote) audioNote.hidden = !audioOnly;
		main();
	});
}

/* A download that starts or settles while the history is open changes a
   row's state: refresh on every downloads-API change (guarded — the test
   sandboxes may have no downloads API at all). */
try {
	if (chrome.downloads && chrome.downloads.onChanged && typeof chrome.downloads.onChanged.addListener === 'function') {
		chrome.downloads.onChanged.addListener(() => {
			if (historyVisible()) fetchHistory();
		});
	}
} catch { /* no downloads API (sandbox) */ }

/* Interface language changed (options page): re-translate this page and
   re-render whatever view is showing (the row labels, the history rows,
   the status line are all L()-translated at render time). Guarded: the
   test sandboxes neither load the i18n file nor fire this. */
try {
	if (I18N && chrome.storage && chrome.storage.onChanged
		&& typeof chrome.storage.onChanged.addListener === 'function') {
		chrome.storage.onChanged.addListener((changes, area) => {
			if (area !== 'local' || !changes || !changes.settings) return;
			const nv = changes.settings.newValue;
			if (!nv || !('language' in nv) || !nv.language) return; // not our key
			I18N.reinit(document).then(() => {
				if (historyVisible()) {
					if (historyItems) renderHistory();
					else fetchHistory();
				} else {
					main(); // re-render the video list (labels, buttons, rows)
				}
			}).catch(() => { });
		});
	}
} catch { /* no storage/onChanged (sandbox): the settings page still works */ }

/* Resolve the interface language BEFORE the first paint (the options page
   does the same): the stored language must apply when the popup opens,
   not only when it is changed while a popup is already open. A dictionary
   that cannot be read keeps the markup's English text either way. */
if (I18N && typeof I18N.init === 'function') {
	I18N.init(document).then(() => { main(); }).catch(() => { main(); });
} else {
	main();
}

/* The side panel outlives the page: it stays open when the user reloads
   the page or switches tabs, and a plain popup would be closed by then
   anyway — so only in the panel do we re-scan on our own (the refresh
   button works in both). */
if (IN_SIDE_PANEL) {
	try {
		if (chrome.tabs && typeof chrome.tabs.onUpdated === 'object' && chrome.tabs.onUpdated.addListener) {
			chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
				if (!info || info.status !== 'complete' || !tab) return;
				if (!activeTab || tabId !== activeTab.id) return;
				if (!/^https?:/i.test(tab.url || '')) return;
				main();
			});
		}
		if (chrome.tabs && typeof chrome.tabs.onActivated === 'object' && chrome.tabs.onActivated.addListener) {
			chrome.tabs.onActivated.addListener((info) => {
				chrome.tabs.query({ active: true, windowId: info.windowId }).then(([tab]) => {
					if (!tab || (activeTab && tab.id === activeTab.id)) return;
					main();
				}).catch(() => { });
			});
		}
	} catch { /* older Chrome: the refresh button still works */ }
}

async function loadSettings() {
	try {
		const { settings } = await chrome.storage.local.get('settings');
		const s = settings || {};
		audioOnly = !!s.audioOnly;
		filenamePattern = String(s.filenamePattern || '');
		siteFolders = !!s.siteFolders;
		audioFormat = s.audioFormat === 'mp3' ? 'mp3' : 'wav';
		maxConcurrent = Math.max(1, Math.min(4, Number(s.maxConcurrent) || 1));
		hideDuplicates = !!s.hideDuplicates; // hideHidden is applied by the content script
		fullCapture = !!s.fullCapture; // default for the per-row stream toggle
		blockedSites = Array.isArray(s.blockedSites) ? s.blockedSites : [];
		liveMode = !!s.liveMode;
		if (audioNote) audioNote.hidden = !audioOnly;
		// The note names the format that will actually be saved.
		if (audioOnly && audioNote && audioNote.textContent) {
			audioNote.textContent = L('popAudioNote', '♪ Audio-only mode: videos are saved as .$1 — pick the format in Settings', audioExt());
		}
	} catch {
		audioOnly = false;
	}
}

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
		setStatus(L('popUnsupported', 'This extension only works on regular web pages.'));
		showEmpty(L('popUnsupportedHint', 'Open a normal http(s) page with videos, then click the extension icon.'));
		return;
	}

	await loadSettings(); // before renderList: the button label depends on it

	// Blocked sites: the extension is off there (the content scripts are
	// too) — a clear notice instead of scanning a page that will answer
	// with empty lists.
	if (siteIsBlocked()) {
		log('site is blocked in Settings -> showing the disabled notice');
		setStatus(L('popDisabled', 'Disabled on this site.'));
		showSiteBlocked();
		return;
	}

	setStatus(L('popScanning', 'Scanning…'));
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
			return {
				videos: resp.videos.map((v) => ({ ...v, frameId: frame.frameId })),
				hiddenCount: Number(resp.hiddenCount) || 0, // dropped by the content script's filter
			};
		})
	);

	const failedCount = results.filter((r) => r.status === 'rejected').length;
	const fulfilled = results.filter((r) => r.status === 'fulfilled');
	const videos = fulfilled.flatMap((r) => r.value.videos);
	// How many of the page's videos the content scripts hid (zero-size
	// players): it explains an otherwise-empty list below.
	const hiddenCount = fulfilled.reduce((n, r) => n + (r.value.hiddenCount || 0), 0);
	for (const v of videos) {
		// Weighted pick over the page's candidate names (see pickBestTitle);
		// falls back to the tab title when the page offers no candidates.
		const t = pickBestTitle(v);
		v.title = t.text;
		v.titleFromPage = t.fromPage;
	}

	/* hideDuplicates: the same source in two frames (an iframe and the top
	   page embedding the same file) would otherwise be two rows. An
	   identical URL is always the same file — a blob: URL can only point at
	   one blob — so exact-src dedup is safe; rows without a source cannot be
	   compared and stay. The first occurrence (top frame first) wins. */
	let duplicatesHidden = 0;
	if (hideDuplicates) {
		const seen = new Set();
		const kept = [];
		for (const v of videos) {
			const src = v.src;
			if (src) {
				if (seen.has(src)) { duplicatesHidden++; continue; } // an earlier row already carries it
				seen.add(src);
			}
			kept.push(v);
		}
		videos.length = 0;
		videos.push(...kept);
	}

	/* {index} / {frame} pattern tokens: the row's position in the final
	   list, and the host of the frame the video lives in (the tab's host
	   for the top frame). Attached here, after dedup, so indices count the
	   list the user actually sees. */
	videos.forEach((v, i) => { v.index = String(i + 1).padStart(2, '0'); });
	const hostByFrame = new Map();
	for (const f of frames) {
		try {
			const h = new URL(f.url).hostname;
			if (h) hostByFrame.set(f.frameId, h);
		} catch { /* frame URL unavailable */ }
	}
	for (const v of videos) v.frameHost = hostByFrame.get(v.frameId) || tabHostname;

	log(`merged: ${videos.length} video(s) total, ${failedCount}/${frames.length} frame(s) failed` +
		` (filtered: ${hiddenCount} hidden, ${duplicatesHidden} duplicate)`);

	if (videos.length === 0 && failedCount === frames.length) {
		log('all frames failed -> showing reload hint');
		showReloadHint();
		return;
	}
	renderList(videos, hiddenCount + duplicatesHidden);
}

/* ---------------- title selection ----------------
   The content script sends the candidate names with a DOM-derived weight:
   heading level (h1 > h2 > h3 > ...), above the video beats below, the
   closer a candidate sits to the video the higher it is rated, a label or
   link tied directly to the <video> element is rated extra high, and an
   element whose id/class names a title ("video-title", "playerTitle") is
   scored like an h1 heading. On top
   of that we add bonuses for names that resemble the source file name or
   the tab title, then keep the highest-weighted candidate.

   The filename bonus is deliberately the strongest signal: the file's own
   name is the ground truth of what the file is, so a candidate matching it
   must win over every DOM heuristic (level / relatedness / position /
   closeness, which together can swing by ~200+). The tab title is weaker
   evidence and stays a secondary bonus. */

const TITLE_FILENAME_BONUS = 250;
const TITLE_TABTITLE_BONUS = 50;

/** Similarity of two names, 0..1: a character-bigram Dice coefficient
    times a length-coverage factor, computed on the normalized (lower-cased,
    punctuation- and space-free) text. The coverage factor keeps short
    fragments from scoring high — "OnlyFans" inside a long title scores ~0.02,
    so a name only scores high when it covers most of the other string. */
function textSimilarity(a, b) {
	const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
	const x = norm(a), y = norm(b);
	if (!x || !y) return 0;
	if (x === y) return 1;
	if (x.length < 2 || y.length < 2) return 0;
	const bigrams = (s) => {
		const m = new Map();
		for (let i = 0; i + 1 < s.length; i++) {
			const g = s.slice(i, i + 2);
			m.set(g, (m.get(g) || 0) + 1);
		}
		return m;
	};
	const A = bigrams(x), B = bigrams(y);
	let overlap = 0;
	for (const [g, n] of A) if (B.has(g)) overlap += Math.min(n, B.get(g));
	const dice = (2 * overlap) / (x.length + y.length - 2);
	const coverage = Math.min(x.length, y.length) / Math.max(x.length, y.length);
	return dice * coverage;
}

function pickBestTitle(video) {
	const cands = Array.isArray(video.titleCandidates) ? video.titleCandidates : [];
	if (!cands.length) return { text: tabTitle || 'video', fromPage: false };

	// What the name should look like, per the source URL
	// (e.g. "my-vacation.mp4" and its stem "my-vacation").
	const fileBase = video.kind === 'url' ? baseNameFromUrl(video.src) : null;
	const fileStem = fileBase ? fileBase.replace(/\.[a-z0-9]{2,5}$/i, '') : null;

	let best = null;
	for (const c of cands) {
		if (!c || !c.text) continue;
		let w = c.domWeight || 0;
		const sFile = Math.max(
			fileBase ? textSimilarity(c.text, fileBase) : 0,
			fileStem ? textSimilarity(c.text, fileStem) : 0,
		);
		w += TITLE_FILENAME_BONUS * sFile;
		w += TITLE_TABTITLE_BONUS * textSimilarity(c.text, tabTitle);
		if (!best || w > best.w) best = { text: c.text, w };
	}
	if (!best) return { text: tabTitle || 'video', fromPage: false };
	log(`pickBestTitle: "${best.text}" (weight ${best.w.toFixed(1)})` +
		(cands.length > 1 ? ` over ${cands.length - 1} other candidate(s)` : ''));
	return { text: best.text, fromPage: true };
}

/* ---------------- rendering ---------------- */

/** Per-row, popup-lifetime choices — never persisted (they die with the
    view, like the per-video audio toggle): the user's rename of the
    derived filename, and the video object the row was rendered from
    (Download-all works on rows, not on a video list). */
const filenameOverride = new WeakMap(); // row (li) -> name the user typed
const rowVideo = new WeakMap();         // row (li) -> video object

function renderList(videos, filteredCount = 0) {
	const list = $('#list');
	list.innerHTML = '';
	if (!videos.length) {
		list.hidden = true;
		log('renderList: empty list');
		setStatus(L('popNoVideos', 'No videos detected on this page.'));
		showEmpty(filteredCount
			? L('popHidden', '$1 video(s) were found but hidden by the list filters (hidden/zero-size players, videos with no source, and/or duplicates) — change that in Settings.', filteredCount)
			: L('popNoVideosHint', 'No <video> elements were found on this page.'));
		return;
	}
	list.hidden = false;
	hideEmpty();
	// In live mode the page keeps being watched: the status line tells the
	// user that rows will appear here without a re-scan.
	if (liveMode) setStatus(L('popLive', 'Live: new videos are added to the list automatically'));
	log(`renderList: rendering ${videos.length} row(s)`);
	for (const video of videos) {
		log(`  row -> frameId=${video.frameId} id=${video.id} kind=${video.kind}` +
			` src=${(video.src || '').slice(0, 80)}... title="${video.title}"`);
		const row = makeRow(video);
		list.appendChild(row);
		hydrateRowExtras(video, row); // cached-first thumbnail + size (async)
	}
}

/** Paint the row's computed values (the URL-video thumbnail and the size
    badge), cached-first: a value computed by a PREVIOUS popup open of the
    same video (same src) is painted immediately, so a re-opened popup does
    not flash the placeholder / drop the size badge; otherwise the usual
    fetch/probe runs and stores its answer for the next open. A changed src
    invalidates the cache entry, so a quality switch re-fetches. Blob:/MSE
    thumbnails are the content script's (already in video.thumbnail) and go
    through the push path, so they are left alone here. */
async function hydrateRowExtras(video, row) {
	if (!row || typeof row.querySelector !== 'function') return; // stub row
	if (!(video.kind === 'url' && /^https?:/i.test(video.src || ''))) return;
	const k = rowCache.key(video.frameId, video.id);
	const thumb = row.querySelector('.thumb');
	const badges = row.querySelector('.badges');
	if (!video.thumbnail && thumb) {
		const cached = await rowCache.get(rowCache.thumbStore, k);
		if (cached && cached.src === video.src && cached.url) {
			if (!thumb.isConnected) return; // popup closed / row re-rendered meanwhile
			setThumbImage(thumb, cached.url);
			log(`thumbnail restored from cache for "${k}"`);
		} else {
			maybeFetchThumbnail(video, thumb);
		}
	}
	if (!video.size && badges) {
		const cached = await rowCache.get(rowCache.sizeStore, k);
		if (cached && cached.src === video.src && cached.size) {
			if (!badges.isConnected) return; // popup closed / row re-rendered meanwhile
			addSizeBadge(badges, cached.size);
			log(`size ${formatBytes(cached.size)} restored from cache for "${k}"`);
		} else {
			maybeFetchSize(video, badges);
		}
	}
}

/* ---------------- stream manifests (HLS / DASH) ----------------
   A video whose source is a manifest (an .m3u8 playlist or a .mpd file)
   is downloaded through the background (the only context that can fetch
   it cross-origin): listStreamVariants parses the manifest into the
   selectable qualities, and downloadStream fetches the chosen variant's
   segments. These helpers find the manifest URL in the row's data and
   fill the quality picker. */

const MANIFEST_URL_RE = /\.(m3u8|mpd)(\?|#|$)/i;

/** The row's manifest URL (the content script reports it as
    video.manifestUrl; the src / sources list is the fallback), or null
    when the row is a plain file. */
function manifestUrlFor(video) {
	const cands = [
		video.manifestUrl,
		video.src,
		...(Array.isArray(video.sources) ? video.sources : []),
	];
	for (const u of cands) {
		if (typeof u === 'string' && MANIFEST_URL_RE.test(u)) return u;
	}
	return null;
}

/** A short label for a variant in the picker: resolution, then bitrate,
    then the video codec (H.264 / HEVC / VP9 / AV1). */
function qualityLabel(v) {
	const parts = [];
	if (v && v.resolution) parts.push(String(v.resolution));
	if (v && v.bandwidth) {
		const mbps = Math.round(Number(v.bandwidth) / 1000 / 100) / 10;
		parts.push(`${mbps} Mbps`);
	}
	const codecs = String((v && v.codecs) || '').toLowerCase();
	if (codecs) {
		if (codecs.includes('av01')) parts.push('AV1');
		else if (codecs.includes('vp9')) parts.push('VP9');
		else if (codecs.includes('hevc') || codecs.includes('hvc1') || codecs.includes('hev1')) parts.push('HEVC');
		else if (codecs.includes('avc1')) parts.push('H.264');
	}
	return parts.length ? parts.join(' ') : (v && v.label ? String(v.label) : 'variant');
}

/** Fill the row's quality picker from the background's manifest parse.
    The temporary "Loading…" option is dropped either way; on failure the
    picker keeps "Best available" (the background still picks one) and the
    status line says why. The tab/frame ride along so the worker can read
    the manifest in the PAGE's context first (its identity passes a
    hotlink gate that 403s the worker's own fetch). Guarded: the test
    stubs' elements are plain objects, so every DOM operation degrades to
    a no-op. */
function fillQualityPick(sel, manifestUrl, loadingOpt, frameId) {
	(async () => {
		let resp = null;
		try {
			resp = await chrome.runtime.sendMessage({
				type: 'listStreamVariants',
				url: manifestUrl,
				tabId: activeTab ? activeTab.id : null,
				frameId: (typeof frameId === 'number') ? frameId : 0,
			});
		} catch (e) {
			logErr('listStreamVariants failed:', (e && e.message) || e);
		}
		// Row re-rendered or the popup closed: the select is gone.
		try {
			if (typeof sel.isConnected === 'boolean' && !sel.isConnected) return;
		} catch { /* stub elements have no isConnected */ }
		const removeLoading = () => {
			if (!loadingOpt) return;
			try { if (typeof sel.removeChild === 'function') sel.removeChild(loadingOpt); } catch { }
			if (loadingOpt.parentElement === sel && Array.isArray(sel.children)) {
				const i = sel.children.indexOf(loadingOpt);
				if (i >= 0) sel.children.splice(i, 1);
				loadingOpt.parentElement = null;
			}
		};
		const variants = (resp && resp.ok && Array.isArray(resp.variants)) ? resp.variants : [];
		for (const v of variants) {
			try {
				const opt = document.createElement('option');
				opt.value = v.url || v.label || '';
				opt.textContent = qualityLabel(v);
				sel.appendChild(opt);
			} catch { /* stub element: skip */ }
		}
		removeLoading();
		try { sel.disabled = false; } catch { }
		if (!variants.length) {
			const why = (resp && resp.error) ? `: ${resp.error}` : '';
			setStatus(L('streamError', 'Could not read the stream\'s qualities') + why);
		}
	})().catch(() => { /* a picker failure must never break the row */ });
}

function makeRow(video) {
	const li = document.createElement('li');
	li.className = 'row';
	li.dataset.frameId = video.frameId; // for applyPushedThumbnail() row matching
	li.dataset.vidId = video.id;
	rowVideo.set(li, video); // Download-all works on rows, not on a video list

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
		log(`no thumbnail yet for "${video.title}" — will be swapped in async` +
			` (byte-prefix fetch for URL videos, content-script push for blob:/MSE)`);
	}


	/* Line 1 of the row's right side: the video title and its info badges
	   (the select checkbox and the thumbnail sit to the left, the
	   checkboxes / buttons line and the Download button below — see the
	   .row-main layout in popup.css). */
	const head = document.createElement('div');
	head.className = 'row-head';

	const title = document.createElement('div');
	title.className = 'title';
	title.textContent = video.title;
	title.title = video.title; // hover caption with the full title when it's clipped

	// The filename badge always exists (a rename can un-hide it later) but
	// is only shown when it differs from the title above — otherwise it
	// just repeats the title. A different name (e.g. a direct file URL that
	// will need renaming after the download) is worth showing on its own.
	const filename = displayedFilename(li, video);
	const filenameBadgeEl = badge(filename, 'filename');
	filenameBadgeEl.hidden = filenameIsTitle(filename, video.title);
	if (filenameBadgeEl.hidden) {
		log(`filename badge hidden: "${filename}" repeats the title`);
	}
	/* Richer row metadata: besides kind / duration / size, the row now
	   carries the decoded resolution, whether the video has an audio track
	   (so an audio-only save can be ruled out UP FRONT instead of failing
	   mid-download), the codecs detected in an MSE stream, and a DRM flag
	   when the page uses EME (a captured stream of such a player would be
	   encrypted garbage). All of it is reported by the content script;
	   unknown values simply show no badge. */
	const badges = document.createElement('div');
	badges.className = 'badges';
	badges.append(
		badge(kindLabel(video.kind)),
		...(video.duration ? [badge(formatDuration(video.duration))] : []),
		...(video.resolution ? [badge(video.resolution, 'info')] : []),
		...(video.hasAudio === true ? [badge(L('popAudioBadge', '♪ audio'), 'info')] : []),
		...(video.hasAudio === false ? [badge(L('popNoAudioBadge', 'no audio'), 'warn')] : []),
		...(() => { const c = codecLabel(video.mimeTypes); return c ? [badge(c, 'info')] : []; })()
	);
	if (video.drm) {
		const drm = badge(L('popDrmBadge', 'DRM'), 'warn');
		drm.title = L('popDrmTip', 'This page uses DRM (EME). Stream data captured from a DRM-protected player is encrypted and will not play — only non-DRM videos on the page can be saved.');
		badges.appendChild(drm);
	}
	badges.append(
		...(video.size ? [badge(formatBytes(video.size), 'size')] : []),
		filenameBadgeEl
	);

	/** Re-point the badge at whatever the row's name is now (a rename
	    committed in the inline editor wins over the derived one). */
	function refreshFilenameBadge() {
		const name = displayedFilename(li, video);
		filenameBadgeEl.textContent = name;
		filenameBadgeEl.title = name;
		filenameBadgeEl.hidden = filenameIsTitle(name, video.title);
	}

	head.append(title, badges);

	const btn = document.createElement('button');
	btn.className = 'download';
	// The initial state/label is applied after the row is assembled (see
	// below): saveModeFor() reads the row's audio toggles through the DOM,
	// and the pause button is looked up via the row.
	btn.addEventListener('click', () => {
		// While a download is in flight this button IS the cancel button —
		// the row is the user's only handle on the in-flight transfer.
		if (btn.classList && btn.classList.contains('cancel')) {
			cancelDownload(btn, video, li);
			return;
		}
		downloadRow(btn, li, video);
	});

	/* Per-video audio options — offered only when the video is NOT known
	   to have no audio track: a silent video cannot yield an audio file,
	   so its row carries no audio options at all (the "no audio" badge
	   says why) instead of a guaranteed-failing decode step. "audio"
	   overrides the global audio-only setting (it defaults to it and
	   resets with it on every re-render — refresh button or a new popup
	   open); "also audio" saves the video AND a separate audio file in
	   one click (the background decodes the audio track at the end) and
	   is off by default. Both are deliberately kept in the popup's DOM
	   only, so they never outlive the current view, and they are mutually
	   exclusive: a video has one primary output, so selecting one DISABLES
	   the other (it greys out) — uncheck it to enable the other again. */
	let audioToggle = null;
	let audioCb = null;
	let alsoToggle = null;
	let alsoCb = null;
	if (video.hasAudio !== false) {
		audioToggle = document.createElement('label');
		audioToggle.className = 'audio-toggle';
		audioCb = document.createElement('input');
		audioCb.type = 'checkbox';
		audioCb.checked = audioOnly;
		audioCb.title = L('popAudioTip', 'Save this video as audio only (.wav/.mp3)');
		const audioSpan = document.createElement('span');
		audioSpan.textContent = L('popAudioToggle', 'Only Audio');
		audioToggle.append(audioCb, audioSpan);

		alsoToggle = document.createElement('label');
		alsoToggle.className = 'also-toggle';
		alsoCb = document.createElement('input');
		alsoCb.type = 'checkbox';
		alsoCb.checked = false;
		alsoCb.title = L('popAlsoTip', 'Also save a separate audio file (.wav/.mp3) alongside the video');
		const alsoSpan = document.createElement('span');
		alsoSpan.textContent = L('popAlsoToggle', 'Also Save Audio');
		alsoToggle.append(alsoCb, alsoSpan);

		// Keep the button label in step; terminal states and the in-flight
		// "Cancel" state keep their own labels.
		const refreshIdleLabel = () => {
			if (!btn.disabled && !btn.classList.contains('error') && !btn.classList.contains('cancel')) {
				btn.textContent = idleButtonLabel(btn);
			}
		};
		// Mutually exclusive, expressed by disabling: selecting one greys
		// out (disables) the other, and unchecking it re-enables the other.
		const syncToggles = () => {
			audioCb.disabled = alsoCb.checked;
			alsoCb.disabled = audioCb.checked;
			refreshIdleLabel();
		};
		audioCb.addEventListener('change', syncToggles);
		alsoCb.addEventListener('change', syncToggles);
		syncToggles(); // apply the initial disable state (the global setting)
	}

	// Per-video "full capture" override (stream rows only): defaults to
	// the global setting and resets with it on every re-render, like the
	// audio toggle. It asks the content script to drive the player
	// through the remaining timeline before shipping the capture.
	let fullCapToggle = null;
	if (video.kind === 'blob') {
		fullCapToggle = document.createElement('label');
		fullCapToggle.className = 'fullcap-toggle';
		const fcCb = document.createElement('input');
		fcCb.type = 'checkbox';
		fcCb.checked = !!fullCapture;
		fcCb.title = L('popFullCapTip', 'Drive the player to the end first, so the whole stream is captured (takes longer)');
		const fcSpan = document.createElement('span');
		fcSpan.textContent = L('popFullCap', 'full capture');
		fullCapToggle.append(fcCb, fcSpan);
	}

	// Source picker (only when the video has more than one selectable
	// source): resolveSrc silently takes the first, so offer the rest and
	// let the user choose. The chosen URL rides the download as srcOverride.
	let sourcePick = null;
	if (Array.isArray(video.sources) && video.sources.length > 1) {
		sourcePick = document.createElement('select');
		sourcePick.className = 'source-pick';
		sourcePick.title = L('popSourcePick', 'Choose which source to download');
		video.sources.forEach((u, i) => {
			const opt = document.createElement('option');
			opt.value = u;
			opt.textContent = sourceLabel(u, i);
			sourcePick.appendChild(opt);
		});
	}

	// Quality picker (only when the video's source is a stream manifest,
	// .m3u8/.mpd): the background parses the manifest and offers the
	// selectable variants; 'auto' (the default) takes the highest
	// bandwidth. The choice rides the downloadStream message instead of
	// the content-script path.
	let qualityPick = null;
	const manifestUrl = manifestUrlFor(video);
	if (manifestUrl) {
		qualityPick = document.createElement('select');
		qualityPick.className = 'quality-pick';
		qualityPick.title = L('streamQualityTip', 'Choose which quality to download');
		const autoOpt = document.createElement('option');
		autoOpt.value = 'auto';
		autoOpt.textContent = L('streamBest', 'Best available');
		qualityPick.appendChild(autoOpt);
		const loadingOpt = document.createElement('option');
		loadingOpt.value = '__loading__';
		loadingOpt.textContent = L('streamLoading', 'Loading…');
		qualityPick.appendChild(loadingOpt);
		fillQualityPick(qualityPick, manifestUrl, loadingOpt, video.frameId);
	}

	// Per-row "save thumbnail" (always) and "save subtitles" (only when the
	// video has textTracks) — small icon buttons next to the row. The
	// subtitles are read from the page (only the content script can see the
	// element's cues) and saved as .vtt through the background.
	const extra = document.createElement('div');
	extra.className = 'row-extras';
	const thumbSave = document.createElement('button');
	thumbSave.className = 'thumb-save';
	thumbSave.textContent = '🖼';
	thumbSave.title = L('popSaveThumb', 'Save thumbnail');
	thumbSave.addEventListener('click', () => saveThumbnail(li, video, thumbSave));
	extra.appendChild(thumbSave);
	if (video.hasSubtitles) {
		const ccSave = document.createElement('button');
		ccSave.className = 'cc-save';
		ccSave.textContent = 'CC';
		ccSave.title = L('popSaveSubs', 'Save subtitles (.vtt)');
		ccSave.addEventListener('click', () => saveSubtitles(li, video, ccSave));
		extra.appendChild(ccSave);
	}

	// Per-row select checkbox so Download-all is not all-or-nothing. When
	// any row is checked, Download-all takes only the checked rows; when
	// none are, it keeps the old "all idle rows" behavior.
	const selCb = document.createElement('input');
	selCb.type = 'checkbox';
	selCb.className = 'row-select';
	selCb.title = L('popInclude', 'Include this row in Download all');

	// "Rename before downloading": an inline editor for the derived
	// filename, in its own line under the row. Temporary like the audio
	// toggle — it dies with the row (never persisted). Enter / Save / blur
	// commit; Escape / ✕ close without changes.
	const renameWrap = document.createElement('div');
	renameWrap.className = 'rename';
	renameWrap.hidden = true;
	const renameInput = document.createElement('input');
	renameInput.type = 'text';
	renameInput.className = 'rename-input';
	renameInput.spellcheck = false;
	renameInput.placeholder = L('popRenamePlaceholder', 'Filename (the extension follows the settings)');
	const renameSave = document.createElement('button');
	renameSave.className = 'rename-save';
	renameSave.textContent = L('popSave', 'Save');
	renameSave.title = L('popUseName', 'Use this name');
	const renameClose = document.createElement('button');
	renameClose.className = 'rename-close';
	renameClose.textContent = '✕';
	renameClose.title = L('popKeepName', 'Keep the derived name');
	renameWrap.append(renameInput, renameSave, renameClose);

	const closeRename = (commit) => {
		if (renameWrap.hidden) return;
		const v = renameInput.value.trim();
		if (commit && v) {
			filenameOverride.set(li, v);
			refreshFilenameBadge();
			log(`row renamed to "${v}"`);
		}
		renameWrap.hidden = true;
	};
	renameSave.addEventListener('click', () => closeRename(true));
	renameClose.addEventListener('click', () => closeRename(false));
	renameInput.addEventListener('keydown', (ev) => {
		if (ev.key === 'Enter') closeRename(true);
		else if (ev.key === 'Escape') closeRename(false);
	});
	renameInput.addEventListener('blur', () => closeRename(true));

	const renameBtn = document.createElement('button');
	renameBtn.className = 'rename-open';
	renameBtn.textContent = '✎';
	renameBtn.title = L('popRename', 'Rename before downloading');
	renameBtn.addEventListener('click', () => {
		renameInput.value = displayedFilename(li, video);
		renameWrap.hidden = false;
		if (renameInput.focus) renameInput.focus();
	});

	// Progress bar below the video's row. Hidden unless this video is
	// downloading (and briefly after, to show the end state). Its width
	// tracks the real transfer — see the "download progress" section.
	// Above the bar sits a one-line speed/ETA readout ("2.4 MB/s · 12s
	// left"), shown only while there is something to say.
	const progressMeta = document.createElement('div');
	progressMeta.className = 'progress-meta';
	progressMeta.hidden = true;
	const progress = document.createElement('div');
	progress.className = 'progress';
	progress.hidden = true;
	const fill = document.createElement('div');
	fill.className = 'fill';
	progress.appendChild(fill);

	/* The right side of the row is three stacked lines (see popup.css):
	   (1) title + badges, (2) the optional checkboxes and buttons,
	   (3) the Download button (Pause/Resume beside it while in flight).
	   The select checkbox and the thumbnail stay on the left; the rename
	   editor, the speed/ETA readout and the progress bar span the row's
	   full width below (their flex-basis: 100% wrapping in .row is
	   unchanged). */
	const controls = document.createElement('div');
	controls.className = 'row-controls';
	if (audioToggle) controls.append(audioToggle, alsoToggle); // no-audio rows: none
	if (fullCapToggle) controls.appendChild(fullCapToggle); // stream rows only
	if (sourcePick) controls.appendChild(sourcePick);
	if (qualityPick) controls.appendChild(qualityPick); // manifest rows only
	controls.append(extra, renameBtn);

	// Pause / resume the in-flight download (the background is the
	// authority and answers whether the pause applied — a path that
	// cannot be paused says so in the button's title). Hidden except
	// while this row is downloading: applyStatusToButton toggles it.
	// It shares the Download/Cancel line and wears its style (see the
	// .pause-toggle rules in popup.css).
	const pauseBtn = document.createElement('button');
	pauseBtn.className = 'pause-toggle';
	pauseBtn.textContent = '⏸';
	pauseBtn.hidden = true;
	pauseBtn.title = L('popPause', 'Pause');
	pauseBtn.addEventListener('click', () => togglePause(pauseBtn, video));

	const action = document.createElement('div');
	action.className = 'row-action';
	action.append(pauseBtn, btn);

	const main = document.createElement('div');
	main.className = 'row-main';
	main.append(head, controls, action);

	const children = [selCb, thumb, main, renameWrap, progressMeta, progress];
	li.append(...children);
	applyStatusToButton(btn, video.status);
	if (video.status && video.status.state === 'downloading') {
		startProgressBar(li);
		// A download paused BEFORE this popup opened must start its
		// button in the "resume" state — the background is the truth for
		// that. (A popup that initiated the download knows its own
		// button already.) Guarded: no receiver (sandbox, worker asleep)
		// just leaves the button at "pause".
		try {
			const p = chrome.runtime.sendMessage({ type: 'getPauseState', videoId: video.id });
			if (p && typeof p.then === 'function') {
				p.then((st) => {
					if (!st || !st.paused) return;
					const b = li.querySelector && li.querySelector('.pause-toggle');
					if (b && !b.classList.contains('busy')) {
						b.textContent = '▶';
						b.title = L('popResume', 'Resume');
						b.classList.add('paused');
					}
				}).catch(() => { });
			}
		} catch { /* no runtime at all: nothing to probe */ }
	}
	return li;
}

/** The save mode a click on this button would use: 'audio' (audio only),
    'both' (video + a separate audio file), or 'video' (the video alone).
    The row's per-video toggles win over the global audio-only setting; the
    "also audio" toggle is always off by default. The two toggles are
    mutually exclusive, so at most one of audio/both is ever active. A row
    WITHOUT audio options (a known no-audio video) always saves the video,
    whatever the global audio-only setting says. */
function saveModeFor(btn) {
	const row = btn.closest && btn.closest('.row');
	const audioCb = row && row.querySelector('.audio-toggle input');
	if (!audioCb) return 'video'; // no audio options on this row
	const audioOn = audioCb.checked;
	const alsoCb = row && row.querySelector('.also-toggle input');
	const alsoOn = !!(alsoCb && alsoCb.checked);
	if (audioOn) return 'audio';
	if (alsoOn) return 'both';
	return 'video';
}

/** The button label for a save mode. */
function saveModeLabel(mode) {
	if (mode === 'audio') return L('popAudio', 'Audio');
	if (mode === 'both') return L('popVideoAudio', 'Video + Audio');
	return L('popDownload', 'Download');
}

/** The idle (not in flight, not terminal) label for this button. */
function idleButtonLabel(btn) {
	return saveModeLabel(saveModeFor(btn));
}

/** The audio-only mode a click on this button would use (kept for the
    call sites that only care whether the primary output is audio). */
function audioModeFor(btn) {
	return saveModeFor(btn) === 'audio';
}

/** Set the download button from the video's stored status. The status
    lives in the content script's in-memory state, so a download that is
    still running (or finished / failed) while the popup was closed is
    still shown correctly on the next open. */
function applyStatusToButton(btn, status) {
	const st = status || { state: 'idle' };
	const row = (btn.closest && btn.closest('.row')) || null;
	// The pause/resume handle belongs to in-flight rows only.
	const pauseBtn = row && row.querySelector ? row.querySelector('.pause-toggle') : null;
	btn.classList.remove('done', 'error', 'cancel');
	btn.disabled = false;
	btn.title = '';
	// The mode (video / audio / video+audio) decides the up-front label.
	btn.textContent = idleButtonLabel(btn);
	if (pauseBtn) {
		pauseBtn.hidden = st.state !== 'downloading';
		if (st.state !== 'downloading') {
			pauseBtn.disabled = false;
			pauseBtn.classList.remove('paused'); // a later retry starts fresh
		} else if (!pauseBtn.classList.contains('busy')
			&& !pauseBtn.classList.contains('paused')) {
			// A fresh in-flight row starts un-paused (a download that was
			// already paused is corrected by the getPauseState probe at
			// render time; an in-progress pause is kept as-is).
			pauseBtn.disabled = false;
			pauseBtn.textContent = '⏸';
			pauseBtn.title = L('popPause', 'Pause');
		}
	}
	if (st.state === 'downloading') {
		// The button doubles as the cancel button while the transfer is
		// in flight — it stays enabled, and clicking it cancels.
		btn.textContent = L('popCancel', 'Cancel');
		btn.classList.add('cancel');
	} else if (st.state === 'done') {
		btn.textContent = L('popSaved', '✓ Saved');
		btn.disabled = true;
		btn.classList.add('done');
		btn.title = st.filename || '';
	} else if (st.state === 'error') {
		btn.textContent = L('popRetry', 'Retry');
		btn.classList.add('error');
		btn.title = st.error || '';
	}
	// Row-level state: the cancel settle guard reads it (see
	// cancelDownload) so a late "done" always wins over a local "canceled".
	// A terminal state also ends the "initiated" mark: the attempt this
	// popup started has settled, so pushes may apply again (and a retry
	// re-sets the mark in downloadRow).
	if (row && row.dataset) {
		row.dataset.state = st.state;
		if (st.state !== 'downloading') row.dataset.initiated = '';
	}
}

function badge(text, cls = '') {
	const b = document.createElement('span');
	b.className = `badge ${cls}`.trim();
	b.textContent = text;
	b.title = text;
	return b;
}

/** True when `filename` is just `title` with a file extension tacked on —
    i.e. it adds nothing beyond the title already shown above, so the
    filename badge would only repeat it. Compared case-, punctuation- and
    extension-insensitively. Returns false when there is no usable title,
    so the filename badge still shows as the only name. */
function filenameIsTitle(filename, title) {
	const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
	const t = norm(title);
	if (!t) return false;
	return norm(String(filename || '').replace(/\.[a-z0-9]{2,5}$/i, '')) === t;
}

/** The name to surface in the filename badge. For a directly linked file
    this is the file's own name — the last path segment of its URL (e.g.
    "18cc6223-….mp4") — because that is what the file actually is and what it
    lands in Downloads as, and it is typically a name that will need renaming.
    buildFilename() would collapse to the display title here and hide the real
    name, so the file's own name is preferred. Streams (and direct files whose
    URL has no usable name) fall back to buildFilename()'s rules. */
function displayFilename(video) {
	if (video.kind === 'url') {
		const src = baseNameFromUrl(video.src);
		if (src) return src;
	}
	return buildFilename(video);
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
	p.textContent = L('popReloadHint', 'Could not reach the page. If you just installed the extension, reload the page first.');
	const btn = document.createElement('button');
	btn.textContent = L('popReload', 'Reload page');
	btn.addEventListener('click', () => { chrome.tabs.reload(activeTab.id); window.close(); });
	el.append(p, btn);
}

/** True when this tab's host is on the blocked-sites list (a host entry
    also covers its subdomains — bank.example.com blocks app.bank.example.com). */
function siteIsBlocked() {
	const h = (tabHostname || '').toLowerCase();
	if (!h) return false;
	return blockedSites.some((b) => {
		b = String(b).toLowerCase();
		if (!b) return false;
		return h === b || h.endsWith('.' + b);
	});
}

function showSiteBlocked() {
	$('#list').hidden = true;
	const el = $('#empty');
	el.hidden = false;
	el.textContent = '';
	const p = document.createElement('p');
	p.textContent = L('popBlocked', 'The extension is disabled on this site (it is on the blocked-sites list). Nothing here is read or reported.');
	const btn = document.createElement('button');
	btn.textContent = L('popOpenSettings', 'Open Settings');
	btn.addEventListener('click', () => chrome.runtime.openOptionsPage());
	el.append(p, btn);
}

/* ---------------- filename rules ----------------
   The rules (sanitize / reserved names / built-in rules / pattern
   expansion) live in shared/naming.js — the content script uses the SAME
   implementation for the right-click context-menu download, so both name
   a file identically (one code path, no drift). These are thin wrappers
   that add the popup's context (tab title / hostname) and the
   audio-format setting. Preference order:
	 1. Name of the video, from nearby page elements (label / heading / ...)
	 2. Name of the source file (only for directly linked files, not streams)
	 3. Tab title
	 4. Hostname + timestamp */

const __sharedNaming = NAMING; // alias: the wrappers below delegate to it

function sanitizeFilename(name) { return __sharedNaming.sanitizeFilename(name); }

/** Sanitized name, or null if empty / forbidden (rejects "file", "con.txt", "LPT1", ...) */
function usableBase(name) { return __sharedNaming.usableBase(name); }

function extensionFor(mime) { return __sharedNaming.extensionFor(mime); }

/** The audio-only output format the settings page chose. */
function audioExt() {
	return audioFormat === 'mp3' ? 'mp3' : 'wav';
}

function ensureAudioName(filename, ext) { return __sharedNaming.ensureAudioName(filename, ext); }

/** `name` sanitized and checked against the forbidden/reserved names,
    with a file extension appended when it has none; null when the name
    is unusable. */
function nameWithExt(name, ext) { return __sharedNaming.nameWithExt(name, ext); }

/** Expand the configured filename pattern for this video (delegated to
    the shared rules — the pattern and the tab context are this page's
    part). Tokens: {title} {host} {frame} {date} {time} {resolution}
    {duration} {size} {index} {ext} — see shared/naming.js. */
function expandFilenamePattern(video, ext) {
	return __sharedNaming.expandFilenamePattern(video, ext, filenamePattern, { tabTitle, tabHostname });
}

/** The file's name for this row right now (no folder prefixes — those
    are download-location details, not part of the name): the user's
    inline rename wins, then the configured pattern, then the built-in
    rules. */
function displayedFilename(row, video) {
	const ext = extensionFor(video.mime) || 'mp4';
	if (row) {
		const override = filenameOverride.get(row);
		if (override) {
			const n = nameWithExt(override, ext);
			if (n) return n;
		}
	}
	if (filenamePattern.trim()) return expandFilenamePattern(video, ext);
	return buildFilename(video);
}

/** The file to request for this row: the display name, with the audio
    format's extension swapped in for audio-only saves and the hostname
    subfolder prefixed when site folders are on (the background prefixes
    the configured download folder on top of that). */
function finalFilename(row, video, audio) {
	let name = displayedFilename(row, video);
	if (audio) name = ensureAudioName(name, audioExt());
	return siteFolders && tabHostname ? `${tabHostname}/${name}` : name;
}

function baseNameFromUrl(src) { return __sharedNaming.baseNameFromUrl(src); }
function timestamp() { return __sharedNaming.timestamp(); }

/** Built-in filename rules for this video (delegated to the shared
    implementation — page name, then source file name, then tab title,
    then hostname+timestamp; see shared/naming.js). */
function buildFilename(video) {
	const out = __sharedNaming.buildFilename(video, { tabTitle, tabHostname });
	log(`buildFilename -> "${out}"`);
	return out;
}


/* ---------------- row value cache (chrome.storage.session) ----------------
   The popup is a fresh document on every open: anything it computes itself
   (the byte-prefix thumbnail of a URL video, the size probe) is gone on
   close, so a re-opened popup re-computes it — the row flashes the
   placeholder and the size badge re-appears late. Caching the computed
   value in chrome.storage.session (keyed by frameId:vidId, stamped with the
   video's src) lets the next open paint it immediately, and a changed src
   invalidates the entry so a quality switch re-fetches. Session storage
   survives the popup close/re-open but not a browser restart — exactly the
   window these values matter in. Guarded: sandboxes without session
   storage just skip the cache and re-fetch as before. */
const rowCache = {
	ok: (() => {
		try {
			return !!(typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
				&& typeof chrome.storage.session.get === 'function'
				&& typeof chrome.storage.session.set === 'function');
		} catch { return false; }
	})(),
	thumbStore: 'pvRowThumbs', // { "frameId:vidId": { src, url } }
	sizeStore: 'pvRowSizes',   // { "frameId:vidId": { src, size } }
	key: (frameId, vidId) => `${frameId}:${vidId}`,
	async get(store, k) {
		if (!this.ok) return null;
		try {
			const out = await chrome.storage.session.get(store);
			const e = out && out[store];
			return (e && e[k]) || null;
		} catch { return null; }
	},
	async set(store, k, val) {
		if (!this.ok) return;
		try {
			const out = await chrome.storage.session.get(store);
			const e = (out && out[store] && typeof out[store] === 'object') ? out[store] : {};
			e[k] = val;
			// light cap: a long session over many pages must not grow it forever
			const keys = Object.keys(e);
			if (keys.length > 300) {
				for (const old of keys.slice(0, keys.length - 300)) delete e[old];
			}
			await chrome.storage.session.set({ [store]: e });
		} catch { /* best-effort: a failure just means a re-fetch next open */ }
	},
};


/* ---------------- late thumbnails ----------------
   This is the placeholder-swap path for URL videos: the list arrives
   without a thumbnail, the row shows the placeholder, and this fetch runs
   async — cross-origin videos without CORS would taint the page's canvas,
   so the background fetches a small byte prefix in the extension context
   (bypasses CORS with the host permission) and we decode the
   first frame here — a blob from our own origin never taints the canvas.
   blob:/MSE videos instead get their frame pushed in by the content
   script (see the videoThumbnailReady listener). */

// Keyed by "frameId:vidId", NOT the bare video id: the bare id repeats
// across frames (v1 in frame 0 and v1 in frame 1 are different elements)
// and would clobber each other here, so a permission grant would retry
// only one of the pending thumbnails.
const thumbRetries = new Map(); // "frameId:vidId" -> { url, thumb }

/* Fetch sizes for the background thumbnail path:
   step 1 — small head; enough for faststart MP4s / WebM.
   step 2 — bigger head plus the file's tail; the background splices the
            moov atom (MP4 index) out of the tail when it sits at the end.
   (Head+tail stay under the 16 MiB background cap so the message —
    bytes plus their base64 copy — fits the 64 MiB message limit.) */
const THUMB_STEPS = [
	{ head: 2 * 1024 ** 2, tail: 0 },
	{ head: 8 * 1024 ** 2, tail: 8 * 1024 ** 2 },
];

function maybeFetchThumbnail(video, thumb) {
	if (!thumb || !(video.kind === 'url' && /^https?:/i.test(video.src || ''))) return;
	const key = progressKey(video.frameId, video.id);
	thumbRetries.set(key, { url: video.src, thumb });
	fetchThumbnail(key, video.src, thumb);
}

async function requestThumbBytes(url, step) {
	const send = () => chrome.runtime.sendMessage({
		type: 'videoThumbnail',
		url,
		maxBytes: step.head,
		tailBytes: step.tail || undefined,
	});
	let resp;
	try {
		resp = await send();
	} catch (e) {
		logErr(`thumbnail request failed: ${(e && e.message) || e}`);
		return null;
	}
	if (resp && resp.error === 'no-host-permission') {
		// One-time prompt (the browser remembers the decision). The popup
		// holds the user gesture that opened it.
		const granted = await ensureHostPermission();
		if (granted) {
			try { resp = await send(); } catch { resp = null; }
		}
	}
	return resp;
}

function setThumbImage(thumb, dataUrl) {
	thumb.innerHTML = '';
	const img = document.createElement('img');
	img.src = dataUrl;
	img.alt = '';
	img.referrerPolicy = 'no-referrer';
	img.addEventListener('error', () => { thumb.textContent = '🎬'; });
	thumb.appendChild(img);
}

/* Thumbnails that become ready in the content script (blob:/MSE videos
   whose first frame only arrived after the list was taken) are pushed
   through the background — swap them into a row still showing the
   placeholder. A row that already has a real thumbnail (the byte-prefix
   path got there first) keeps it. */
chrome.runtime.onMessage.addListener((msg) => {
	if (!msg || typeof msg.type !== 'string') return;
	if (msg.type === 'videoThumbnailReady') {
		if (msg.frameId == null || !msg.id || !msg.thumbnail) return;
		applyPushedThumbnail(msg.frameId, msg.id, msg.thumbnail);
	} else if (msg.type === 'videoDownloadProgress') {
		// Pushed by the background (with the sender's frame id) as a
		// download transfers. A direct delivery from the content script
		// has no frameId and is skipped — only the relayed one applies.
		if (msg.frameId == null || !msg.videoId) return;
		applyPushedProgress(msg.frameId, msg.videoId, msg.received, msg.total);
	} else if (msg.type === 'videoDownloadState') {
		if (msg.frameId == null || !msg.id || !msg.status) return;
		applyPushedState(msg.frameId, msg.id, msg.status);
	} else if (msg.type === 'videoLiveAdded') {
		// Live mode: a content script saw a NEW <video> element on the
		// page and pushed its snapshot (the background tags it with the
		// sender's frame id, like the other relays).
		if (!msg.video || msg.video.id == null) return;
		if (msg.frameId != null) msg.video.frameId = msg.frameId;
		addLiveVideo(msg.video);
	}
});

/** Live mode: append a row for a video that appeared on the page after
    the initial scan, without re-rendering — the rows already there keep
    their toggles, renames and progress. The same per-row setup the
    initial render applies runs here: title selection, thumbnail and
    size fetch, and the duplicate rule the user configured. */
function addLiveVideo(video) {
	if (!liveMode) return; // a late push after the setting was switched off
	if (video.id == null) return;
	const list = $('#list');
	if (!list) return;
	const rows = Array.from(list.querySelectorAll('.row'));
	// Already rendered (same id), or — when the user wants duplicates
	// collapsed — an existing row that already carries this source.
	if (list.querySelector(`.row[data-vid-id="${video.id}"]`)) return;
	if (hideDuplicates && video.src) {
		for (const r of rows) {
			const v = rowVideo.get(r);
			if (v && v.id !== video.id && v.src === video.src) return;
		}
	}
	const t = pickBestTitle(video);
	video.title = t.text;
	video.titleFromPage = t.fromPage;
	video.index = String(rows.length + 1).padStart(2, '0');
	if (!video.frameHost) video.frameHost = tabHostname;
	list.hidden = false;
	hideEmpty();
	const row = makeRow(video);
	list.appendChild(row);
	hydrateRowExtras(video, row); // cached-first thumbnail + size (async)
	setStatus(L('popLiveAdded', 'Live: added "$1"', video.title || 'video'));
	log(`live mode: added row for frame ${video.frameId} video ${video.id} "${video.title}"`);
}

function applyPushedThumbnail(frameId, id, dataUrl) {
	// Note: li.dataset.frameId / .vidId create the dashed attributes
	// data-frame-id / data-vid-id (camelCase <-> dash mapping), so the
	// selector must use the dashed names.
	const row = document.querySelector(`.row[data-frame-id="${frameId}"][data-vid-id="${id}"]`);
	if (!row) return;
	const thumb = row.querySelector('.thumb');
	if (!thumb || thumb.querySelector('img')) return; // a real thumbnail is already in
	setThumbImage(thumb, dataUrl);
	log(`pushed thumbnail swapped in for frame ${frameId} video ${id}`);
}

const isBytes = (x) => x !== null && typeof x === 'object' &&
	typeof x.byteLength === 'number' && typeof x.slice === 'function';

function base64ToBytes(b64) {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function pickThumbBytes(resp) {
	// Raw bytes first; some browsers mangle typed arrays in message
	// responses, in which case the base64 copy survives the trip.
	if (isBytes(resp.data)) return resp.data;
	if (typeof resp.dataB64 === 'string') return base64ToBytes(resp.dataB64);
	const describe = (x) => x === null || x === undefined
		? String(x)
		: (typeof x === 'object' && x.constructor ? x.constructor.name + `(${typeof x})` : typeof x);
	throw new Error(`no usable bytes in response (data: ${describe(resp.data)}, dataB64: ${describe(resp.dataB64)})`);
}

async function fetchThumbnail(id, url, thumb) {
	const hexHead = (bytes) => {
		try {
			return Array.from(bytes.slice(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
		} catch {
			return '(unreadable)';
		}
	};
	let lastError = null;
	for (let i = 0; i < THUMB_STEPS.length; i++) {
		const step = THUMB_STEPS[i];
		const resp = await requestThumbBytes(url, step);
		if (!resp) { lastError = lastError || 'no response from background'; break; }
		if (!resp.ok) { lastError = resp.error || 'unknown error'; break; } // hard failure: retrying won't help

		let bytes;
		try {
			bytes = pickThumbBytes(resp);
		} catch (e) {
			log(`thumbnail: step ${i + 1}: ${e.message}`);
			break;
		}

		const r = await drawFirstFrame(bytes, resp.mime);
		if (r.dataUrl) {
			if (!thumb.isConnected) return; // popup closed / row re-rendered
			thumbRetries.delete(id);
			setThumbImage(thumb, r.dataUrl);
			// Remember the drawn frame so a re-opened popup paints it at once
			// (stamped with the src, so a changed source re-fetches).
			rowCache.set(rowCache.thumbStore, id, { src: url, url: r.dataUrl });
			log(`thumbnail drawn (head ${step.head / 1048576} MiB${step.tail ? ' + tail' : ''}) for "${id}"`);
			return;
		}
		lastError = r.error || 'could not decode a first frame';
		// Magic bytes reveal what the server actually sent back
		// (66 74 79 70 = "ftyp" -> real MP4; 3c 68 74 6d 6c = "<html" -> not a video).
		log(`thumbnail: step ${i + 1} did not yield a frame — ${lastError}; first bytes: ${hexHead(bytes)}; content-type: ${resp.mime || 'unknown'}`);
	}
	log(`thumbnail unavailable for "${id}": ${lastError}`);
	// Stays in thumbRetries in case the permission is granted later.
}

/** Decode the first frame of `data` (a byte prefix of a video) into a
    JPEG data URL, using a hidden <video> in this (extension) document.
    Resolves { dataUrl, error }: dataUrl is null when no frame could be
    drawn; error says why (media error code, timeout, ...). */
function drawFirstFrame(data, mime) {
	return new Promise((resolve) => {
		let objectUrl;
		try {
			objectUrl = URL.createObjectURL(new Blob([data], { type: mime || 'video/mp4' }));
		} catch {
			resolve({ dataUrl: null, error: 'could not create blob' });
			return;
		}
		const v = document.createElement('video');
		v.muted = true;
		v.playsInline = true;
		v.preload = 'auto';
		v.style.display = 'none';
		v.src = objectUrl;

		let settled = false;
		let mediaError = null;
		const finish = (dataUrl) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { v.pause(); } catch { }
			URL.revokeObjectURL(objectUrl);
			if (v.parentNode) v.parentNode.removeChild(v);
			resolve({
				dataUrl,
				error: mediaError || (dataUrl ? null : 'timed out before any frame was decoded'),
			});
		};
		const timer = setTimeout(() => finish(null), 8000);

		const tryDraw = () => {
			if (v.readyState < 2) return; // HAVE_CURRENT_DATA
			try {
				const w = v.videoWidth || 320;
				const h = v.videoHeight || 180;
				const scale = Math.min(1, 160 / w);
				const c = document.createElement('canvas');
				c.width = Math.max(2, Math.round(w * scale));
				c.height = Math.max(2, Math.round(h * scale));
				c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
				finish(c.toDataURL('image/jpeg', 0.72));
			} catch {
				finish(null); // shouldn't happen: same-origin blob is never tainted
			}
		};

		v.addEventListener('loadeddata', tryDraw);
		v.addEventListener('canplay', tryDraw);
		v.addEventListener('error', () => {
			const e = v.error;
			mediaError = e ? `media error ${e.code} (${e.message || 'unknown'})` : 'media error';
			finish(null);
		});
		document.body.appendChild(v);
		v.load();
		const p = v.play(); // muted nudge to force the first frame to decode
		if (p && p.catch) p.catch(() => { });
	});
}

/* If the host permission gets granted while the popup is open (e.g. the
   user allowed it on a Download click), retry the pending thumbnails and
   file-size probes. */
chrome.permissions.onAdded.addListener(() => {
	for (const [id, job] of [...thumbRetries]) {
		fetchThumbnail(id, job.url, job.thumb);
	}
	for (const [id, job] of [...sizeRetries]) {
		fetchSize(id, job.url, job.badges);
	}
});

/* ---------------- late file sizes ----------------
   Directly linked videos only report their size in response headers, which
   the page context cannot read cross-origin. The background probes with a
   HEAD / single-byte range (same host permission as the
   thumbnails); the size badge appears as soon as the answer arrives, and
   stays absent when the server does not say. */

// Same "frameId:vidId" key as thumbRetries (see the note there): the bare
// video id repeats across frames and would clobber pending probes.
const sizeRetries = new Map(); // "frameId:vidId" -> { url, badges }

function maybeFetchSize(video, badges) {
	if (!badges) return;
	const key = progressKey(video.frameId, video.id);
	sizeRetries.set(key, { url: video.src, badges });
	fetchSize(key, video.src, badges);
}

async function requestSize(url) {
	const send = () => chrome.runtime.sendMessage({ type: 'videoSize', url });
	let resp;
	try {
		resp = await send();
	} catch (e) {
		logErr(`size request failed: ${(e && e.message) || e}`);
		return null;
	}
	if (resp && resp.error === 'no-host-permission') {
		// One-time prompt (the browser remembers the decision). The popup
		// holds the user gesture that opened it.
		const granted = await ensureHostPermission();
		if (granted) {
			try { resp = await send(); } catch { resp = null; }
		}
	}
	return resp;
}

async function fetchSize(id, url, badges) {
	const resp = await requestSize(url);
	if (!resp || !resp.ok) {
		log(`size unknown for "${id}": ${(resp && resp.error) || 'no response from background'}`);
		return; // stays in sizeRetries in case the permission is granted later
	}
	if (!badges.isConnected) return; // popup closed / row re-rendered
	sizeRetries.delete(id);
	addSizeBadge(badges, resp.size);
	// Remember the probed size so a re-opened popup shows the badge at once
	// (stamped with the src, so a changed source re-probes).
	rowCache.set(rowCache.sizeStore, id, { src: url, size: resp.size });
	log(`size ${formatBytes(resp.size)} for "${id}"`);
}

function addSizeBadge(badges, size) {
	if (badges.querySelector('.badge.size')) return; // a duplicate probe already answered
	const b = badge(formatBytes(size), 'size');
	// Keep the badge order: kind, duration, size, filename.
	badges.insertBefore(b, badges.querySelector('.badge.filename') || null);
}

/* ---------------- downloading ---------------- */

const HOST_ORIGINS = ['http://*/*', 'https://*/*'];

/** The background-fetch path (name-guaranteed) needs the host
    permission. chrome.permissions.request only works from a user gesture,
    so ask here — inside the Download click handler — before the download
    starts. One-time: Chrome remembers the user's decision. Concurrent asks
    (thumbnails + size probes fire together on popup open) are coalesced
    into a single prompt. */
let hostPermRequest = null;
async function ensureHostPermission() {
	if (hostPermRequest) return hostPermRequest;
	hostPermRequest = (async () => {
		try {
			if (await chrome.permissions.contains({ origins: HOST_ORIGINS })) return true;
			const granted = !!(await chrome.permissions.request({ origins: HOST_ORIGINS }));
			log(granted ? 'host permission granted' : 'host permission declined');
			return granted;
		} catch (e) {
			log('host permission request failed:', (e && e.message) || e);
			return false;
		} finally {
			hostPermRequest = null;
		}
	})();
	return hostPermRequest;
}

/** A FAILED download is always worth a system notification (a closed
    popup would hide the error) — but that needs the optional
    "notifications" permission. chrome.permissions.request only works from
    a user gesture, so ask inside the Download click, seconds before a
    failure could need it. One prompt: concurrent asks (download-all) are
    coalesced into one, and Chrome remembers the decision afterwards. */
let notifyPermRequest = null;
async function ensureNotifyPermission() {
	if (notifyPermRequest) return notifyPermRequest;
	notifyPermRequest = (async () => {
		try {
			if (chrome.permissions && typeof chrome.permissions.request === 'function') {
				if (await chrome.permissions.contains({ permissions: ['notifications'] })) return true;
				const granted = !!(await chrome.permissions.request({ permissions: ['notifications'] }));
				log(granted ? 'notifications permission granted' : 'notifications permission declined');
				return granted;
			}
		} catch (e) {
			log('notifications permission request failed:', (e && e.message) || e);
			return false;
		} finally {
			notifyPermRequest = null;
		}
	})();
	return notifyPermRequest;
}

/* ---------------- per-row saves: thumbnail / subtitles ----------------
   These reuse the background's saveFile handler (the same chrome.downloads
   funnel as a video, so the folder / conflict / save-as settings apply).
   The subtitle text comes from the page (only the content script can read
   the element's cues); the thumbnail is the row's decoded first frame. */

/** The background saveFile handler, with the one-time host-permission
    prompt + retry (it only matters for a remote URL, but the prompt is
    harmless for text / dataUrl saves that never trigger it). */
async function saveFileViaBackground(base) {
	const send = () => chrome.runtime.sendMessage({ type: 'saveFile', ...base });
	let resp;
	try {
		resp = await send();
	} catch (e) {
		throw new Error((e && e.message) || L('popSaveFailed', 'Save failed'));
	}
	if (resp && resp.error === 'no-host-permission') {
		// One-time prompt (the browser remembers the decision). The popup
		// holds the user gesture that opened it.
		const granted = await ensureHostPermission();
		if (granted) {
			try { resp = await send(); } catch { resp = null; }
		}
	}
	if (!resp) throw new Error(L('popSaveFailed', 'Save failed') + ' (no response from the background)');
	if (!resp.ok) throw new Error(resp.error || L('popSaveFailed', 'Save failed'));
	return resp;
}

/** Small button states for the per-row save buttons (they are not the
    download button, so they get their own compact feedback). */
function setSaving(btn, label) {
	if (!btn) return;
	btn.disabled = true;
	btn.textContent = label || '…';
	btn.classList.remove('saved', 'failed');
}
function flashSaved(btn) {
	if (!btn) return;
	btn.disabled = false;
	btn.textContent = '✓';
	btn.classList.add('saved');
	clearTimeout(btn._saveTimer);
	btn._saveTimer = setTimeout(() => {
		clearTimeout(btn._saveTimer);
		btn.classList.remove('saved');
	}, 1500);
}
function showSaveError(btn, msg) {
	if (!btn) return;
	btn.disabled = false;
	btn.classList.add('failed');
	btn.title = msg || L('popSaveFailed', 'Save failed');
	setStatus(msg || L('popSaveFailed', 'Save failed'));
}

/** The thumbnail's name: the row's filename with a .jpg extension, plus
    the site subfolder when site folders are on (the background prefixes
    the configured download folder on top). */
function thumbnailFilename(row, video) {
	const stem = (displayedFilename(row, video) || '').replace(/\.[a-z0-9]{2,5}$/i, '');
	const name = (stem || 'thumbnail') + '.jpg';
	return siteFolders && tabHostname ? `${tabHostname}/${name}` : name;
}

/** A data URL for this video's first frame: the row's decoded thumbnail
    when it is already there, else (url videos only) fetch a byte prefix
    and decode a frame. Null when no frame could be produced. */
async function getThumbnailDataUrl(video, thumb) {
	if (thumb) {
		const img = thumb.querySelector('img');
		if (img && img.src && /^data:/i.test(img.src)) return img.src;
	}
	if (video.kind === 'url' && /^https?:/i.test(video.src || '') && thumb) {
		// Reuse the late-thumbnail path: it fetches the prefix, decodes a
		// first frame and swaps it into the img. (Same "frameId:vidId"
		// key as the retry map, so its delete() cleans up the right entry.)
		await fetchThumbnail(progressKey(video.frameId, video.id), video.src, thumb);
		const img = thumb.querySelector('img');
		if (img && img.src && /^data:/i.test(img.src)) return img.src;
	}
	return null;
}

/** Save this row's thumbnail (its decoded first frame) as a JPEG. */
async function saveThumbnail(row, video, btn) {
	setSaving(btn);
	try {
		const dataUrl = await getThumbnailDataUrl(video, row.querySelector('.thumb'));
		if (!dataUrl) throw new Error(L('popThumbMissing', 'No thumbnail available yet — play the video briefly and try again.'));
		await saveFileViaBackground({ dataUrl, filename: thumbnailFilename(row, video) });
		flashSaved(btn);
	} catch (e) {
		showSaveError(btn, (e && e.message) || L('popThumbError', 'Could not save the thumbnail'));
	}
}

/** Save this row's subtitle tracks (from the page's textTracks) as .vtt
    files — one per track, named <stem>.<lang|index>.vtt when there is more
    than one track. */
async function saveSubtitles(row, video, btn) {
	setSaving(btn);
	try {
		const resp = await chrome.tabs.sendMessage(
			activeTab.id,
			{ type: 'getSubtitles', id: video.id },
			{ frameId: video.frameId }
		);
		if (!resp || !resp.ok) throw new Error((resp && resp.error) || L('popSubsReadError', 'Could not read the subtitles'));
		const subs = Array.isArray(resp.subs) ? resp.subs : [];
		if (!subs.length) throw new Error(L('popNoSubs', 'This video has no subtitle content to save.'));

		const stem = ((displayedFilename(row, video) || '').replace(/\.[a-z0-9]{2,5}$/i, '') || 'subtitles');
		const prefix = (siteFolders && tabHostname) ? `${tabHostname}/` : '';
		for (let i = 0; i < subs.length; i++) {
			const s = subs[i];
			const tag = subs.length > 1 ? (s.lang || String(i + 1)) : '';
			const filename = tag ? `${prefix}${stem}.${tag}.vtt` : `${prefix}${stem}.vtt`;
			await saveFileViaBackground({ text: s.text, mime: 'text/vtt', filename });
		}
		flashSaved(btn);
	} catch (e) {
		showSaveError(btn, (e && e.message) || L('popSubsError', 'Could not save the subtitles'));
	}
}

/** A short label for a source in the row's picker: the file's own name
    when the URL has one, else its host, else a plain ordinal. */
function sourceLabel(url, i) {
	const base = baseNameFromUrl(url);
	if (base) return base;
	let host = '';
	try { host = new URL(url).hostname; } catch { }
	if (host) return host;
	return L('popSource', 'Source $1', String(i + 1));
}

/** Start (or retry) one row's download. Shared by the per-row button
    and Download-all, so both get identical naming / permission / state
    handling. */
/** The full-capture mode a click on this button would use: the row's
    per-video toggle when it has one (stream rows), else off. */
function fullCaptureModeFor(btn) {
	const row = btn.closest && btn.closest('.row');
	const cb = row && row.querySelector('.fullcap-toggle input');
	return cb ? !!cb.checked : false;
}

/** Settle the row after a successful download (any path): the button
    goes to "saved", and an audio-track failure is surfaced without
    hiding the success. */
function settleDownloadRow(btn, row, resp, filename) {
	applyStatusToButton(btn, { state: 'done', filename });
	// "Also save audio": the video is saved, but the audio track may have
	// failed to decode — surface that (the button stays "saved").
	if (resp && resp.audioError) {
		btn.title = L('popVideoSavedAudioErr', 'Video saved. Audio: $1', resp.audioError);
		setStatus(L('popSavedAudioErr', 'Saved "$1", but the audio track could not be saved: $2', filename, resp.audioError));
	}
	finishProgressBar(row, 'done');
}

async function downloadRow(btn, row, video) {
	// The row's per-video toggles win over the global setting for this
	// download (they default to the setting and reset on every re-render).
	// 'both' keeps the video's extension (the separate audio file is named
	// by the background), so finalFilename only swaps for audio-only.
	const mode = saveModeFor(btn);
	const audio = mode === 'audio';
	const alsoAudio = mode === 'both';
	// MSE streams only: drive the player through the whole timeline first.
	const fullCap = fullCaptureModeFor(btn);
	// The row's source picker (if any) wins over resolveSrc.
	const pick = row && row.querySelector && row.querySelector('.source-pick');
	const srcOverride = pick && pick.value ? pick.value : undefined;
	// Rename / pattern / site folders / audio format all resolve here,
	// so the name in the message is the name that lands on disk.
	const filename = finalFilename(row, video, audio);
	// Manifest rows (.m3u8 / .mpd) download through the background (the
	// quality picker's choice rides along); everything else goes to the
	// content script, which picks the strategy.
	const manifestUrl = manifestUrlFor(video);
	const qualityPickEl = row && row.querySelector && row.querySelector('.quality-pick');
	const quality = qualityPickEl && qualityPickEl.value ? qualityPickEl.value : 'auto';
	// Which naming rule produced the name (the row's rename control beats
	// the options-page pattern, which beats the built-in rules) — the
	// first place to look when a file lands under an unexpected name.
	const nameSource = (row && filenameOverride.has(row))
		? 'rename'
		: (filenamePattern.trim() ? 'pattern' : 'built-in');
	log(`download requested: frameId=${video.frameId} id=${video.id} kind=${video.kind} mode=${mode} fullCapture=${fullCap}` +
		`${manifestUrl ? ` manifest=${manifestUrl} quality=${quality}` : srcOverride ? ` srcOverride=${srcOverride}` : ''} filename="${filename}" nameSource=${nameSource}`);
	progressByKey.delete(progressKey(video.frameId, video.id)); // fresh start (also on retry)
	// A new attempt owns the row (a cancel's late settle — including its
	// safety-net timer — must not apply to a download that started after it).
	// "initiated" marks that THIS popup started the attempt: for such a row
	// the message response is the settle authority, and a terminal state
	// push is redundant (see applyPushedState).
	if (row && row.dataset) {
		row.dataset.attempt = String(Number(row.dataset.attempt || 0) + 1);
		row.dataset.initiated = '1';
	}
	// This attempt's stamp: a settle that arrives after a NEWER attempt has
	// started belongs to an older one and must not clobber the row.
	const attempt = row && row.dataset ? row.dataset.attempt : null;
	const ownsRow = () => attempt == null || !row || !row.dataset || row.dataset.attempt === attempt;
	applyStatusToButton(btn, { state: 'downloading', filename });
	startProgressBar(row);

	try {
		// The background-fetch step (manifest downloads always, direct
		// http(s) files sometimes) needs the host permission.
		// Ask now, while this is still a user gesture (blob:/MSE captures
		// of a plain file never need it).
		if (manifestUrl || (video.kind === 'url' && /^https?:/i.test(video.src || ''))) {
			await ensureHostPermission();
		}
		// A failure of this download is ALWAYS notified (a closed popup
		// would hide it) when the optional notifications permission is
		// available — ask for it now, while this click is still a user
		// gesture, seconds before a failure could need it. Fire-and-forget:
		// the download itself does not depend on it.
		ensureNotifyPermission().catch(() => { });

		let resp;
		if (manifestUrl) {
			// Stream path: the background parses the manifest (if the user
			// picked "auto" it picks the highest bandwidth), fetches the
			// segments and saves through the normal blob funnel — folder,
			// conflict, save-as, audio, notifications, history all apply.
			// The tab/frame ride along so the worker fetches the manifest
			// and segments in the PAGE's context first (a hotlink-gated
			// CDN that 403s the extension's requests still serves the
			// page's), with the worker fetch as the fallback.
			// expectFallback: this row can still be captured from its
			// player (an MSE video without DRM), so a manifest failure is
			// INTERMEDIATE — the worker must not fire its failure notice
			// now (the follow-up capture settles the notice either way:
			// its own success notice, or the content script's backstop if
			// that fails too).
			const captureFallbackEligible = !!(video && video.kind === 'blob' && !video.drm);
			resp = await chrome.runtime.sendMessage({
				type: 'downloadStream',
				manifestUrl,
				variant: quality,
				filename,
				videoId: video.id,
				frameId: video.frameId,
				audioOnly: audio,
				alsoAudio,
				tabId: activeTab ? activeTab.id : null,
				expectFallback: captureFallbackEligible,
			});
		} else {
			resp = await chrome.tabs.sendMessage(
				activeTab.id,
				{ type: 'downloadVideo', id: video.id, filename, audioOnly: audio, alsoAudio, fullCapture: fullCap, srcOverride },
				{ frameId: video.frameId }
			);
		}
		log('download response:', resp);
		if (!resp || !resp.ok) throw new Error((resp && resp.error) || L('popDownloadFailed', 'Download failed'));
		if (ownsRow()) settleDownloadRow(btn, row, resp, filename);
	} catch (err) {
		logErr('download failed:', err.message || err);
		// A newer attempt owns the row: its state wins over this stale one.
		if (!ownsRow()) return;
		// The manifest path failed (a server that refuses the extension's
		// requests — usually a 403 hotlink gate — or a manifest nobody
		// can re-fetch). If this row is a MediaSource player, its bytes
		// are already captured as they play — the one path a refusal
		// cannot block: capture the full stream from the player instead.
		// A deliberate cancel is not a failure to work around, and DRM
		// rows are out (their media is sealed in the CDM, so there is
		// nothing to capture).
		const isCancel = /cancel/i.test(String((err && err.message) || err || ''));
		if (manifestUrl && !isCancel && video && video.kind === 'blob' && !video.drm
				&& activeTab && activeTab.id != null) {
			setStatus(L('streamCaptureFallback',
				'The server refused the direct download — capturing the full stream from the player instead (it plays to the end; you can cancel any time).'));
			log('manifest path failed — falling back to the player capture (fullCapture)');
			applyStatusToButton(btn, { state: 'downloading', filename });
			startProgressBar(row);
			try {
				const resp = await chrome.tabs.sendMessage(
					activeTab.id,
					{ type: 'downloadVideo', id: video.id, filename, audioOnly: audio, alsoAudio, fullCapture: true, srcOverride },
					{ frameId: video.frameId }
				);
				if (!resp || !resp.ok) throw new Error((resp && resp.error) || L('popDownloadFailed', 'Download failed'));
				log('capture fallback response:', resp);
				if (ownsRow()) settleDownloadRow(btn, row, resp, filename);
				return;
			} catch (err2) {
				logErr('capture fallback failed:', err2.message || err2);
				// fall through: the original error is the row's final state
			}
		}
		applyStatusToButton(btn, { state: 'error', error: (err && err.message) || String(err) });
		finishProgressBar(row, 'error');
	}
}

/** Cancel this video's in-flight download (any path: chunk stream,
    browser download, background fetch). The background does the actual
    stop; the row settles when the normal state machinery reports the
    outcome. A local "canceled" is applied only if nothing else settles
    the row first — a download that finished a hair earlier must still
    show as saved. */
function cancelDownload(btn, video, row) {
	if (!row || !video || video.id == null) return;
	btn.disabled = true; // one cancel request per click
	btn.textContent = L('popCanceling', 'Cancel…');
	// This cancel belongs to the row's CURRENT attempt only: a retry that
	// starts later bumps row.dataset.attempt, so this cancel's late settle
	// (the response round-trip, the 5 s safety net) must not apply to it.
	const attempt = row.dataset ? row.dataset.attempt : null;
	const settle = () => {
		if (!row.dataset || row.dataset.state !== 'downloading') return; // already settled
		if (attempt != null && row.dataset.attempt !== attempt) return; // a newer attempt owns the row
		applyStatusToButton(btn, { state: 'error', error: L('errCanceled', 'Download was canceled.') });
		finishProgressBar(row, 'error');
	};
	try {
		Promise.resolve(chrome.runtime.sendMessage({ type: 'cancelDownload', videoId: video.id }))
			.catch(() => { })
			.then(settle);
		// The content script may still be driving a full capture — the
		// background cannot stop that, only the driver can. Best-effort:
		// no content script (or a page that went away) means nothing to
		// stop, and the background cancel above still applies.
		try {
			chrome.tabs.sendMessage(
				activeTab.id,
				{ type: 'cancelDownload', videoId: video.id },
				{ frameId: video.frameId }
			).catch(() => { });
		} catch { }
	} catch {
		settle();
	}
	// Safety net: a frozen tab would never settle on its own. A real
	// settlement after this point overwrites the local state anyway.
	setTimeout(settle, 5000);
}

/** Pause or resume this row's in-flight download (any path: the
    background pauses the browser download, holds a chunk job's incoming
    bytes, or gates a fetch loop). The background is the authority and
    answers whether the pause applied; when it cannot (the transfer
    already settled, a path without a gate, already in that state) the
    reason lands in the button's title. */
async function togglePause(pauseBtn, video) {
	if (!video || video.id == null) return;
	// ⏸ = running -> ask to pause; ▶ = paused -> ask to resume.
	const wantPause = !pauseBtn || pauseBtn.textContent === '⏸';
	if (pauseBtn) { pauseBtn.disabled = true; pauseBtn.classList.add('busy'); }
	let res = null;
	try {
		res = await chrome.runtime.sendMessage({
			type: wantPause ? 'pauseDownload' : 'resumeDownload',
			videoId: video.id,
		});
	} catch { /* no receiver (worker asleep?) — treat as not applied */ }
	if (pauseBtn) pauseBtn.classList.remove('busy');
	if (!res || !res.ok) {
		// Not applied: say why on the button, then re-enable it.
		if (pauseBtn) {
			pauseBtn.title = (res && res.error) || L('pauseNotActive', 'This download is not active.');
			pauseBtn.disabled = false;
		}
		return;
	}
	if (pauseBtn) {
		pauseBtn.disabled = false;
		if (wantPause) {
			pauseBtn.textContent = '▶';
			pauseBtn.title = L('popResume', 'Resume');
			pauseBtn.classList.add('paused'); // the transfer is held
		} else {
			pauseBtn.textContent = '⏸';
			pauseBtn.title = L('popPause', 'Pause');
			pauseBtn.classList.remove('paused');
		}
	}
}

/** Download-all: every idle row, at most `maxConcurrent` (settings)
    transfers at once. The pool lives here — the background already
    isolates jobs, progress and keep-alive per transfer, so concurrent
    downloads are safe as long as the popup paces them. */
async function downloadAll() {
	const list = $('#list');
	const rows = [];
	if (list && list.children) {
		for (const el of list.children) {
			if (el.classList && el.classList.contains('row')) rows.push(el);
		}
	}
	// Selection (per-row checkbox): when any row is checked, Download-all
	// takes only the checked idle rows; when none are, it keeps the old
	// "all idle rows" behavior — so it is never all-or-nothing.
	const anySelected = rows.some((row) => {
		const cb = row.querySelector && row.querySelector('.row-select');
		return !!(cb && cb.checked);
	});
	const idle = rows.filter((row) => {
		const btn = row.querySelector && row.querySelector('.download');
		const video = rowVideo.get(row);
		if (!btn || !video) return false;
		if (btn.disabled) return false;
		if (btn.classList && (btn.classList.contains('done') || btn.classList.contains('cancel'))) return false;
		if (anySelected) {
			const cb = row.querySelector && row.querySelector('.row-select');
			if (!cb || !cb.checked) return false; // selection mode: checked rows only
		}
		return true;
	});
	if (!idle.length) {
		log('downloadAll: nothing to do (no idle rows)');
		return;
	}
	log(`downloadAll: ${idle.length} row(s)${anySelected ? ' (selected)' : ''}, at most ${maxConcurrent} at a time`);
	const limit = Math.max(1, Math.min(4, maxConcurrent | 0));
	let next = 0;
	const worker = async () => {
		while (next < idle.length) {
			const i = next++;
			const row = idle[i];
			const btn = row.querySelector && row.querySelector('.download');
			const video = rowVideo.get(row);
			if (!btn || !video || btn.disabled) continue; // settled in the meantime
			await downloadRow(btn, row, video);
		}
	};
	const pool = Math.min(limit, idle.length);
	await Promise.all(Array.from({ length: pool }, () => worker()));
	log('downloadAll: done');
}

/* ---------------- download progress ----------------
   The bar under each row tracks the actual transfer, whichever path runs:
     - direct browser download: the background relays chrome.downloads
       progress events;
     - chunk streams (MSE / blob: / in-page fetch): the background pushes
       the bytes it receives (for the in-page fetch the content script
       reports its reads and the background relays them);
     - background fetch: the worker streams the body and pushes its reads.
   All of them arrive here as { frameId, videoId, received, total }.
   total = 0 means the size is unknown (chunked stream) — the bar runs
   indeterminate until a total shows up. End states arrive as
   videoDownloadState (relayed by the background, same as thumbnails), so
   a popup that did not initiate the download — e.g. it was reopened
   mid-download — still lands on the finished / failed bar. */

const progressByKey = new Map(); // "frameId:vidId" -> { received, total }
const barTimers = new WeakMap(); // progress element -> pending hide timeout

const progressKey = (frameId, vidId) => `${frameId}:${vidId}`;

function rowByProgress(frameId, vidId) {
	// li.dataset.frameId / .vidId create data-frame-id / data-vid-id
	// (camelCase <-> dash mapping), so the selector uses the dashed names.
	return document.querySelector(`.row[data-frame-id="${frameId}"][data-vid-id="${vidId}"]`);
}

function applyPushedProgress(frameId, vidId, received, total) {
	const row = rowByProgress(frameId, vidId);
	if (!row) return;
	const key = progressKey(frameId, vidId);
	const prev = progressByKey.get(key);
	const now = Date.now();
	const p = {
		received: Number(received) || 0,
		// A later tick may carry no total (some paths only report it
		// once known) — keep the last one seen.
		total: Number(total) || (prev ? prev.total : 0),
		speed: prev ? prev.speed : 0, // bytes/s, smoothed
	};
	if (prev && p.received < prev.received) p.received = prev.received; // never move backwards
	/* Speed: bytes gained since the previous tick, over the elapsed time,
	   smoothed with a 50/50 EMA so one jumpy tick (or a tick burst) does
	   not make the readout bounce. Only forward movement counts. */
	if (prev && p.received > prev.received && now > prev.t) {
		const inst = (p.received - prev.received) / ((now - prev.t) / 1000);
		p.speed = prev.speed > 0 ? (prev.speed + inst) / 2 : inst;
	}
	p.t = now;
	progressByKey.set(key, p);
	paintProgressBar(row);
}

function paintProgressBar(row) {
	const bar = row.querySelector('.progress');
	if (!bar) return;
	const fill = bar.querySelector('.fill');
	const t = barTimers.get(bar);
	if (t) { clearTimeout(t); barTimers.delete(bar); }
	bar.hidden = false;
	bar.classList.remove('done', 'error', 'fade');
	paintProgressMeta(row);
	const p = progressByKey.get(progressKey(row.dataset.frameId, row.dataset.vidId));
	if (p && p.total > 0) {
		bar.classList.remove('indeterminate');
		fill.style.width = Math.min(100, (p.received / p.total) * 100).toFixed(1) + '%';
	} else {
		bar.classList.add('indeterminate');
	}
}

/** The one-line speed / ETA readout above the bar ("2.4 MB/s · 12s
    left"). Shown only while a download is in flight and there is
    something to say — no ticks yet, no total and no speed, means the
    line stays hidden (e.g. right after start, or a stalled transfer). */
function paintProgressMeta(row) {
	const meta = row && row.querySelector('.progress-meta');
	if (!meta) return;
	const p = progressByKey.get(progressKey(row.dataset.frameId, row.dataset.vidId));
	const parts = [];
	if (p && p.speed > 0) parts.push(formatBytes(p.speed) + '/s');
	if (p && p.total > 0 && p.received < p.total && p.speed > 0) {
		parts.push(etaText((p.total - p.received) / p.speed));
	}
	if (!parts.length) { meta.textContent = ''; meta.hidden = true; return; }
	meta.textContent = parts.join(' · ');
	meta.hidden = false;
}

/** Show the bar for a download that just started: indeterminate until
    the first tick with a known total arrives. No speed yet, so the
    readout line is hidden until the first ticks arrive. */
function startProgressBar(row) {
	const bar = row && row.querySelector('.progress');
	if (!bar) return;
	const fill = bar.querySelector('.fill');
	const t = barTimers.get(bar);
	if (t) { clearTimeout(t); barTimers.delete(bar); }
	bar.hidden = false;
	bar.classList.remove('done', 'error', 'fade');
	bar.classList.add('indeterminate');
	fill.style.width = '0%';
	paintProgressMeta(row);
}

/** End state: fill to 100% on success, keep the reached fill on error,
    then fade the bar out — the button keeps the final state. The
    speed/ETA line shows the last measured speed briefly, then fades
    with the bar. */
function finishProgressBar(row, kind) {
	const bar = row && row.querySelector('.progress');
	if (!bar) return;
	const fill = bar.querySelector('.fill');
	const meta = row.querySelector('.progress-meta');
	const t = barTimers.get(bar);
	if (t) { clearTimeout(t); barTimers.delete(bar); }
	bar.hidden = false;
	bar.classList.remove('indeterminate', 'done', 'error', 'fade');
	if (kind === 'done') {
		fill.style.width = '100%';
	} else if ((parseFloat(fill.style.width) || 0) < 12) {
		// no progress at all -> give the error state a visible sliver
		fill.style.width = '12%';
	}
	if (meta) {
		// Keep a last speed reading for the fade window, if there was one.
		const p = progressByKey.get(progressKey(row.dataset.frameId, row.dataset.vidId));
		if (p && p.speed > 0) { meta.textContent = formatBytes(p.speed) + '/s'; meta.hidden = false; }
		else { meta.textContent = ''; meta.hidden = true; }
	}
	bar.classList.add(kind, 'fade');
	barTimers.set(bar, setTimeout(() => {
		barTimers.delete(bar);
		if (bar.classList.contains('fade')) {
			bar.hidden = true;
			if (meta) { meta.textContent = ''; meta.hidden = true; }
		}
	}, 1200));
}

function applyPushedState(frameId, vidId, status) {
	const row = rowByProgress(frameId, vidId);
	if (!row) return;
	log(`download state for frame ${frameId} video ${vidId}: ${status.state}`);
	// A terminal push while the row is mid-download is a DUPLICATE for a
	// row this popup initiated — its own message response settles it (and
	// when that push is stale, i.e. the canceled attempt's settle landing
	// after a retry started, applying it would clobber the new attempt:
	// the row flips to "canceled" and back). Skip it; the response is the
	// authority. For a row this popup did NOT initiate (reopened mid-
	// download, right-click download) the push is the ONLY settle, so it
	// still applies — the mark is empty there.
	if ((status.state === 'done' || status.state === 'error')
		&& row.dataset && row.dataset.state === 'downloading' && row.dataset.initiated) {
		return;
	}
	const btn = row.querySelector('.download');
	if (btn) applyStatusToButton(btn, status);
	// finishProgressBar() reads the entry for its last speed reading —
	// drop it only afterwards.
	if (status.state === 'done') finishProgressBar(row, 'done');
	else if (status.state === 'error') finishProgressBar(row, 'error');
	progressByKey.delete(progressKey(frameId, vidId));
}

/* ---------------- helpers ---------------- */

function kindLabel(kind) {
	if (kind === 'url') return 'direct file';
	if (kind === 'blob') return 'blob: stream';
	return 'no source yet';
}
function formatDuration(sec) { return __sharedNaming.formatDuration(sec); }
function formatBytes(n) { return __sharedNaming.formatBytes(n); }
/** A short codec label for the row badges ("H.264 + AAC") from the MIME
    types the MSE hook recorded (e.g. "video/mp4;codecs=avc1.4d401f,
    mp4a.40.2"). Only codec tokens are labeled — a bare container MIME
    ("video/mp4") says nothing about the codec, so it yields no badge.
    null when there is nothing recognizable to show. */
function codecLabel(mimeTypes) {
	if (!Array.isArray(mimeTypes) || !mimeTypes.length) return null;
	const labels = [];
	for (const raw of mimeTypes) {
		const m = String(raw || '').toLowerCase();
		const c =
			m.includes('avc1') || m.includes('h.264') ? 'H.264'
				: m.includes('hevc') || m.includes('h.265') ? 'HEVC'
					: m.includes('vp9') ? 'VP9'
						: m.includes('av01') ? 'AV1'
							: m.includes('vp8') ? 'VP8'
								: m.includes('opus') ? 'Opus'
									: m.includes('mp4a') || m.includes('adts') || m.includes('aac') ? 'AAC'
										: m.includes('mp3') ? 'MP3'
											: null;
		if (c && !labels.includes(c)) labels.push(c);
	}
	// Keep the badge short: video codec first, then one audio codec.
	return labels.length ? labels.slice(0, 2).join(' + ') : null;
}
/** "12s left" / "3m 20s left" / "1h 05m left" for the progress readout. */
function etaText(secs) {
	secs = Math.max(0, Math.ceil(secs));
	if (secs < 60) return `${secs}s left`;
	const m = Math.floor(secs / 60);
	if (m < 60) { const s = secs % 60; return s ? `${m}m ${s}s left` : `${m}m left`; }
	const h = Math.floor(m / 60);
	const mm = m % 60;
	return mm ? `${h}h ${mm}m left` : `${h}h left`;
}
