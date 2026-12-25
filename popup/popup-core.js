/* Popup part 1 of 3 — state, bootstrap, history view, title selection.

   Loaded FIRST by popup.html (after shared/naming.js and shared/i18n.js).
   Holds the page-state consts/lets, the immediate bootstrap (listener registrations,
   the I18N init + main() call), the download-history view, the title-candidate picker
   and main()/loadSettings(). The synchronous main() fallback in the bootstrap only
   runs when i18n.js is absent — which the shipped popup.html never does.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

'use strict';

const $ = (s) => document.querySelector(s);

/* The filename rules are shared with the content script (the right-click
   context menu must name a file exactly like a row download does) —
   shared/naming.js is loaded before this file (popup.html) and attaches
   the pure functions to globalThis. */
const NAMING = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlNaming;
const MIME_EXT = NAMING.MIME_EXT;

/* i18n — shared/i18n.js (popup.html) attaches PageVideoDlI18n AND the L(key,
   fallback[, subs]) convenience wrapper to globalThis. Every user-facing string
   is written L(key, englishFallback[, subs]): the translation when available,
   the English text when not (test sandboxes never load the i18n file, so they
   keep asserting the English strings). */
const I18N = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlI18n || null;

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
let audioFormat = 'wav';  // 'wav' | 'mp3' | 'opus'
let subtitleFormat = 'vtt'; // 'vtt' | 'srt' — the options-page choice for subtitle saves
let maxConcurrent = 1;    // Download-all pool size (1..4)
let hideDuplicates = false; // collapse repeated sources (same file, several frames)
let fullCapture = false; // drive MSE players through the whole stream (per-row toggle)
let showAdvanced = false; // OFF: rows show only thumbnail, title, length, download/pause/cancel
let blockedSites = [];   // hosts where the extension is off (subdomains included)
let liveMode = false;    // the list keeps growing: new videos are pushed in as they appear

// Cloudflare's interactive-challenge code (raised by the worker / content
// script — see bg-core.js / content-download.js). Machine-consumed: it crosses
// realms as plain English; applyStatusToButton is what translates it into the
// plain-language explanation the user sees.
const ERR_CLOUDFLARE_CHALLENGE = 'ERR_CLOUDFLARE_CHALLENGE';
// Bunny Shield's interactive-challenge code (same treatment as above).
const ERR_SHIELD_CHALLENGE = 'ERR_SHIELD_CHALLENGE';

/* Small helper so all logs are easy to filter in DevTools */
const log = (...args) => console.log('[video-dl popup]', ...args);
const logErr = (...args) => console.error('[video-dl popup]', ...args);

const audioNote = $('#audioNote'); // absent in test stubs: guarded where used
$('#refresh').addEventListener('click', () => main());
$('#settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
// The help page opens as a tab (works in popup AND side-panel mode — the
// panel embeds this same page, and a tab lands in the current window).
$('#help').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('help/help.html') }));
const downloadAllBtn = $('#downloadAll');
// NB: the listener must be an ARROW WRAPPER, not the bare `downloadAll`
// identifier. An element with id="downloadAll" creates a NAMED-ACCESS
// property on window (window.downloadAll === the button element), and that
// property shadows the function declaration in popup-downloads.js until
// that later script runs. A bare `downloadAll` here would resolve to the
// BUTTON ELEMENT (named access) — and addEventListener silently accepts a
// non-callable listener, so the click would never fire. The arrow wrapper
// resolves `downloadAll` at CLICK time, by which point popup-downloads.js
// has run and window.downloadAll is the function. (Same pattern as the
// `() => main()` wrapper on the line above.)
if (downloadAllBtn) downloadAllBtn.addEventListener('click', () => downloadAll());

/* Keyboard shortcuts:
   - Ctrl+Enter: Download all videos
   - Ctrl+Shift+D: Download the first/top video
   Note: Ctrl+Shift+O to open the popup is handled by the browser's command system,
   not by this page (see manifest.json commands section). */
document.addEventListener('keydown', (ev) => {
	// Ctrl+Enter: Download all videos
	if (ev.ctrlKey && ev.key === 'Enter') {
		ev.preventDefault();
		downloadAll();
		return;
	}
	
	// Ctrl+Shift+D: Download the first/top video
	if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === 'd') {
		ev.preventDefault();
		downloadFirstVideo();
		return;
	}
});

