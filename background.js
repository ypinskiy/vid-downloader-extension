/* Service worker: icon state, download orchestration, byte-stream assembly. */

/* The MP3 encoder (for "audio only, MP3" output) is vendored — no CDN.
   Guarded: the worker must keep working if the file is missing. */
if (typeof importScripts === 'function') {
	try { importScripts('vendor/lame.min.js'); } catch (e) { console.warn('[video-dl bg] MP3 encoder failed to load:', e); }
}

const ICON_ON = {
	16: 'icons/icon-on-16.png', 32: 'icons/icon-on-32.png',
	48: 'icons/icon-on-48.png', 128: 'icons/icon-on-128.png',
};
const ICON_OFF = {
	16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png',
	48: 'icons/icon-off-48.png', 128: 'icons/icon-off-128.png',
};

/** jobId -> { parts, mime, filename, total, received } */
const jobs = new Map();
/** videoId -> jobId of an in-flight chunk stream (for cancel) */
const jobByVideo = new Map();
/** jobId -> its stream port (for cancel) */
const portsByJob = new Map();
/** jobId -> timer that drops a job whose stream port never connects. A
    leaked job would keep activeTransfers > 0 and pin the keep-alive
    alarm (and the whole service worker) alive for the rest of the
    worker's life, so it must not outlive a missing content script. */
const jobConnectTimers = new Map();
/** Grace period for the content script to open its stream port after
    downloadStart. Overridable from tests via a sandbox global. */
const JOB_CONNECT_TIMEOUT_MS = (typeof __JOB_CONNECT_TIMEOUT_MS === 'number' && __JOB_CONNECT_TIMEOUT_MS > 0)
	? __JOB_CONNECT_TIMEOUT_MS
	: 60 * 1000;
/** videoId -> chrome.downloads id of an in-flight browser save (for cancel) */
const browserDlByVideo = new Map();
/** videoId -> { cancelled } flag for an in-flight background fetch */
const bgFetchByVideo = new Map();
/** tabId -> Map(frameId -> videoCount) */
const frameCounts = new Map();

const isWebUrl = (url) => typeof url === 'string' && /^https?:/i.test(url);
const errMsg = (e) => (e && e.message) || String(e);

/* ---------------- settings (chrome.storage.local) ----------------
   The options page (options/options.html) writes these; downloads read
   them fresh at save time, so a change applies to the next download
   without a reload. Defaults cover a missing/unset entry. */

const DEFAULT_SETTINGS = {
	downloadFolder: '',
	audioOnly: false,
	filenamePattern: '', // '' = the built-in naming rules
	siteFolders: false,
	audioFormat: 'wav',  // 'wav' | 'mp3'
	mp3Bitrate: 192,     // kbps
	maxConcurrent: 1,    // enforced by the popup, not the worker
	conflictAction: 'uniquify', // 'uniquify' | 'overwrite' | 'prompt'
	saveAs: false,       // show the native "save as" dialog
	// List filters: applied by the content script (hideHidden) and the
	// popup (hideDuplicates), not here — kept for the canonical shape.
	hideHidden: false,
	hideDuplicates: false,
	// Full capture: the content script drives the player before shipping
	// the MSE capture (applied there, not here).
	fullCapture: false,
	// Completion notifications: the worker applies them at save time
	// (optional notifications permission).
	notifyOnComplete: false,
	// Blocked sites: the content script / popup / icon logic all read
	// this; the worker uses it to keep the icon off and ignore counts.
	blockedSites: [],
	// UI mode: where the video list is shown — the toolbar popup (the
	// default) or the docked side panel. The worker switches
	// chrome.action's popup on/off and opens the panel on icon click.
	uiMode: 'popup', // 'popup' | 'sidePanel'
	// Live mode: the content script pushes newly appearing videos to the
	// open popup (the worker relays them, tagged with the frame id).
	liveMode: false,
};

async function getSettings() {
	try {
		if (chrome.storage && chrome.storage.local && typeof chrome.storage.local.get === 'function') {
			const { settings } = await chrome.storage.local.get('settings');
			return { ...DEFAULT_SETTINGS, ...(settings || {}) };
		}
	} catch { /* storage unavailable (older builds, some tests) */ }
	return { ...DEFAULT_SETTINGS };
}

/** Prefix the configured subfolder (empty = the browser's default
    download location). chrome.downloads filenames are relative to the
    download directory, use forward slashes on every platform, and
    subfolders are created on the fly. The folder is re-validated HERE
    as well (the options page sanitizes it too, but the background is the
    last line of defense: a stored value may be stale or hand-edited) —
    only real path segments survive, so '..' and '.' cannot resolve
    outside the download directory. */
async function withDownloadFolder(filename) {
	const { downloadFolder } = await getSettings();
	const folder = String(downloadFolder || '')
		.replace(/\\/g, '/')
		.split('/')
		.filter((p) => p && p !== '.' && p !== '..')
		.join('/');
	return folder ? `${folder}/${String(filename)}` : String(filename);
}

/** Push a download-progress tick to the popup (if one is open).
    Fire-and-forget: a rejected sendMessage just means the popup is
    closed, and progress is a UI concern only. `total` of 0 means the
    size is unknown (chunked stream) — the popup shows an indeterminate
    bar in that case. */
function pushProgress(frameId, videoId, received, total) {
	if (videoId == null) return;
	chrome.runtime.sendMessage({
		type: 'videoDownloadProgress',
		frameId: typeof frameId === 'number' ? frameId : 0,
		videoId,
		received: Number(received) || 0,
		total: Number(total) || 0,
	}).catch(() => { });
}

/** The sender's frame id as a number (0 for the top frame). */
const senderFrameId = (sender) =>
	(sender && sender.tab && typeof sender.frameId === 'number') ? sender.frameId : 0;

/** How long to wait for a direct (browser-driven) download to settle.
    Deliberately lenient: on timeout we still report success — the download
    keeps running in the browser's download UI. */
const DIRECT_DOWNLOAD_WAIT_MS = 30 * 60 * 1000;

/* ---------------- keep-alive while a transfer is in flight ----------------
   MV3 can terminate a service worker ~30 s after its last event. An open
   chunk-stream port normally keeps it alive, but a long stall (throttled
   page, huge chunk read) can drop the port mid-download and kill big files.
   A periodic alarm that fires while any transfer is active keeps the worker
   alive for the whole transfer. If the worker is killed anyway (browser
   restart, extension reload), it restarts with no active transfers and the
   alarm clears itself on the next fire. */

const KEEPALIVE_ALARM = 'page-video-downloader-keepalive';
let activeTransfers = 0;

function syncKeepalive() {
	try {
		if (activeTransfers > 0) {
			chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
		} else {
			chrome.alarms.clear(KEEPALIVE_ALARM);
		}
	} catch { /* alarms API unavailable */ }
}

function beginTransfer() { activeTransfers += 1; syncKeepalive(); }
function endTransfer() { activeTransfers = Math.max(0, activeTransfers - 1); syncKeepalive(); }

chrome.alarms.onAlarm.addListener((alarm) => {
	if (!alarm || alarm.name !== KEEPALIVE_ALARM) return;
	// Firing is the point: it wakes the worker and extends its lifetime.
	if (activeTransfers === 0) chrome.alarms.clear(KEEPALIVE_ALARM);
});

/* ---------------- site blocklist (settings) ----------------
   On a blocked site the extension is off: the content script shuts
   itself down, the popup shows a notice, and here the icon stays off
   and the frame counts are ignored. A host entry also covers its
   subdomains (example.com blocks app.example.com). The list is cached;
   a change from the options page re-applies the icon state of every
   open tab, so a newly blocked site goes dark without a reload. */

let blockedHosts = [];

function hostOf(url) {
	try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isBlockedHost(url) {
	const h = hostOf(url);
	if (!h || !blockedHosts.length) return false;
	return blockedHosts.some((b) => h === b || h.endsWith('.' + b));
}

async function refreshBlockedHosts() {
	try {
		const s = await getSettings();
		blockedHosts = (Array.isArray(s.blockedSites) ? s.blockedSites : [])
			.map((h) => String(h).toLowerCase())
			.filter((h) => /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(h));
	} catch {
		blockedHosts = [];
	}
}

refreshBlockedHosts();

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local' || !changes.settings) return;
		// Switching popup <-> side panel applies immediately (no reload).
		if (changes.settings.newValue && 'uiMode' in changes.settings.newValue) {
			applyUiMode().catch(() => { });
		}
		refreshBlockedHosts().then(async () => {
			// The list may have changed under open tabs: a newly blocked
			// one must lose its icon immediately.
			try {
				const tabs = await chrome.tabs.query({});
				for (const tab of tabs) {
					if (!tab || tab.id == null || !isBlockedHost(tab.url)) continue;
					frameCounts.delete(tab.id);
					try {
						const fresh = await chrome.tabs.get(tab.id);
						await applyState(fresh, false, 0);
					} catch { /* tab may have closed meanwhile */ }
				}
			} catch { /* tabs API unavailable */ }
		}).catch(() => { });
	});
}