/** Download the first video in the list (for Ctrl+Shift+D shortcut). */
function downloadFirstVideo() {
	const list = $('#list');
	if (!list || list.hidden) return;
	
	// Find the first row with a download button
	const rows = Array.from(list.querySelectorAll('.row'));
	for (const row of rows) {
		const btn = row.querySelector('.download');
		const video = rowVideo.get(row);
		if (btn && video && !btn.disabled && !btn.classList.contains('done') && !btn.classList.contains('cancel')) {
			downloadRow(btn, row, video);
			return;
		}
	}
}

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
const historySearch = $('#historySearch');
let historyItems = null;   // the last getDownloadHistory answer (cache)
let historyLoading = false;
let historyFilter = '';    // the search box's lowercased needle ('' = no filter)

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
	const all = historyItems || [];
	// The search box filters by name, client-side: the rows are already in
	// memory and the list is capped at 50 — filtering on every keystroke is
	// free. An empty filter shows everything (the histEmpty message stays for
	// a truly empty history; histNoMatches explains a filtered-to-zero one).
	const items = historyFilter
		? all.filter((item) => String((item && item.filename) || '').toLowerCase().includes(historyFilter))
		: all;
	if (historyEmpty) {
		historyEmpty.hidden = items.length > 0;
		historyEmpty.textContent = (all.length > 0 && !items.length)
			? L('histNoMatches', 'No downloads match this filter.')
			: L('histEmpty', 'No downloads yet.');
	}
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
		// Per-row Remove: forget the RECORD (the file on disk is untouched;
		// an in-flight download keeps running). Always offered — even for an
		// in-progress row, where it stops the state being shown.
		const removeBtn = document.createElement('button');
		removeBtn.type = 'button';
		removeBtn.className = 'danger';
		removeBtn.textContent = L('histDelete', 'Remove from history');
		removeBtn.title = L('histDelete', 'Remove from history');
		removeBtn.addEventListener('click', () => removeHistoryItem(item, removeBtn));
		actions.appendChild(removeBtn);
		li.appendChild(actions);
		historyList.appendChild(li);
	}
}

async function removeHistoryItem(item, btn) {
	if (btn) { btn.disabled = true; }
	try {
		const resp = await chrome.runtime.sendMessage({ type: 'deleteHistoryItem', historyId: item.id });
		if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'remove failed');
		// Drop it from the local cache too, so a re-render (the search box,
		// a language change) does not bring the row back.
		if (historyItems) historyItems = historyItems.filter((e) => e && e.id !== item.id);
		renderHistory();
	} catch (e) {
		setStatus(L('histError', 'Could not load the download history.', (e && e.message) || e));
		if (btn) btn.disabled = false;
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
if (historySearch) {
	// Client-side filter: re-render on every keystroke (the list is capped at
	// 50 rows — filtering is free). The needle is lowercased once here.
	historySearch.addEventListener('input', () => {
		historyFilter = String(historySearch.value || '').trim().toLowerCase();
		renderHistory();
	});
}

/* A download that starts or settles while the history is open changes a
   row's state: refresh on every downloads-API change (guarded — the test
   sandboxes may have no downloads API at all). DEBOUNCED: a batch of saves
   fires onChanged once per chunk/state transition and the refetch used to
   thrash (a full storage read + chrome.downloads.search + re-render per
   event); 250 ms collapses a burst into one refresh, and the trailing call
   always lands so the final state is shown. */
try {
	if (chrome.downloads && chrome.downloads.onChanged && typeof chrome.downloads.onChanged.addListener === 'function') {
		let histRefreshTimer = null;
		chrome.downloads.onChanged.addListener(() => {
			if (!historyVisible()) return;
			historyLoading = true; // a refresh is pending (the flag doubles as "don't pile up")
			try { clearTimeout(histRefreshTimer); } catch { }
			histRefreshTimer = setTimeout(() => {
				historyLoading = false;
				fetchHistory();
			}, 250);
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
		audioFormat = (s.audioFormat === 'mp3' || s.audioFormat === 'opus') ? s.audioFormat : 'wav';
		subtitleFormat = s.subtitleFormat === 'srt' ? 'srt' : 'vtt';
		maxConcurrent = Math.max(1, Math.min(4, Number(s.maxConcurrent) || 1));
		hideDuplicates = !!s.hideDuplicates; // hideHidden is applied by the content script
		fullCapture = !!s.fullCapture; // default for the per-row stream toggle
		showAdvanced = !!s.showAdvanced; // gates the row's extra badges and controls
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
	// A site extractor's title (YouTube's videoDetails.title, Vimeo's player
	// config title) is the platform's OWN name for the video — the ground
	// truth of what it IS — so it outranks every DOM-scraped candidate.
	if (video.extractorTitle) return { text: video.extractorTitle, fromPage: true };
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