/* ---------------- UI mode: popup vs. side panel ----------------
   The uiMode setting picks where the video list lives: the classic
   toolbar popup (the default) or the docked side panel. The panel is a
   shell page (sidepanel/sidepanel.html) that embeds the SAME popup page,
   so both modes share one UI. Switching works by toggling the action's
   popup: with a popup set, an icon click opens it; with the popup
   removed, action.onClicked fires and we open the side panel for the
   current tab. Every API is guarded — the test sandboxes (and a
   hand-built environment) may lack them — and the manifest's
   default_popup keeps the default mode working with no worker help. */
async function applyUiMode() {
	if (typeof chrome === 'undefined' || !chrome.action) return;
	const s = await getSettings();
	const sidePanel = s.uiMode === 'sidePanel';
	try {
		if (typeof chrome.action.setPopup === 'function') {
			const p = chrome.action.setPopup({
				popup: sidePanel ? null : 'popup/popup.html',
			});
			if (p && typeof p.catch === 'function') p.catch(() => { });
		}
	} catch { /* setPopup unavailable: the manifest default stands */ }
}

if (typeof chrome !== 'undefined' && chrome.action
	&& chrome.action.onClicked && typeof chrome.action.onClicked.addListener === 'function') {
	// Fires only when the action has NO popup — i.e. uiMode is sidePanel
	// (applyUiMode removed it). Open the panel for this tab.
	chrome.action.onClicked.addListener((tab) => {
		const tabId = tab && tab.id != null ? tab.id : undefined;
		try {
			if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
				const p = chrome.sidePanel.open({ tabId });
				if (p && typeof p.catch === 'function') p.catch(() => { });
				return;
			}
		} catch { /* fall through to the tab fallback */ }
		// No sidePanel API (older Chrome / restricted environment): open
		// the same UI in a normal tab rather than doing nothing.
		try {
			const t = chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html') });
			if (t && typeof t.catch === 'function') t.catch(() => { });
		} catch { }
	});
}

applyUiMode().catch(() => { });

/* ---------------- right-click context menu ----------------
   "Download video" and "Save as audio only" on <video> elements. The
   worker cannot tell which FRAME the user right-clicked in, so on click
   it broadcasts to every frame of the tab; the frame that DID receive
   the right-click carries a fresh context-menu mark (a capture-phase
   contextmenu listener in the content script) and runs the download —
   the other frames answer "no-mark" and are ignored. Download failures
   notify through the normal backstop path (the content script's
   downloadFailedNotify), so no extra notification logic is needed here. */
function createContextMenu() {
	if (typeof chrome === 'undefined' || !chrome.contextMenus) return;
	try {
		const create = (id, title) =>
			chrome.contextMenus.create({ id, title, contexts: ['video'] });
		const done = () => {
			create('pvd-download', 'Download video');
			create('pvd-audio', 'Save as audio only');
		};
		if (typeof chrome.contextMenus.removeAll === 'function') chrome.contextMenus.removeAll(done);
		else done();
	} catch { /* contextMenus unavailable: the popup is the only UI */ }
}

createContextMenu();

if (typeof chrome !== 'undefined' && chrome.contextMenus
	&& chrome.contextMenus.onClicked && typeof chrome.contextMenus.onClicked.addListener === 'function') {
	chrome.contextMenus.onClicked.addListener(async (info, tab) => {
		if (!tab || tab.id == null) return;
		const audioOnly = info.menuItemId === 'pvd-audio';
		// Enumerate the tab's frames; fall back to the top frame when the
		// API is unavailable (single-frame tabs are the common case).
		let frames = [{ frameId: 0 }];
		try {
			if (chrome.webNavigation && typeof chrome.webNavigation.getAllFrames === 'function') {
				const all = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
				if (Array.isArray(all) && all.length) frames = all;
			}
		} catch { /* keep the top frame */ }
		const results = await Promise.allSettled(frames.map((f) =>
			chrome.tabs.sendMessage(
				tab.id,
				{ type: 'contextMenuDownload', audioOnly },
				{ frameId: f.frameId },
			).then((r) => ({ ok: !!(r && r.ok), error: r && r.error })))
		);
		if (results.some((r) => r.status === 'fulfilled' && r.value && r.value.ok)) return; // a frame took it
		// Nobody handled it (e.g. the content script is missing). If every
		// answer was a real error — most notably "the extension is
		// disabled on this site" — say so; "no-mark" from a frame that
		// wasn't right-clicked is not an error to surface.
		const errors = results
			.filter((r) => r.status === 'fulfilled' && r.value && r.value.error && r.value.error !== 'no-mark')
			.map((r) => r.value.error);
		if (errors.length) {
			notifyDownload('video', false, errors[0], null);
		}
	});
}

/* ---------------- completion notifications (optional) ----------------
   The popup may be closed when a download settles; a system notification
   makes sure the outcome — especially a failure — is not missed. A
   canceled download (a deliberate user stop) stays quiet. Two hooks: the
   browser-driven direct download (its end state is known here) and
   saveBlob() (the end state of every other path). Gated on the
   notifyOnComplete setting AND the optional notifications permission
   (checked at call time, so nobody who never enables the feature is
   ever prompted). */

function isCancelMessage(e) {
	return /cancel/i.test(String((e && e.message) || e || ''));
}

/** Translate a raw error (a downloads-API code such as SERVER_FORBIDDEN,
    an HTTP status, or a free-form message) into a sentence a user can act
    on, so the notification explains WHAT happened and — for a server
    refusal — the likely reason instead of a bare code. */
function describeError(error) {
	const raw = String((error && error.message) || error || '').trim();
	const F = (s) => s[0].toUpperCase() + s.slice(1);
	// Chrome downloads API error codes (bare, or embedded in a sentence).
	const codes = {
		SERVER_FORBIDDEN: 'the server refused the download (HTTP 403 — the site is blocking this request; it may need a fresh page, a login, or a different quality/source)',
		SERVER_RETURNED_403_ERROR: 'the server refused the download (HTTP 403 — the site is blocking this request; it may need a fresh page, a login, or a different quality/source)',
		SERVER_UNAUTHORIZED: 'the server refused the download (HTTP 401 — it requires authentication)',
		FILE_NO_SPACE: 'there is not enough free space in the download folder',
		FILE_TOO_BIG: 'the file is too large to download',
		IDENTITY_FAILURE: 'the site failed its security check (a certificate problem)',
		NETWORK_EMPTY: 'no network connection was available',
		NETWORK_CHANGED: 'the network changed while the download was running',
		CANNOT_RESUME: 'the download could not be resumed',
	};
	for (const code of Object.keys(codes)) {
		if (raw.toUpperCase().includes(code)) return F(codes[code]) + '.';
	}
	// Any path that surfaced an explicit HTTP status.
	const m = raw.match(/HTTP\s+(\d{3})/i);
	if (m) {
		const code = m[1];
		if (code === '403') return F(codes.SERVER_FORBIDDEN) + '.';
		if (code === '401') return F(codes.SERVER_UNAUTHORIZED) + '.';
		if (code === '404') return `The server could not find the file (HTTP ${code} — the link may have expired).`;
		if (code === '410') return `The server says the resource is gone (HTTP ${code} — the link has expired).`;
		if (code === '429') return `The server is rate-limiting (HTTP ${code} — wait a moment and retry).`;
		if (code === '503') return `The server is temporarily unavailable (HTTP ${code} — try again later).`;
		return `The server refused the download (HTTP ${code}).`;
	}
	return raw || 'unknown error';
}

/** videoId -> timestamp of its last failure notice. One failed download
    can be reported from two places (the background's own paths and the
    content script's backstop) within the SAME message round-trip —
    milliseconds apart — so a short window dedups that double report while
    still letting a deliberate RETRY (a later user action) notify again. */
const recentFailureNotices = new Map();
const FAILURE_NOTICE_WINDOW_MS = 5000;

/** Claim the failure-notice slot for a video. Returns false when a notice
    for the same video went out within the window (dedup: skip). */
function claimFailureNotice(videoId) {
	if (videoId == null) return true;
	const t = recentFailureNotices.get(videoId);
	if (t != null && Date.now() - t < FAILURE_NOTICE_WINDOW_MS) return false;
	recentFailureNotices.set(videoId, Date.now());
	return true;
}

async function notifyDownload(filename, ok, error, videoId) {
	try {
		// A FAILED download is a critical event the user must not miss (a
		// closed popup would hide it), so it is always surfaced when we are
		// allowed to notify — the "notify on complete" setting only gates
		// the COMPLETED notice. A canceled download (a deliberate user stop)
		// stays quiet.
		const s = await getSettings();
		if (ok && !s.notifyOnComplete) return;
		if (!ok && isCancelMessage(error)) return;
		if (typeof chrome === 'undefined' || !chrome.notifications
			|| typeof chrome.notifications.create !== 'function') return;
		if (chrome.permissions && typeof chrome.permissions.contains === 'function') {
			const granted = await chrome.permissions.contains({ permissions: ['notifications'] });
			if (!granted) return; // not enabled yet: stay silent
		}
		if (!ok && !claimFailureNotice(videoId)) return; // already noticed
		const name = String(filename || 'video').split(/[\\/]/).pop() || 'video';
		const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		chrome.notifications.create(id, {
			type: 'basic',
			iconUrl: 'icons/icon-on-128.png',
			title: ok ? 'Download complete' : 'Download failed',
			message: ok ? name : `${name}: ${describeError(error)}`,
			priority: ok ? 1 : 2,
		}).catch(() => { });
	} catch { /* notifications are best-effort: never break the save */ }
}

/* ---------------- tab icon / badge ---------------- */

async function applyState(tab, hasVideos, count) {
	try {
		await chrome.action.setIcon({ tabId: tab.id, path: hasVideos ? ICON_ON : ICON_OFF });
		await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#1d4ed8' });
		await chrome.action.setBadgeText({
			tabId: tab.id,
			text: hasVideos && count > 0 ? String(count) : '',
		});
	} catch { /* tab may have closed */ }
}

function refreshTabState(tabId) {
	let total = 0;
	const m = frameCounts.get(tabId);
	if (m) for (const c of m.values()) total += c;
	chrome.tabs.get(tabId).then((tab) => applyState(tab, total > 0, total)).catch(() => { });
}

function recordFrameCount(tabId, frameId, count) {
	let m = frameCounts.get(tabId);
	if (!m) { m = new Map(); frameCounts.set(tabId, m); }
	m.set(frameId, count | 0);
	refreshTabState(tabId);
}

chrome.runtime.onInstalled.addListener(async () => {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	if (tab) applyState(tab, false, 0);
});

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
	if (change.status === 'loading' && isWebUrl(tab.url)) {
		frameCounts.delete(tab.id);
		applyState(tab, false, 0);
	}
});

chrome.tabs.onRemoved.addListener((tabId) => frameCounts.delete(tabId));

/* Reset a frame's count as soon as it commits a new document (e.g. an
   iframe navigating away), so the badge never reports videos from a frame
   that no longer shows them. */
chrome.webNavigation.onCommitted.addListener((details) => {
	if (typeof details.tabId !== 'number' || typeof details.frameId !== 'number') return;
	const m = frameCounts.get(details.tabId);
	// A frame that lands on a blocked site contributes nothing (the
	// extension is off there) — drop it from the badge counts.
	if (isBlockedHost(details.url) && m && m.has(details.frameId)) {
		m.delete(details.frameId);
		if (m.size === 0) frameCounts.delete(details.tabId);
		refreshTabState(details.tabId);
		return;
	}
	if (!m || !m.has(details.frameId)) return;
	m.delete(details.frameId);
	if (m.size === 0) frameCounts.delete(details.tabId);
	refreshTabState(details.tabId);
});

/* ---------------- messages ---------------- */

const HOST_ORIGINS = ['http://*/*', 'https://*/*'];

/** True if the optional host permission is already granted. (No prompt
    here: the popup asks, since it holds the user gesture.) */
async function hasHostPermission() {
	try {
		return await chrome.permissions.contains({ origins: HOST_ORIGINS });
	} catch {
		return false;
	}
}

/** True if we may fetch cross-origin URLs from the worker. The host
    permission is optional: if the user has not granted it yet, ask once. */
async function ensureHostPermission() {
	try {
		if (await hasHostPermission()) return true;
		return await chrome.permissions.request({ origins: HOST_ORIGINS });
	} catch {
		return false;
	}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (!msg || typeof msg.type !== 'string') return;

	if (msg.type === 'videosChanged' && sender.tab) {
		// Blocked sites: the extension is off there (the content script
		// should not be sending at all) — ignore the count so the icon
		// never lights up.
		if (!isBlockedHost(sender.tab.url)) {
			recordFrameCount(sender.tab.id, sender.frameId || 0, msg.count);
		}
		return;
	}

	if (msg.type === 'videoThumbnailReady' && sender.tab) {
		// Relay a finished thumbnail from the content script to the open
		// popup (if any). Tag it with the sender's frame id: video ids are
		// per-frame and can repeat across frames, so the popup needs both
		// to match the row. Failing means no popup is open — the content
		// script already stored the thumbnail, so the next open gets it.
		chrome.runtime.sendMessage({
			type: 'videoThumbnailReady',
			frameId: (typeof sender.frameId === 'number') ? sender.frameId : 0,
			id: msg.id,
			thumbnail: msg.thumbnail,
		}).catch(() => { });
		return;
	}

	if (msg.type === 'videoProgressReport' && sender.tab) {
		// The content script is reading a file in the page context (the
		// in-page fetch path) and reports its progress here; relay it to
		// the popup tagged with the sender's frame id (same pattern as
		// videoThumbnailReady — the popup matches rows by frame + video id).
		pushProgress(senderFrameId(sender), msg.videoId, msg.received, msg.total);
		return;
	}

	if (msg.type === 'videoDownloadState' && sender.tab) {
		// A download started / finished / failed; relay the final state to
		// the open popup so a popup that did not initiate the download
		// (e.g. reopened mid-download) still lands its button and progress
		// bar on the correct end state.
		chrome.runtime.sendMessage({
			type: 'videoDownloadState',
			frameId: senderFrameId(sender),
			id: msg.id,
			status: msg.status,
		}).catch(() => { });
		return;
	}

	if (msg.type === 'videoLiveAdded' && sender.tab) {
		// Live mode: a content script saw a NEW <video> element on the
		// page and pushed its snapshot. Relay it to the open popup (the
		// same frame-tagging pattern as the thumbnails — video ids repeat
		// across frames) and let it append a row without re-rendering.
		// Failing means no popup is open — nothing to do (a later open
		// lists the video normally).
		chrome.runtime.sendMessage({
			type: 'videoLiveAdded',
			frameId: senderFrameId(sender),
			video: msg.video,
		}).catch(() => { });
		return;
	}

	if (msg.type === 'downloadFailedNotify' && sender.tab) {
		// Backstop from the content script: the download failed on a path
		// the background never completed itself (a blob:/data: fetch that
		// never reached a save, a dropped chunk stream, ...). The background
		// dedups against its own failure notice for the same video, so the
		// user sees at most ONE notification for one failed download.
		notifyDownload(
			String(msg.filename || 'video'),
			false,
			String(msg.error || 'Download failed'),
			msg.videoId != null ? msg.videoId : null,
		);
		return;
	}

	if (msg.type === 'downloadDirect') {
		// The folder setting is applied here (and in saveBlob() for the
		// other paths): the filename is relative to the browser's download
		// directory and subfolders are created on the fly.
		(async () => {
			const s = await getSettings();
			const filename = await withDownloadFolder(String(msg.filename || ''));
			const wanted = filename.split(/[\\/]/).pop() || '';

			// Primary path for direct files: the browser downloads the URL
			// itself, so initiation is instant and the bytes stream straight to
			// disk. The server's Content-Disposition header can override our
			// filename, so force the requested name back on once the download
			// has settled and the name is final (best-effort; some Chromium
			// browsers such as Edge don't implement downloads.fetch/update).
			const enforceName = async (id) => {
				if (!wanted) return;
				if (typeof chrome.downloads?.fetch !== 'function' || typeof chrome.downloads?.update !== 'function') {
					console.log('[video-dl bg] downloads.fetch/update unavailable in this browser; skipping filename enforcement');
					return;
				}
				try {
					const item = await chrome.downloads.fetch(id);
					const actual = String((item && item.filename) || '').split(/[\\/]/).pop() || '';
					if (!actual || actual === wanted) return;
					// A name that is just our wanted name with a uniquify
					// suffix ("clip (1).mp4") is Chrome's "keep both"
					// collision rename, NOT a server Content-Disposition
					// override. Renaming it back would collide with the
					// file that already exists (and silently defeat the
					// uniquify conflict action), so leave it.
					const stem = (n) => String(n).replace(/\.[a-z0-9]{2,5}$/i, '').toLowerCase();
					if (stem(actual).replace(/\s+\(\d+\)$/, '') === stem(wanted)) {
						console.log(`[video-dl bg] kept Chrome's uniquified name "${actual}" (collision rename, not a server override)`);
						return;
					}
					// Update to the full (folder-prefixed) path so the
					// rename keeps the configured subfolder.
					await chrome.downloads.update(id, { filename });
					console.log(`[video-dl bg] server forced "${actual}" -> renamed to "${wanted}"`);
				} catch (e) {
					console.warn('[video-dl bg] could not enforce filename:', e);
				}
			};

			// "Initiated" is not "saved": wait for the final state so an
			// interrupted download (blocked server, network drop) surfaces as an
			// error and the content script can fall back to another path. The
			// keep-alive covers the whole transfer (see syncKeepalive).
			beginTransfer();
			console.log(`[video-dl bg] direct download started: "${msg.url}" -> "${filename}"`);
			// While the browser runs the download, relay its live progress to
			// the popup (the content script cannot see it — the download lives
			// in the browser, not the page). Guarded: some Chromium builds have
			// no onProgress (the existing tests' mocks don't either).
			const videoId = msg.videoId || null;
			const frameId = senderFrameId(sender);
			const hasOnProgress = typeof chrome.downloads?.onProgress?.addListener === 'function';
			chrome.downloads
				.download({
					url: msg.url,
					filename,
					conflictAction: s.conflictAction || 'uniquify',
					saveAs: !!s.saveAs,
				})
				.then(async (id) => {
					// Track it so a cancel request can stop it.
					if (msg.videoId != null) browserDlByVideo.set(msg.videoId, id);
					const onProgress = hasOnProgress
						? (delta) => {
							if (!delta || delta.id !== id) return;
							pushProgress(frameId, videoId, delta.bytesReceived, delta.totalBytes);
						}
						: null;
					if (onProgress) chrome.downloads.onProgress.addListener(onProgress);
					try {
						const state = await waitDownloadState(id, DIRECT_DOWNLOAD_WAIT_MS);
						console.log(`[video-dl bg] direct download settled: state=${state} (id=${id})`);
						if (state === 'interrupted') {
							const item = (await chrome.downloads.search({ id }).catch(() => [])).find((d) => d.id === id);
							throw new Error((item && item.error) || 'The download was interrupted (the server may have blocked it)');
						}
						if (state === 'canceled') throw new Error('Download was canceled.');
						if (state === 'complete') {
							await enforceName(id);
							notifyDownload(wanted, true); // a "timeout" is still running: no notice yet
						}
						sendResponse({ ok: true, id });
					} finally {
						if (onProgress) chrome.downloads.onProgress.removeListener(onProgress);
					}
				})
				.catch((e) => {
					// A failed direct download is INTERMEDIATE: the content
					// script falls back to the page fetch and then the
					// background fetch, any of which may still succeed. The
					// FINAL failure (all paths exhausted) is notified by the
					// downloadViaBackground / saveBlob paths and the content
					// script's backstop — notifying here would raise a false
					// alarm whenever a fallback recovers.
					sendResponse({ ok: false, error: errMsg(e) });
				})
				.finally(() => {
					endTransfer();
					// The transfer is over (completed, failed, or canceled):
					// a later cancel request must not touch this id.
					if (msg.videoId != null) browserDlByVideo.delete(msg.videoId);
				});
		})();
		return true; // async response
	}


	if (msg.type === 'cancelDownload') {
		// Stop whatever is in flight for this video: a chunk stream, a
		// browser-driven download, or a background fetch.
		const videoId = msg.videoId;
		if (videoId != null) {
			const jobId = jobByVideo.get(videoId);
			if (jobId) {
				const port = portsByJob.get(jobId);
				if (port) {
					// A result first, so the content script reports
					// "canceled" instead of "lost connection"; the content
					// script disconnects on the result, which cleans the job.
					try { port.postMessage({ type: 'result', ok: false, error: 'Download was canceled.' }); } catch { }
				}
			}
			const dlId = browserDlByVideo.get(videoId);
			if (dlId != null) {
				try { chrome.downloads.cancel(dlId).catch(() => { }); } catch { }
			}
			const flag = bgFetchByVideo.get(videoId);
			if (flag) {
				flag.cancelled = true;
				if (flag.abort) flag.abort(); // stop a pending fetch/read at once
			}
		}
		sendResponse({ ok: true });
		return;
	}

	if (msg.type === 'downloadStart') {
		jobs.set(msg.jobId, {
			parts: [],
			mime: msg.mime || 'application/octet-stream',
			filename: msg.filename || 'video',
			total: Number(msg.total) || 0,
			received: 0,
			videoId: msg.videoId || null, // for progress attribution in the popup
			frameId: senderFrameId(sender),
			lastProgressPush: 0,
			audioOnly: !!msg.audioOnly, // "save as audio only": decode on finish
			alsoAudio: !!msg.alsoAudio, // "also save audio": video + a separate audio file
			title: msg.title || null,  // ID3 title (TIT2) for MP3 saves
			host: msg.host || null,    // ID3 artist (TPE1): the page's host
		});
		if (msg.videoId != null) jobByVideo.set(msg.videoId, msg.jobId);
		beginTransfer();
		// The content script must now open its stream port. If it never
		// does (the page navigated/reloaded in that window), the job —
		// and the activeTransfer it holds — would leak forever (see
		// jobConnectTimers). A real port cancels this timer on connect.
		const connectTimer = setTimeout(() => {
			jobConnectTimers.delete(msg.jobId);
			if (portsByJob.has(msg.jobId)) return; // connected in the meantime
			console.warn(`[video-dl bg] job ${msg.jobId} never connected its stream port — dropping it (page gone?)`);
			const j = jobs.get(msg.jobId);
			if (j && j.videoId != null) jobByVideo.delete(j.videoId);
			if (jobs.delete(msg.jobId)) endTransfer();
		}, JOB_CONNECT_TIMEOUT_MS);
		jobConnectTimers.set(msg.jobId, connectTimer);
		sendResponse({ ok: true });
	}

	if (msg.type === 'downloadViaBackground') {
		// Name-guaranteed fetch: the worker fetches the URL in the extension
		// context (bypasses CORS, keeps the profile's cookies) and saves it
		// through an object URL, so our filename always wins and
		// Content-Disposition cannot override it.
		const videoId = msg.videoId || null;
		const frameId = senderFrameId(sender);
		const audioOnly = !!msg.audioOnly;
		const alsoAudio = !!msg.alsoAudio;
		// Throttled like the chunk path: a bursty CDN can yield many small
		// reads, and the popup does not need more than ~10 ticks/s.
		const report = (() => {
			let last = 0;
			return (received, total) => {
				const now = Date.now();
				if (now - last < PROGRESS_PUSH_INTERVAL_MS && !(total > 0 && received >= total)) return;
				last = now;
				pushProgress(frameId, videoId, received, total);
			};
		})();
		// A cancel request flips `cancelled` (checked between reads) and
		// aborts the fetch (stops a pending read immediately).
		const aborter = (typeof AbortController === 'function') ? new AbortController() : null;
		const cancelFlag = {
			cancelled: false,
			signal: aborter ? aborter.signal : undefined,
			abort: aborter ? () => { try { aborter.abort(); } catch { } } : null,
		};
		(async () => {
			beginTransfer();
			if (videoId != null) bgFetchByVideo.set(videoId, cancelFlag);
			const filename = String(msg.filename || 'video');
			try {
				if (!(await ensureHostPermission())) {
					notifyDownload(filename, false, 'No permission to fetch the video from the extension.', videoId);
					sendResponse({ ok: false, error: 'No permission to fetch the video from the extension.' });
					return;
				}
				// ID3 tags for an audio-only MP3 save: the content script
				// knows the video's title and the page's host.
				const tags = { title: msg.title || null, artist: msg.host || null };
				sendResponse(await backgroundFetchDownload(
					String(msg.url || ''), filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags));
			} catch (e) {
				// A throw here is a PRE-save failure (the fetch itself was
				// refused — e.g. HTTP 403 — or the body was empty) and the
				// FINAL one: the content script only reaches this path after
				// its own attempts failed. Surface it so a closed popup
				// does not hide the error (the content script's backstop
				// dedups against this notice).
				notifyDownload(filename, false, errMsg(e), videoId);
				sendResponse({ ok: false, error: errMsg(e) });
			} finally {
				if (videoId != null) bgFetchByVideo.delete(videoId);
				endTransfer();
			}
		})();
		return true; // async response
	}

	if (msg.type === 'saveFile') {
		// A file the popup already has in hand — a subtitle track's text,
		// a thumbnail's data URL, or a remote poster URL — saved through
		// the same chrome.downloads funnel as a video, so the download
		// folder, conflict handling and "save as" all apply. A remote
		// URL needs the optional host permission: the popup holds the
		// user gesture, asks on 'no-host-permission', and retries.
		(async () => {
			try {
				const filename = String(msg.filename || 'file');
				let blob = null;
				if (typeof msg.text === 'string') {
					// Subtitles (and other text): the bytes are the message.
					blob = new Blob([msg.text], { type: (typeof msg.mime === 'string' && msg.mime) || 'text/plain' });
				} else if (typeof msg.dataUrl === 'string' && /^data:/i.test(msg.dataUrl)) {
					// A thumbnail: the popup's decoded first frame.
					const res = await fetch(msg.dataUrl);
					if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
					blob = await res.blob();
				} else if (typeof msg.url === 'string' && /^https?:/i.test(msg.url)) {
					// A remote poster / file: extension-context fetch (the
					// profile's cookies, no CORS wall) under the host permission.
					if (!(await hasHostPermission())) {
						sendResponse({ ok: false, error: 'no-host-permission' });
						return;
					}
					const res = await fetch(msg.url, { credentials: 'include', cache: 'no-store' });
					if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
					blob = await res.blob();
				}
				if (!blob) {
					sendResponse({ ok: false, error: 'Nothing to save (no text, dataUrl, or url).' });
					return;
				}
				// No videoId: these saves are not part of a tracked download.
				sendResponse(await saveBlob(blob, filename, null));
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'videoThumbnail') {
		// Fetch a small byte prefix of a cross-origin video so the popup can
		// decode a first frame. The page's canvas is tainted for such videos
		// (they load without CORS), but an extension-context fetch is not,
		// and the popup draws from its own blob — which never taints.
		(async () => {
			try {
				const url = String(msg.url || '');
				if (!/^https?:/i.test(url)) {
					sendResponse({ ok: false, error: 'Only http(s) URLs are supported.' });
					return;
				}
				if (!(await hasHostPermission())) {
					sendResponse({ ok: false, error: 'no-host-permission' });
					return;
				}
				sendResponse(await fetchThumbnailPrefix(url, msg.maxBytes, msg.tailBytes));
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'videoSize') {
		// Report the total size of a directly linked video without
		// downloading it. The page context cannot read the size headers
		// cross-origin (Content-Length / Content-Range are not
		// CORS-safelisted), but an extension-context fetch can.
		(async () => {
			try {
				const url = String(msg.url || '');
				if (!/^https?:/i.test(url)) {
					sendResponse({ ok: false, error: 'Only http(s) URLs are supported.' });
					return;
				}
				if (!(await hasHostPermission())) {
					sendResponse({ ok: false, error: 'no-host-permission' });
					return;
				}
				const size = await probeFileSize(url);
				sendResponse(size
					? { ok: true, size }
					: { ok: false, error: 'The server did not report a file size.' });
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}
});

/* ---------------- streamed bytes (blob: / MSE / fetched) ---------------- */

/** Throttled progress push for a chunk job: at most one per 100 ms, so a
    burst of 1 MiB chunks from a fast page cannot flood the popup. */
const PROGRESS_PUSH_INTERVAL_MS = 100;
function pushJobProgress(job) {
	if (!job.videoId) return;
	const now = Date.now();
	if (now - (job.lastProgressPush || 0) < PROGRESS_PUSH_INTERVAL_MS) return;
	job.lastProgressPush = now;
	pushProgress(job.frameId, job.videoId, job.received, job.total);
}

chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== 'videoStream' || !jobs.has(port.jobId)) {
		try { port.disconnect(); } catch { }
		return;
	}
	const job = jobs.get(port.jobId);
	portsByJob.set(port.jobId, port);
	// The port is in: cancel the never-connected cleanup timer.
	const connectTimer = jobConnectTimers.get(port.jobId);
	if (connectTimer) {
		clearTimeout(connectTimer);
		jobConnectTimers.delete(port.jobId);
	}
	console.log(`[video-dl bg] stream port connected for job ${port.jobId} (${job.received} bytes received so far)`);

	const dropJob = () => {
		portsByJob.delete(port.jobId);
		const pendingConnect = jobConnectTimers.get(port.jobId);
		if (pendingConnect) {
			clearTimeout(pendingConnect);
			jobConnectTimers.delete(port.jobId);
		}
		const j = jobs.get(port.jobId);
		if (j && j.videoId != null) jobByVideo.delete(j.videoId);
		if (jobs.delete(port.jobId)) {
			endTransfer();
			console.log(`[video-dl bg] job ${port.jobId} dropped (${job.received} bytes received)`);
		}
	};

	port.onMessage.addListener((msg) => {
		if (!msg) return;
		if (msg.type === 'chunk') {
			// Some browsers mangle typed arrays in postMessage (they arrive
			// as plain objects); the sender ships a base64 copy for that.
			const bytes = isBytes(msg.data)
				? msg.data
				: (typeof msg.dataB64 === 'string' ? base64ToBytes(msg.dataB64) : null);
			if (bytes && bytes.byteLength) {
				job.parts.push(bytes);
				job.received += bytes.byteLength;
				pushJobProgress(job);
			} else {
				console.warn('[video-dl bg] dropped a chunk with no usable bytes (payload mangled by the browser?)');
			}
		} else if (msg.type === 'done') {
			// Final progress push so the popup's bar reaches the final
			// value (mid-stream pushes are throttled and may lag).
			pushProgress(job.frameId, job.videoId, job.received, job.total);
			finishJob(job).then(
				(result) => {
					try { port.postMessage(result); } catch { }
				},
				(e) => {
					// A save / encode failure (e.g. the audio track could
					// not be decoded): report the error so the content
					// script settles the row as "Retry" instead of hanging
					// on a result that would never arrive, and surface it
					// (the content script's backstop dedups against this
					// notice for the same video).
					notifyDownload(job.filename, false, errMsg(e), job.videoId);
					try { port.postMessage({ type: 'result', ok: false, error: errMsg(e) }); } catch { }
				},
			).finally(dropJob);
		} else if (msg.type === 'cancel') {
			dropJob();
			try { port.disconnect(); } catch { }
		}
	});

	// The page went away (navigation, reload) mid-transfer: free the job.
	port.onDisconnect.addListener(dropJob);
});

const THUMB_PREFIX_BYTES = 2 * 1024 ** 2;   // default: fetch the first 2 MiB
// Hard cap on the fetched head. The response carries the raw bytes AND a
// base64 copy (2.33x total), and runtime messages are limited to 64 MiB,
// so keep this well below ~27 MiB.
const THUMB_MAX_BYTES = 16 * 1024 ** 2;

/** Read `url` far enough for the popup to decode a first frame.
    `maxBytes`: head size to fetch (Range request; if the server rejects
    or ignores it, cap the full stream). 0 = the whole file, capped at
    THUMB_MAX_BYTES.
    `tailBytes`: when set and the head is an MP4, also fetch the last
    `tailBytes` of the file and splice the moov atom (MP4 index) out of
    it onto the head — files that keep the moov atom at the end cannot
    be opened from the head alone. */
async function fetchThumbnailPrefix(url, maxBytes, tailBytes) {
	if (maxBytes == null) maxBytes = THUMB_PREFIX_BYTES;
	if (typeof maxBytes !== 'number' || maxBytes < 0 || maxBytes > THUMB_MAX_BYTES) maxBytes = THUMB_MAX_BYTES;
	const whole = maxBytes === 0;
	const cap = whole ? THUMB_MAX_BYTES : maxBytes;
	const attempt = (headers) =>
		fetch(url, { headers, credentials: 'include', cache: 'no-store' });
	let res;
	try {
		res = whole
			? await attempt(undefined)
			: await attempt({ Range: `bytes=0-${cap - 1}` });
		if (!res.ok) res = await attempt(undefined); // server rejected the range
	} catch {
		res = await attempt(undefined);
	}
	if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
	if (!res.body) throw new Error('The video returned an empty body.');

	const head = await readBodyPrefix(res.body, cap);
	if (!head.byteLength) throw new Error('The video returned an empty body.');
	const mime = (res.headers.get('content-type') || '').split(';')[0].trim() || null;

	if (tailBytes && looksLikeMp4(head)) {
		const moov = await fetchMoov(url, tailBytes, totalFileSize(res.headers));
		const spliced = moov ? spliceMp4Head(head, moov) : null;
		if (spliced) return { ok: true, data: spliced, dataB64: bytesToBase64(spliced), mime };
	}
	return { ok: true, data: head, dataB64: bytesToBase64(head), mime };
}

/** Some browsers mangle typed arrays in runtime message responses (they
    arrive as plain objects). A base64 string always survives the trip, so
    it is shipped alongside the raw bytes and used as a fallback. */
function bytesToBase64(bytes) {
	let bin = '';
	const CHUNK = 0x8000; // keep fromCharCode.apply under the arg-count limit
	for (let i = 0; i < bytes.length; i += CHUNK) {
		bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
	}
	return btoa(bin);
}

function base64ToBytes(b64) {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

const isBytes = (x) => x !== null && typeof x === 'object' &&
	typeof x.byteLength === 'number' && typeof x.slice === 'function';

async function readBodyPrefix(body, cap) {
	const chunks = [];
	let received = 0;
	const reader = body.getReader();
	while (received < cap) {
		const { value, done } = await reader.read();
		if (done) break;
		if (!value || !value.byteLength) continue;
		// A single read can burst far beyond the remaining budget (CDNs
		// like to dump big buffers at once); keep only what still fits.
		const take = Math.min(value.byteLength, cap - received);
		chunks.push(value.subarray(0, take));
		received += take;
	}
	reader.cancel().catch(() => { });
	const data = new Uint8Array(received);
	let off = 0;
	for (const c of chunks) { data.set(c, off); off += c.byteLength; }
	return data;
}

/** Total file size from the response: 206 replies carry it in
    Content-Range ("bytes 0-1023/12345"), 200 replies in Content-Length. */
function totalFileSize(headers) {
	const cr = headers.get('content-range');
	if (cr) {
		const m = cr.match(/\/(\d+)\s*$/);
		if (m) return Number(m[1]);
	}
	const cl = headers.get('content-length');
	if (cl && /^\d+$/.test(cl)) return Number(cl);
	return null;
}

/** Total size of `url` without downloading the file, or null when the
    server does not say. HEAD is cheapest (no body at all); then a
    single-byte range GET, because some servers reject HEAD (405/403) and
    only report the total on a partial reply (Content-Range). A chunked
    stream with neither header has no discoverable size. */
async function probeFileSize(url) {
	const attempt = (init) =>
		fetch(url, { ...init, credentials: 'include', cache: 'no-store' });

	// 1) HEAD.
	try {
		const res = await attempt({ method: 'HEAD' });
		if (res.ok) {
			const size = totalFileSize(res.headers);
			if (size) return size;
			// ok but no size header (chunked stream): the range probe
			// below may still reveal the total.
		}
	} catch { /* unreachable or blocked: last try is the range probe */ }

	// 2) Single-byte range GET. The total usually arrives in
	//    Content-Range ("bytes 0-0/12345"); if the server ignores the
	//    range, Content-Length is the whole file. Abort the body as soon
	//    as the headers are read — no bytes are transferred.
	try {
		const res = await attempt({ headers: { Range: 'bytes=0-0' } });
		if (res.ok) {
			if (res.body) res.body.cancel().catch(() => { });
			return totalFileSize(res.headers);
		}
	} catch { /* blocked or unreachable */ }
	return null;
}

const looksLikeMp4 = (bytes) =>
	bytes.byteLength >= 12 &&
	bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70; // 'ftyp'

/** Fetch the last `tailBytes` of `url` and return the moov atom if it is
    the file's final box (true for moov-at-end MP4s). */
async function fetchMoov(url, tailBytes, total) {
	try {
		let res = null;
		if (total && total > 0) {
			const from = Math.max(0, total - tailBytes);
			res = await fetch(url, {
				headers: { Range: `bytes=${from}-${total - 1}` },
				credentials: 'include',
				cache: 'no-store',
			});
		}
		if (!res || !res.ok) {
			// No usable total size: ask for a back-range and let the server clamp to EOF.
			res = await fetch(url, {
				headers: { Range: 'bytes=1073741823-' },
				credentials: 'include',
				cache: 'no-store',
			});
		}
		if (!res.ok || !res.body) return null;
		const data = await readBodyPrefix(res.body, tailBytes);
		return extractTrailingMp4Box(data, 'moov');
	} catch {
		return null;
	}
}

/** The box ends exactly at the end of `bytes` (EOF), but its size is only
    known from its header, which sits at (EOF - size): scan backwards for
    the 4cc and verify the declared size reaches EOF. Handles u32 size and
    largesize (size field === 1). */
function extractTrailingMp4Box(bytes, type) {
	if (bytes.byteLength < 8 || type.length !== 4) return null;
	const t = [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
	const end = bytes.byteLength;
	for (let i = end - 4; i >= 4; i--) {
		if (bytes[i] !== t[0] || bytes[i + 1] !== t[1] || bytes[i + 2] !== t[2] || bytes[i + 3] !== t[3]) continue;
		const headerStart = i - 4;
		const dv = new DataView(bytes.buffer, bytes.byteOffset + headerStart, 16);
		const size32 = dv.getUint32(0, false);
		if (size32 === 1) {
			const big = dv.getBigUint64(8, false); // largesize follows the 4cc
			if (big > 0xffffffffn) continue;
			if (Number(big) === end - headerStart) return bytes.slice(headerStart);
		} else if (size32 === end - headerStart) {
			return bytes.slice(headerStart);
		}
	}
	return null;
}

/** Resize the (truncated) mdat box of `head` to the bytes we actually
    have, then append the `moov` box. stco/co64 offsets keep working
    because the head bytes sit at their original file offsets. */
function spliceMp4Head(head, moov) {
	const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
	let mdatOff = -1;
	let off = 0;
	while (off + 8 <= head.byteLength) {
		const type = String.fromCharCode(head[off + 4], head[off + 5], head[off + 6], head[off + 7]);
		if (type === 'mdat') { mdatOff = off; break; }
		const size = dv.getUint32(off, false);
		if (size < 8) return null; // malformed
		off += size;
	}
	if (mdatOff < 0) return null;

	const newMdatSize = head.byteLength - mdatOff; // mdat runs (truncated) to the end of the head
	if (newMdatSize < 8) return null;
	const large = dv.getUint32(mdatOff + 8, false) === 1 && mdatOff + 16 <= head.byteLength;
	if (large) dv.setBigUint64(mdatOff + 16, BigInt(newMdatSize), false);
	else dv.setUint32(mdatOff, newMdatSize, false);

	const out = new Uint8Array(head.byteLength + moov.byteLength);
	out.set(head, 0);
	out.set(moov, head.byteLength);
	return out;
}

/** Fetch `url` in the worker and save it as `filename`. Saving via an
    object URL guarantees the filename: the browser downloads *our* blob,
    so the server's Content-Disposition header cannot override it. The
    body is read through its stream (instead of res.blob()) so `report`
    can be fed with (received, total) as the bytes arrive — that is what
    drives the popup's progress bar on this path. With `audioOnly`, the
    audio track is decoded and a .wav is saved instead; with `alsoAudio`,
    the video AND a separate audio file are saved (see saveMediaBlob). */
async function backgroundFetchDownload(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags) {
	console.log(`[video-dl bg] background fetch started: "${url}" -> "${filename}"${audioOnly ? ' (audio only)' : ''}${alsoAudio ? ' (video + audio)' : ''}`);
	const signal = (cancelFlag && cancelFlag.signal) || undefined;
	let res;
	try {
		try {
			res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
		} catch (e) {
			// An abort is a user cancel, not a network failure (and must
			// not be "retried" by the fallback fetch below).
			if (cancelFlag && cancelFlag.cancelled) throw new Error('Download was canceled.');
			res = await fetch(url, { cache: 'no-store', signal });
		}
	} catch (e) {
		if (cancelFlag && cancelFlag.cancelled) throw new Error('Download was canceled.');
		throw e;
	}
	if (cancelFlag && cancelFlag.cancelled) throw new Error('Download was canceled.');
	if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);

	const canStream = !!(res.body && typeof res.body.getReader === 'function');
	if (!canStream) {
		const blob = await res.blob();
		if (cancelFlag && cancelFlag.cancelled) throw new Error('Download was canceled.');
		if (!blob.size) throw new Error('The video returned an empty body.');
		return saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio);
	}

	const total = Number(res.headers.get('content-length')) || 0;
	const parts = [];
	let received = 0;
	const reader = res.body.getReader();
	for (;;) {
		// A cancel request arrived: stop pulling bytes and report it as a
		// canceled download (the content script does not retry other paths).
		if (cancelFlag && cancelFlag.cancelled) {
			reader.cancel().catch(() => { });
			throw new Error('Download was canceled.');
		}
		let step;
		try {
			step = await reader.read();
		} catch (e) {
			// An abort (cancel) rejects a pending read; surface it as a
			// cancel, not a network error.
			if (cancelFlag && cancelFlag.cancelled) throw new Error('Download was canceled.');
			throw e;
		}
		const { value, done } = step;
		if (done) break;
		if (!value || !value.byteLength) continue;
		parts.push(value);
		received += value.byteLength;
		if (report) report(received, total);
	}
	const mime = (res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream';
	const blob = new Blob(parts, { type: mime });
	if (!blob.size) throw new Error('The video returned an empty body.');
	return saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio);
}

/** Save a blob through chrome.downloads under the given filename and wait
    for the (local) download to finish. The configured subfolder (settings
    page) is prefixed here — chrome.downloads filenames are relative to
    the browser's download directory. Conflict handling and the "save as"
    dialog come from the settings page too. With `videoId`, the in-flight
    download is tracked so a cancel request can stop it. */
async function saveBlob(blob, filename, videoId) {
	const objectUrl = URL.createObjectURL(blob);
	console.log(`[video-dl bg] saving blob as "${filename}" (${blob.size} bytes)`);
	try {
		const s = await getSettings();
		const id = await chrome.downloads.download({
			url: objectUrl,
			filename: await withDownloadFolder(String(filename || '')),
			conflictAction: s.conflictAction || 'uniquify',
			saveAs: !!s.saveAs,
		});
		// Track it so a cancel request can stop the in-flight save.
		if (videoId != null) browserDlByVideo.set(videoId, id);
		const state = await waitDownloadState(id);
		console.log(`[video-dl bg] save of "${filename}" settled: state=${state}`);
		if (state === 'interrupted') {
			const item = (await chrome.downloads.search({ id }).catch(() => [])).find((d) => d.id === id);
			throw new Error((item && item.error) || 'The download was interrupted (the server may have blocked it)');
		}
		if (state === 'canceled') throw new Error('Download was canceled.');
		notifyDownload(filename, true, null, videoId);
		return { ok: true, state };
	} catch (e) {
		// A failed save is FINAL (the bytes were already in hand) — the
		// content script's backstop dedups against this notice.
		notifyDownload(filename, false, errMsg(e), videoId);
		return { ok: false, error: errMsg(e) };
	} finally {
		if (videoId != null) browserDlByVideo.delete(videoId);
		URL.revokeObjectURL(objectUrl);
	}
}

/* ---------------- audio-only conversion (WAV / MP3) ----------------
   "Save videos as audio only" decodes the video's audio track with the
   Web Audio API — decodeAudioData() picks the audio out of MP4/WebM
   containers — and encodes it as WAV (16-bit PCM, the zero-dependency
   default) or MP3 (vendored lamejs, chosen in the settings page). */

/** Swap the extension for the audio-only format (`ext` is 'wav' or
    'mp3'); the stem is kept. */
function ensureAudioName(filename, ext) {
	const stem = String(filename || '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
	return (stem || 'audio') + '.' + ext;
}

/** Audio-only used to mean WAV only; keep the old name working. */
function ensureWavName(filename) {
	return ensureAudioName(filename, 'wav');
}

/** Decode the audio track of a media blob into an AudioBuffer.
    AudioContext is worker-scoped in Chromium; OfflineAudioContext is the
    spec-guaranteed worker fallback. Both expose decodeAudioData, and it
    works on a suspended context — no audio output is involved. */
async function decodeAudioTrack(blob) {
	const arrayBuffer = await blob.arrayBuffer();
	let ctx = null;
	if (typeof AudioContext === 'function') {
		try { ctx = new AudioContext(); } catch { ctx = null; }
	}
	if (!ctx && typeof OfflineAudioContext === 'function') {
		try { ctx = new OfflineAudioContext(2, 1, 44100); } catch { ctx = null; }
	}
	if (!ctx || typeof ctx.decodeAudioData !== 'function') {
		throw new Error('Audio extraction is not supported in this browser.');
	}
	try {
		const audio = await ctx.decodeAudioData(arrayBuffer);
		const durSec = (typeof audio.duration === 'number') ? audio.duration : (audio.length / audio.sampleRate);
		console.log(`[video-dl bg] audio track decoded: ${durSec.toFixed(1)} s, ${audio.numberOfChannels} channel(s), ${audio.sampleRate} Hz`);
		return audio;
	} catch (e) {
		console.warn('[video-dl bg] audio decode failed:', (e && e.message) || e);
		throw new Error('Could not extract audio from this video (no decodable audio track?): '
			+ ((e && e.message) || e));
	} finally {
		if (ctx && typeof ctx.close === 'function') {
			try { ctx.close().catch(() => { }); } catch { }
		}
	}
}

/** Decode the audio track of a media blob and return a .wav Blob. */
async function audioOnlyToWavBlob(blob) {
	return encodeWav(await decodeAudioTrack(blob));
}

/** Encode a decoded AudioBuffer as a 16-bit PCM WAV file (the standard
    RIFF layout: fmt + data chunks, channels interleaved, little-endian). */
function encodeWav(audio) {
	const numCh = audio.numberOfChannels;
	const frames = audio.length;
	const sampleRate = audio.sampleRate;
	const bytesPerSample = 2;
	const blockAlign = numCh * bytesPerSample;
	const dataSize = frames * blockAlign;
	const out = new ArrayBuffer(44 + dataSize);
	const dv = new DataView(out);

	const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
	writeStr(0, 'RIFF');
	dv.setUint32(4, 36 + dataSize, true);
	writeStr(8, 'WAVE');
	writeStr(12, 'fmt ');
	dv.setUint32(16, 16, true);          // fmt chunk size
	dv.setUint16(20, 1, true);           // audio format 1 = PCM
	dv.setUint16(22, numCh, true);
	dv.setUint32(24, sampleRate, true);
	dv.setUint32(28, sampleRate * blockAlign, true);
	dv.setUint16(32, blockAlign, true);
	dv.setUint16(34, 16, true);          // bits per sample
	writeStr(36, 'data');
	dv.setUint32(40, dataSize, true);

	const channels = [];
	for (let i = 0; i < numCh; i++) channels.push(audio.getChannelData(i));
	let off = 44;
	for (let i = 0; i < frames; i++) {
		for (let ch = 0; ch < numCh; ch++) {
			const s = Math.max(-1, Math.min(1, channels[ch][i]));
			dv.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
			off += 2;
		}
	}
	console.log(`[video-dl bg] WAV encoded: ${out.byteLength} bytes`);
	return new Blob([out], { type: 'audio/wav' });
}

/** Encode a decoded AudioBuffer as MP3 with the vendored lamejs encoder
    (loaded via importScripts at the top of this script — if the vendor
    file is missing, only MP3 output is unavailable). lamejs's Mp3Encoder
    takes (channels, sampleRate, kbps) — kbps, NOT bps — and consumes
    1152 Int16 samples per channel per encodeBuffer() call; its first
    block may be empty (it buffers a frame before emitting), so blocks are
    collected until flush() returns the tail. */
function encodeMp3(audio, bitrateKbps) {
	const Cls = (typeof globalThis !== 'undefined' && globalThis.lamejs && globalThis.lamejs.Mp3Encoder)
		|| (typeof lamejs !== 'undefined' && lamejs.Mp3Encoder)
		|| null;
	if (!Cls) throw new Error('The MP3 encoder is not available in this browser build.');
	const numCh = Math.max(1, Math.min(2, audio.numberOfChannels));
	const frames = audio.length;
	const sampleRate = audio.sampleRate;

	// lamejs wants 16-bit PCM; decodeAudioData hands out floats in [-1, 1].
	const toInt16 = (ch) => {
		const out = new Int16Array(ch.length);
		for (let i = 0; i < ch.length; i++) {
			const s = Math.max(-1, Math.min(1, ch[i]));
			out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
		}
		return out;
	};
	const ch0 = toInt16(audio.getChannelData(0));
	const ch1 = numCh > 1 ? toInt16(audio.getChannelData(1)) : ch0; // mono: same channel twice

	const enc = new Cls(numCh, sampleRate, bitrateKbps);
	const BLOCK = 1152; // samples per encodeBuffer call (one MP3 frame)
	const blocks = [];
	const push = (b) => { if (b && b.length) blocks.push(b); };
	for (let off = 0; off < frames; off += BLOCK) {
		push(enc.encodeBuffer(ch0.subarray(off, off + BLOCK), ch1.subarray(off, off + BLOCK)));
	}
	push(enc.flush());

	const total = blocks.reduce((n, b) => n + b.length, 0);
	if (!total) {
		console.warn('[video-dl bg] MP3 encoding produced no data');
		throw new Error('MP3 encoding produced no data.');
	}
	const out = new Uint8Array(total);
	let o = 0;
	for (const b of blocks) {
		out.set(new Uint8Array(b.buffer, b.byteOffset, b.length), o);
		o += b.length;
	}
	console.log(`[video-dl bg] MP3 encoded: ${total} bytes @ ${bitrateKbps} kbps`);
	return new Blob([out], { type: 'audio/mpeg' });
}

/* ---------------- ID3 tags (MP3 only) ----------------
   The vendored lame build is encoder-only, so the tag is a small
   ID3v2.3 writer of our own: a tag header plus TIT2 (title) and
   TPE1 (artist) text frames, UTF-8 text (encoding byte 3). The title
   is the video's name and the artist the host of the page it came
   from — both ride along in the download messages from the content
   script. WAV has no standard title metadata, so tags are MP3-only. */

/** UTF-8 encode without TextEncoder (the service worker has one, the
    test sandbox does not). */
function utf8Bytes(str) {
	const out = [];
	for (const ch of String(str)) {
		const cp = ch.codePointAt(0);
		if (cp < 0x80) out.push(cp);
		else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
		else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
		else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
	}
	return new Uint8Array(out);
}

/** Build the tag, or null when there is nothing to write. */
function buildId3v2(title, artist) {
	const clean = (s) => String(s || '').trim().slice(0, 120);
	const t = clean(title);
	const a = clean(artist);
	if (!t && !a) return null;

	const frame = (fourcc, value) => {
		const body = utf8Bytes(value);
		const out = new Uint8Array(10 + 1 + body.length);
		for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
		const dv = new DataView(out.buffer);
		dv.setUint32(4, body.length + 1, false); // frame size (incl. the encoding byte)
		// bytes 8..9: frame flags — zero (v2.3)
		out[10] = 3; // text encoding: UTF-8
		out.set(body, 11);
		return out;
	};

	const frames = [frame('TIT2', t), frame('TPE1', a)].filter(Boolean);
	const size = frames.reduce((n, f) => n + f.length, 0);
	const tag = new Uint8Array(10 + size);
	tag[0] = 0x49; tag[1] = 0x44; tag[2] = 0x33; // 'ID3'
	tag[3] = 3; tag[4] = 0;                       // version 2.3
	tag[5] = 0;                                   // flags
	// tag size as a syncsafe integer (7 bits per byte)
	tag[6] = (size >>> 21) & 0x7f;
	tag[7] = (size >>> 14) & 0x7f;
	tag[8] = (size >>> 7) & 0x7f;
	tag[9] = size & 0x7f;
	let off = 10;
	for (const f of frames) { tag.set(f, off); off += f.length; }
	return tag;
}

/** Prepend the ID3 tag to an encoded MP3 (no-op without tags). */
async function withId3Tags(mp3Blob, tags) {
	const tag = buildId3v2(tags && tags.title, tags && tags.artist);
	if (!tag) return mp3Blob;
	const raw = new Uint8Array(await mp3Blob.arrayBuffer());
	const out = new Uint8Array(tag.length + raw.length);
	out.set(tag, 0);
	out.set(raw, tag.length);
	return new Blob([out], { type: 'audio/mpeg' });
}

/** Decode the audio track of `blob` and encode it to the configured
    format (WAV by default, MP3 when the settings page says so), with
    ID3 tags on an MP3 when they were provided. Returns the encoded
    audio Blob; the caller picks the extension (see audioExtFor). */
async function encodeAudioBlob(blob, tags) {
	const s = await getSettings();
	const audio = await decodeAudioTrack(blob);
	if (s.audioFormat === 'mp3') {
		const bitrate = Number(s.mp3Bitrate) || 192;
		return withId3Tags(encodeMp3(audio, bitrate), tags);
	}
	return encodeWav(audio);
}

/** The extension `encodeAudioBlob` will produce, from the settings. */
async function audioExtFor() {
	const s = await getSettings();
	return s.audioFormat === 'mp3' ? 'mp3' : 'wav';
}

/** Save the video first (primary), then decode + save a separate audio
    file from the same bytes ("also save audio" mode). If the audio
    decode fails, the video still counts as saved: the result carries
    `audioError` so the popup can surface it. */
async function saveVideoAndAudio(blob, filename, videoId, tags) {
	const videoResult = await saveBlob(blob, filename, videoId);
	if (!videoResult || !videoResult.ok) {
		return { ok: false, error: (videoResult && videoResult.error) || 'The video save failed.' };
	}
	try {
		const audio = await encodeAudioBlob(blob, tags);
		await saveBlob(audio, ensureAudioName(filename, await audioExtFor()), videoId);
	} catch (e) {
		return { ok: true, source: 'saved', audioError: errMsg(e) };
	}
	return { ok: true, source: 'saved' };
}

/** Save a media blob. With `audioOnly` the audio track is decoded first
    and encoded to the configured format (WAV by default, MP3 when the
    settings page says so) — the filename's extension follows, and MP3
    gets ID3 tags (title / page host) when they were provided. With
    `alsoAudio`, the video AND a separate audio file are saved (the
    video stays primary: see saveVideoAndAudio). The configured subfolder
    is applied by saveBlob either way, and `videoId` lets a cancel request
    stop the in-flight save. */
async function saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio = false) {
	console.log(`[video-dl bg] saving media "${filename}" — mode: ${alsoAudio ? 'video + audio' : audioOnly ? 'audio only' : 'video'}`);
	if (alsoAudio) return saveVideoAndAudio(blob, filename, videoId, tags);
	if (!audioOnly) return saveBlob(blob, filename, videoId);
	const audio = await encodeAudioBlob(blob, tags);
	return saveBlob(audio, ensureAudioName(filename, await audioExtFor()), videoId);
}

async function finishJob(job) {
	const blob = new Blob(job.parts, { type: job.mime });
	console.log(`[video-dl bg] stream job finished: ${job.parts.length} chunk(s), ${job.received} bytes -> saving "${job.filename}"`);
	job.parts.length = 0; // the blob owns the bytes now
	const result = await saveMediaBlob(blob, job.filename, job.audioOnly, job.videoId,
		{ title: job.title, artist: job.host }, job.alsoAudio);
	console.log(`[video-dl bg] stream job saved: ok=${!!(result && result.ok)}${result && result.error ? ` error=${result.error}` : ''}${result && result.audioError ? ` audioError=${result.audioError}` : ''}`);
	return result;
}

function waitDownloadState(id, timeoutMs = 5 * 60 * 1000) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (state) => {
			if (settled) return;
			settled = true;
			chrome.downloads.onChanged.removeListener(listener);
			clearTimeout(timer);
			resolve(state);
		};
		const timer = setTimeout(() => finish('timeout'), timeoutMs);
		const listener = (delta) => {
			if (delta.id === id && delta.state && delta.state.current) {
				const s = delta.state.current;
				if (s === 'complete' || s === 'canceled' || s === 'interrupted') finish(s);
			}
		};
		chrome.downloads.onChanged.addListener(listener);
	});
}
