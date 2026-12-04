/* Service worker: icon state, download orchestration, byte-stream assembly. */

/* The MP3 encoder (for "audio only, MP3" output) is vendored — no CDN.
   Guarded: the worker must keep working if the file is missing. */
if (typeof importScripts === 'function') {
	try { importScripts('vendor/lame.min.js'); } catch (e) { console.warn('[video-dl bg] MP3 encoder failed to load:', e); }
}

/* i18n — shared/i18n.js attaches PageVideoDlI18n to globalThis. T(key,
   fallback, subs) is the worker's translate: the translation for the
   current interface language (settings.language), the exact English
   fallback when there is no dictionary — the test sandboxes never load
   the i18n file, so they keep asserting the English strings. */
if (typeof importScripts === 'function') {
	try { importScripts('shared/i18n.js'); } catch (e) { console.warn('[video-dl bg] i18n failed to load:', e); }
}

/* fMP4 duration patching — shared/fmp4.js attaches PageVideoDlFmp4 to
   globalThis. A CMAF/DASH init segment's moov is often written with zero
   durations (the file plays but shows "no length"); this writes the
   stream's real duration into it. Guarded: the download must keep working
   if the file is missing (the save then just lacks a length, as before). */
if (typeof importScripts === 'function') {
	try { importScripts('shared/fmp4.js'); } catch (e) { console.warn('[video-dl bg] fmp4 failed to load:', e); }
}
const I18N = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlI18n || null;
const T = (key, fallback, subs) => {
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long to wait before the ONE automatic retry of a transient
    network failure. Overridable from tests via a sandbox global (so a
    test does not really wait two seconds). */
const RETRY_DELAY_MS = (typeof __RETRY_DELAY_MS === 'number' && __RETRY_DELAY_MS >= 0)
	? __RETRY_DELAY_MS
	: 2000;

/** True when a failure looks like a TRANSIENT network problem — a dropped
    connection, a timeout, a server hiccup, a rate limit — the kind of
    thing that often succeeds on one immediate retry. Cancellations and
    hard errors (401/403/404/410, disk, identity) NEVER match: a user stop
    must not be retried, and a 403 is not going to become a 200. */
function isTransientNetworkError(e) {
	const raw = String((e && e.message) || e || '');
	if (/cancel/i.test(raw)) return false; // a user stop is never retried
	if (/\b(401|403|404|410|413)\b/.test(raw)) return false; // hard refusals
	// Chrome downloads API interrupt reasons (a bare code or inside a
	// sentence): the network went away or the server flinched.
	const codes = [
		'NETWORK_EMPTY', 'NETWORK_CHANGED', 'NETWORK_FAILED', 'NETWORK_TIMEOUT',
		'NETWORK_DISCONNECTED', 'NETWORK_SERVER_DOWN', 'SERVER_TIMEOUT',
		'SERVER_UNREACHABLE', 'CRASH', 'FILE_TRANSIENT_ERROR', 'CANNOT_RESUME',
	];
	const up = raw.toUpperCase();
	if (codes.some((c) => up.includes(c))) return true;
	// A plain interruption with no specific reason (the downloads API's
	// fallback message) is as likely to be a hiccup as anything else.
	if (/interrupted/i.test(raw)) return true;
	// fetch() failures in the worker / page context.
	if (/failed to fetch|load failed|network error|timed? ?out|timeout/i.test(raw)) return true;
	if (/ECONN\w+|ETIMEDOUT|socket/i.test(raw)) return true;
	// An explicit HTTP status (fetch paths): request timeout, rate limit,
	// and 5xx server errors are the retryable ones.
	const m = raw.match(/HTTP\s+(\d{3})/i);
	if (m) {
		const n = m[1];
		return n === '408' || n === '429' || n[0] === '5';
	}
	return false;
}

/** Run `fn` once; on a TRANSIENT failure, wait a beat and try ONE more
    time. Cancellations and hard errors are rethrown immediately, so the
    strategy chain keeps its normal fall-through to the next path. */
async function withTransientRetry(fn, label) {
	try {
		return await fn();
	} catch (e) {
		if (!isTransientNetworkError(e)) throw e;
		const wait = RETRY_DELAY_MS + Math.floor(Math.random() * 250); // jitter
		console.log(`[video-dl bg] transient failure (${errMsg(e)}) — one retry of ${label || 'the download'} in ${wait} ms`);
		await sleep(wait);
		return await fn(); // the second failure is the final one
	}
}

/** A cancel + pause flag for an in-flight transfer.
    - cancel: `cancelled` is checked at every loop point (checked state)
      and `abort()` stops a pending fetch/read at once (checked by the
      fetch signal).
    - pause: `waitIfPaused()` blocks a read loop until resume() — the
      transfer is SUSPENDED, not lost. cancel() releases a pending
      pause-wait too (a cancel while paused must not hang). */
function makeCancelFlag() {
	const aborter = (typeof AbortController === 'function') ? new AbortController() : null;
	const flag = {
		cancelled: false,
		paused: false,
		signal: aborter ? aborter.signal : undefined,
		abort: aborter ? () => { try { aborter.abort(); } catch { } } : null,
		pause: () => { flag.paused = true; },
		resume: () => {
			flag.paused = false;
			const waiters = flag._pauseWaiters || [];
			flag._pauseWaiters = [];
			for (const w of waiters) { try { w(); } catch { } }
		},
		cancel: () => {
			flag.cancelled = true;
			const waiters = flag._pauseWaiters || [];
			flag._pauseWaiters = [];
			for (const w of waiters) { try { w(); } catch { } }
			if (flag.abort) flag.abort();
		},
		waitIfPaused: () => {
			if (flag.cancelled) {
				return Promise.reject(new Error(T('errCanceled', 'Download was canceled.')));
			}
			if (!flag.paused) return Promise.resolve();
			return new Promise((resolve) => {
				(flag._pauseWaiters = flag._pauseWaiters || []).push(resolve);
			}).then(() => {
				if (flag.cancelled) throw new Error(T('errCanceled', 'Download was canceled.'));
			});
		},
	};
	return flag;
}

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
	// Completion sound: a short local "ding" when a save finishes. OFF by
	// default and independent of notifyOnComplete (it plays even when
	// system notifications are off).
	completionSound: false,
	// Blocked sites: the content script / popup / icon logic all read
	// this; the worker uses it to keep the icon off and ignore counts.
	blockedSites: [],
	// UI mode: where the video list is shown — the toolbar popup (the
	// default) or the docked side panel. The worker switches
	// chrome.action's popup on/off and opens the panel on icon click.
	uiMode: 'popup', // 'popup' | 'sidePanel'
	// Interface language: 'auto' (follow the system) | 'en' | 'fr' | 'es' | 'uk'.
	// The worker re-translates its own strings on a change; the pages
	// re-translate themselves from their own storage listener.
	language: 'auto',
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

/** Push the FINAL state of a download to the popup (if one is open),
    same shape the content-script relay uses ({ frameId, id, status }) —
    so a popup that did not initiate this download (a stream download
    outlives its clicker, or the popup was reopened mid-transfer) still
    settles the row. Fire-and-forget: no receiver means nothing to do. */
function pushDownloadState(frameId, videoId, status) {
	if (videoId == null) return;
	try {
		chrome.runtime.sendMessage({
			type: 'videoDownloadState',
			frameId: typeof frameId === 'number' ? frameId : 0,
			id: videoId,
			status,
		}).catch(() => { });
	} catch { /* no runtime (sandbox) or no popup */ }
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
		// Interface language changed: re-translate the worker's strings
		// and rebuild the context menu (the popup re-renders itself from
		// its own listener).
		if (changes.settings.newValue && 'language' in changes.settings.newValue) {
			if (I18N && typeof I18N.reinit === 'function') {
				I18N.reinit().then(() => createContextMenu()).catch(() => { });
			}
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
			create('pvd-download', T('ctxDownload', 'Download video'));
			create('pvd-audio', T('ctxAudio', 'Save as audio only'));
		};
		if (typeof chrome.contextMenus.removeAll === 'function') chrome.contextMenus.removeAll(done);
		else done();
	} catch { /* contextMenus unavailable: the popup is the only UI */ }
}

/* The interface language: resolve + load the dictionary (the worker has
   no DOM — init(null) only resolves the locale), then re-create the
   context menu with the translated titles. Runs at startup (the first
   synchronous create below used the English fallback — the dictionary
   loads async) and on every language change. */
if (I18N && typeof I18N.init === 'function') {
	I18N.init(null).then(() => createContextMenu()).catch(() => { });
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
	// The messages are translated (T); the English text is the fallback.
	const codes = {
		SERVER_FORBIDDEN: T('errServerForbidden', 'the server refused the download (HTTP 403 — the site is blocking this request; it may need a fresh page, a login, or a different quality/source)'),
		SERVER_RETURNED_403_ERROR: T('errServerForbidden', 'the server refused the download (HTTP 403 — the site is blocking this request; it may need a fresh page, a login, or a different quality/source)'),
		SERVER_UNAUTHORIZED: T('errServerUnauthorized', 'the server refused the download (HTTP 401 — it requires authentication)'),
		FILE_NO_SPACE: T('errFileNoSpace', 'there is not enough free space in the download folder'),
		FILE_TOO_BIG: T('errFileTooBig', 'the file is too large to download'),
		IDENTITY_FAILURE: T('errIdentityFailure', 'the site failed its security check (a certificate problem)'),
		NETWORK_EMPTY: T('errNetworkEmpty', 'no network connection was available'),
		NETWORK_CHANGED: T('errNetworkChanged', 'the network changed while the download was running'),
		CANNOT_RESUME: T('errCannotResume', 'the download could not be resumed'),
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
		if (code === '404') return T('errHttp404', `The server could not find the file (HTTP ${code} — the link may have expired).`);
		if (code === '410') return T('errHttp410', `The server says the resource is gone (HTTP ${code} — the link has expired).`);
		if (code === '429') return T('errHttp429', `The server is rate-limiting (HTTP ${code} — wait a moment and retry).`);
		if (code === '503') return T('errHttp503', `The server is temporarily unavailable (HTTP ${code} — try again later).`);
		return T('errHttpOther', `The server refused the download (HTTP ${code}).`, code);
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

/** notification id -> chrome.downloads id (the targets of the COMPLETED
    notice's buttons). Pruned when the notification goes away, and capped
    so a long worker life cannot grow it unbounded. */
const notifToDownload = new Map();
const NOTIF_TO_DOWNLOAD_CAP = 20;

function rememberNotif(id, downloadsId) {
	if (id == null || downloadsId == null) return;
	notifToDownload.set(id, downloadsId);
	while (notifToDownload.size > NOTIF_TO_DOWNLOAD_CAP) {
		const oldest = notifToDownload.keys().next().value;
		notifToDownload.delete(oldest);
	}
}

function forgetNotif(id) {
	if (id != null) notifToDownload.delete(id);
}

/** The completed notice's action buttons: "Open file"
    (chrome.downloads.open — needs the downloads.open permission, granted
    by the manifest, and a user gesture, which a button click IS) and
    "Show in folder" (chrome.downloads.show). A button that cannot do its
    job falls back to the other; the notification clears itself either
    way. Guarded: a sandbox (or build) without the event never registers. */
if (typeof chrome !== 'undefined' && chrome.notifications
	&& chrome.notifications.onButtonClicked
	&& typeof chrome.notifications.onButtonClicked.addListener === 'function') {
	chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
		const dlId = notifToDownload.get(notificationId);
		forgetNotif(notificationId);
		const clear = () => { try { chrome.notifications.clear(notificationId); } catch { } };
		if (dlId == null) { clear(); return; } // a plain notice: nothing to open
		const canOpen = !!(chrome.downloads && typeof chrome.downloads.open === 'function');
		const canShow = !!(chrome.downloads && typeof chrome.downloads.show === 'function');
		if (buttonIndex === 1 && canShow) {
			// Button 2: reveal the file in its folder.
			Promise.resolve(chrome.downloads.show(dlId))
				.catch(() => { })
				.finally(clear);
			return;
		}
		if (buttonIndex === 0 && canOpen) {
			// Button 1: open the file (fall back to showing its folder
			// when open fails, e.g. the file is no longer there).
			Promise.resolve(chrome.downloads.open(dlId))
				.catch(() => { if (canShow) return chrome.downloads.show(dlId); })
				.finally(clear);
			return;
		}
		clear(); // unknown button / missing API: just dismiss
	});
}

async function notifyDownload(filename, ok, error, videoId, downloadsId) {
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
		const options = {
			type: 'basic',
			iconUrl: 'icons/icon-on-128.png',
			title: ok ? T('notifComplete', 'Download complete') : T('notifFailed', 'Download failed'),
			message: ok ? name : `${name}: ${describeError(error)}`,
			priority: ok ? 1 : 2,
		};
		// A COMPLETED download that has a downloads id gets action
		// buttons: open the file, or show it in its folder. (A failure
		// has nothing to open; a save with no id cannot be targeted.)
		if (ok && downloadsId != null) {
			options.buttons = [
				{ title: T('notifOpenFile', 'Open file') },
				{ title: T('notifShowFolder', 'Show in folder') },
			];
			rememberNotif(id, downloadsId);
		}
		chrome.notifications.create(id, options).catch(() => { });
	} catch { /* notifications are best-effort: never break the save */ }
}

/* ---------------- completion sound (optional, OFF by default) --------
   A short two-tone "ding" through the Web Audio API. Web Audio is
   document-scoped in Chromium — a real MV3 service worker has NO
   AudioContext — so the ding is played by the offscreen document
   (chrome.offscreen, AUDIO_PLAYBACK); the worker's own context is the
   fallback for non-Chrome environments that have one. It is its OWN
   setting (completionSound), independent of notifyOnComplete: a sound
   is not a system notification and works with them off. It is debounced
   per video so an "also audio" save (two saveBlob calls, video then
   audio) dings ONCE. Everything is try/caught: a failed ding must never
   break the save it celebrates. */
const COMPLETION_SOUND_TONES = [
	{ f: 880, at: 0, dur: 0.25 },       // A5
	{ f: 1174.66, at: 0.18, dur: 0.3 }, // D6 — the "ding"
];
const recentCompletionSounds = new Map();
const COMPLETION_SOUND_DEBOUNCE_MS = 4000;

/** Claim the sound slot for a video. Returns false when one already went
    out within the debounce window (an "also audio" second save). */
function claimCompletionSound(videoId) {
	if (videoId == null) return true;
	const t = recentCompletionSounds.get(videoId);
	if (t != null && Date.now() - t < COMPLETION_SOUND_DEBOUNCE_MS) return false;
	recentCompletionSounds.set(videoId, Date.now());
	if (recentCompletionSounds.size > 100) {
		const oldest = recentCompletionSounds.keys().next().value;
		recentCompletionSounds.delete(oldest);
	}
	return true;
}

async function playCompletionSound(videoId) {
	try {
		const s = await getSettings();
		if (!s.completionSound) return; // off by default
		if (!claimCompletionSound(videoId)) return; // already dinged
		// 1) Offscreen document — a real Chrome MV3 worker has NO
		//    AudioContext (it is document-scoped), so the ding is played
		//    by the extension page (extension pages are exempt from the
		//    autoplay policy, so it rings even though the page is hidden).
		if (offscreenSupported()) {
			const r = await offscreenMessage(
				{ type: 'osPlayTone', tones: COMPLETION_SOUND_TONES, volume: 0.2 }, 10000);
			if (r && r.ok) {
				console.log('[video-dl bg] completion ding scheduled (offscreen document)');
				return;
			}
			console.warn('[video-dl bg] offscreen ding failed:', (r && r.error) || 'no response');
		}
		// 2) The worker's own context (non-Chrome environments only).
		if (typeof AudioContext !== 'function') return; // no audio in this env
		const ctx = new AudioContext();
		const t0 = (typeof ctx.currentTime === 'number') ? ctx.currentTime : 0;
		const tone = (freq, at, dur) => {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.value = freq;
			gain.gain.setValueAtTime(0.0001, t0 + at);
			gain.gain.exponentialRampToValueAtTime(0.2, t0 + at + 0.02);
			gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(t0 + at);
			osc.stop(t0 + at + dur + 0.05);
		};
		tone(880, 0, 0.25);       // A5
		tone(1174.66, 0.18, 0.3); // D6 — the "ding"
		// Let the tail ring out, then release the context.
		setTimeout(() => { try { ctx.close().catch(() => { }); } catch { } }, 700);
	} catch { /* best-effort: never break the save */ }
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

/* ---------------- filename pinning (onDeterminingFilename) ----------------
   chrome.downloads.download({ filename }) is only a CREATOR SUGGESTION:
   the browser still runs its own filename determination, where the
   server's Content-Disposition can win — and on some Chromium builds the
   API parameter is not honored at all. When the browser implements
   downloads.onDeterminingFilename, we pin the wanted name through that
   event instead: a listener's suggestion outranks the creator suggestion
   (Chromium source: BeginFilenameDetermination seeds the winner from the
   creator suggestion with install-time 0 — explicitly "lower priority
   than any actual onDeterminingFilename listeners"), and it is applied
   before the target path is reserved, i.e. before a single byte is
   written. The pin is stored per-URL right before each
   downloads.download call and consumed by the event. Downloads we did
   not pin (another extension's API downloads also dispatch the event to
   us) are answered immediately with the browser's own tentative name —
   a listener that never answers stalls that download for the browser's
   15-second determination timeout. Browsers without the event keep
   today's behavior (the API filename + the enforceName rename below). */

const filenamePins = new Map(); // url -> [{ name, conflictAction, expires }]
const PIN_TTL_MS = 10 * 60 * 1000;

function pinFilename(url, name, conflictAction) {
	if (!url || !name) return;
	const now = Date.now();
	const arr = (filenamePins.get(url) || []).filter((e) => e.expires > now);
	arr.push({ name, conflictAction: conflictAction || 'uniquify', expires: now + PIN_TTL_MS });
	filenamePins.set(url, arr);
}

function takeFilenamePin(url) {
	const arr = filenamePins.get(url);
	if (!url || !arr) return null;
	const now = Date.now();
	for (let i = 0; i < arr.length; i++) {
		if (arr[i].expires > now) { arr.splice(0, i); return arr.shift(); }
	}
	filenamePins.delete(url);
	return null;
}

if (typeof chrome !== 'undefined' && typeof chrome.downloads?.onDeterminingFilename?.addListener === 'function') {
	chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
		try {
			const pin = takeFilenamePin(item && item.url);
			if (pin) {
				console.log(`[video-dl bg] onDeterminingFilename: pinning "${pin.name}" for "${item && item.url}"`);
				suggest({ filename: pin.name, conflictAction: pin.conflictAction });
				return;
			}
			// Not one of ours: keep the browser's tentative name (the
			// item's own filename) and answer, so the download is never
			// held for the determination timeout.
			const base = String((item && item.filename) || '').split(/[\\/]/).pop() || '';
			if (base) suggest({ filename: base });
		} catch (e) {
			console.warn('[video-dl bg] onDeterminingFilename suggest failed:', e);
		}
	});
	console.log('[video-dl bg] onDeterminingFilename listener registered (filename pinning active)');
}

/* ---------------- direct downloads ----------------
   The browser downloads the URL itself (instant, bytes stream straight to
   disk). Shared by the content-script path (downloadDirect message) and
   the history re-download (redownload message). Returns
   { ok: true, id } on success, { ok: false, error } otherwise. `ctx`
   carries the history/progress attribution ({ videoId, frameId, tabId,
   kind }). */
async function runDirectDownload(url, filename, ctx) {
	const c = ctx || {};
	const s = await getSettings();
	const fname = await withDownloadFolder(String(filename || ''));
	const wanted = fname.split(/[\\/]/).pop() || '';

	// The server's Content-Disposition header can override our filename,
	// so force the requested name back on once the download has settled
	// and the name is final (best-effort; some Chromium browsers such as
	// Edge don't implement downloads.fetch/update).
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
			await chrome.downloads.update(id, { filename: fname });
			console.log(`[video-dl bg] server forced "${actual}" -> renamed to "${wanted}"`);
		} catch (e) {
			console.warn('[video-dl bg] could not enforce filename:', e);
		}
	};

	// "Initiated" is not "saved": wait for the final state so an
	// interrupted download (blocked server, network drop) surfaces as an
	// error and the content script can fall back to another path. The
	// keep-alive covers the whole transfer (see syncKeepalive).
	const videoId = c.videoId != null ? c.videoId : null;
	const frameId = typeof c.frameId === 'number' ? c.frameId : 0;

	// ONE transfer attempt. A TRANSIENT failure (network drop, timeout,
	// a downloads API NETWORK_* interrupt) is retried exactly once by
	// withTransientRetry below; a cancel or a hard error (403, …) is
	// final and falls through to the content script's next strategy.
	const attempt = async () => {
		const hasOnProgress = typeof chrome.downloads?.onProgress?.addListener === 'function';
		try {
			// Pin the name through onDeterminingFilename (when the browser
			// has the event): a listener suggestion outranks the API's
			// filename parameter, so a server Content-Disposition cannot
			// steal the name before the file is written.
			pinFilename(url, fname, s.conflictAction || 'uniquify');
			const id = await chrome.downloads.download({
				url,
				filename: fname,
				conflictAction: s.conflictAction || 'uniquify',
				saveAs: !!s.saveAs,
			});
			// Track it so a cancel request can stop it.
			if (videoId != null) browserDlByVideo.set(videoId, id);
			// The history gets its line the moment the download has an id —
			// its state is merged from chrome.downloads at read time (a
			// canceled entry still shows as canceled). Fire-and-forget: a
			// history write must never break the download.
			recordHistory({
				id,
				url,
				filename: fname,
				videoId,
				tabId: c.tabId != null ? c.tabId : null,
				frameId,
				kind: c.kind || 'video',
			}).catch(() => { });
			// While the browser runs the download, relay its live progress to
			// the popup (the content script cannot see it — the download lives
			// in the browser, not the page). Guarded: some Chromium builds have
			// no onProgress (the existing tests' mocks don't either).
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
				if (state === 'canceled') throw new Error(T('errCanceled', 'Download was canceled.'));
				if (state === 'complete') {
					await enforceName(id);
					// A "timeout" is still running: no notice yet. The
					// downloads id rides the notice (its action buttons),
					// and the completion sound is independent of it.
					notifyDownload(wanted, true, null, videoId, id);
					playCompletionSound(videoId).catch(() => { });
				}
				return { ok: true, id };
			} finally {
				if (onProgress) chrome.downloads.onProgress.removeListener(onProgress);
			}
		} finally {
			// The transfer is over (completed, failed, or canceled):
			// a later cancel request must not touch this id.
			if (videoId != null) browserDlByVideo.delete(videoId);
		}
	};

	beginTransfer();
	console.log(`[video-dl bg] direct download started: "${url}" -> "${fname}"`);
	try {
		return await withTransientRetry(attempt, 'direct download');
	} catch (e) {
		return { ok: false, error: errMsg(e) };
	} finally {
		endTransfer();
	}
}

/* ---------------- download history ----------------
   The last N chrome.downloads saves — the popup's history view. An entry
   is recorded the moment the download has an id (see
   runDirectDownload / saveBlob); its state is merged from the live
   chrome.downloads at read time, so in-flight, canceled and interrupted
   downloads all show correctly. Every storage call is guarded: a sandbox
   (or browser) without a working storage.local must never break a save. */

const HISTORY_KEY = 'downloadHistory';
const HISTORY_CAP = 50;

async function getHistory() {
	try {
		if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
			&& typeof chrome.storage.local.get === 'function') {
			const out = await chrome.storage.local.get(HISTORY_KEY);
			const list = out && out[HISTORY_KEY];
			if (Array.isArray(list)) return list;
		}
	} catch { /* storage unavailable: empty history */ }
	return [];
}

async function setHistory(list) {
	try {
		if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
			&& typeof chrome.storage.local.set === 'function') {
			await chrome.storage.local.set({ [HISTORY_KEY]: list });
		}
	} catch { /* storage unavailable: the save itself is unaffected */ }
}

/** Add one save to the top of the history (deduped by downloads id). */
async function recordHistory(entry) {
	if (!entry || entry.id == null) return;
	const item = {
		id: entry.id,
		url: (typeof entry.url === 'string' && /^https?:/i.test(entry.url)) ? entry.url : null,
		filename: String(entry.filename || 'file'),
		startedAt: (typeof entry.startedAt === 'number' && entry.startedAt > 0) ? entry.startedAt : Date.now(),
		videoId: entry.videoId != null ? entry.videoId : null,
		tabId: entry.tabId != null ? entry.tabId : null,
		frameId: entry.frameId != null ? entry.frameId : null,
		kind: entry.kind || 'video',
	};
	const list = (await getHistory()).filter((e) => e && e.id !== item.id);
	list.unshift(item);
	if (list.length > HISTORY_CAP) list.length = HISTORY_CAP;
	await setHistory(list);
}

/** id -> the LIVE chrome.downloads item (or an empty map when the API is
    unavailable — history entries then simply show as "removed"). */
async function liveDownloadStates() {
	try {
		if (typeof chrome !== 'undefined' && chrome.downloads
			&& typeof chrome.downloads.search === 'function') {
			const items = await chrome.downloads.search({});
			const map = new Map();
			for (const d of items) {
				if (d && d.id != null) map.set(d.id, d);
			}
			return map;
		}
	} catch { /* downloads API unavailable */ }
	return new Map();
}

/* ---------------- HLS / DASH manifests ----------------
   Parsed in the worker (the only context that can fetch the manifest
   cross-origin) with plain string matching — no DOMParser (the service
   worker has no DOM). Enough for the common patterns:
     HLS master playlist  -> one variant per #EXT-X-STREAM-INF (the
                             variant's media playlist is its plan);
     HLS media playlist   -> the single quality, segments from the
                             #EXTINF lines;
     DASH MPD             -> one variant per <Representation> (video
                             AdaptationSets first), segments from a
                             SegmentTemplate ($Number$ / $Time$ +
                             SegmentTimeline) or a SegmentURL list.
   Anything unrecognized degrades to "no variants" (listStreamVariants
   answers ok:false with a reason) instead of a broken download. */

/** Resolve `ref` against `base` (absolute refs pass through). */
function resolveUrl(base, ref) {
	const u = String(ref || '').trim();
	if (!u) return null;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || u.startsWith('blob:') || u.startsWith('data:')) return u;
	try {
		return new URL(u, base).toString();
	} catch { /* relative against a broken base: best effort */ }
	return u;
}

/** An attribute value from an HLS tag's attribute string. Both spellings
    are legal (RFC 8216): quoted (CODECS="avc1.4d401e,mp4a.40.2") and bare
    (BANDWIDTH=1000000, RESOLUTION=1280x720) — the bare form is what
    ffmpeg / shaka / most packagers actually emit, so match it too. */
function hlsAttr(attrs, name) {
	const text = String(attrs || '');
	const q = text.match(new RegExp(name + '="([^"]*)"'));
	if (q) return q[1];
	const b = text.match(new RegExp(name + '=([^,\\s]+)'));
	return b ? b[1] : null;
}

/** Parse an HLS playlist (master or media) into the shared shape:
    { type, variants: [{ bandwidth, resolution, codecs, label, url, plan }] }.
    Returns null when neither variants nor segments are found. */
function parseHlsManifest(text, baseUrl) {
	const lines = String(text || '').split(/\r?\n/);
	const variants = [];
	const segments = [];
	let pending = null;
	// CMAF/fMP4: the #EXT-X-MAP in effect for the following segments —
	// its init segment (the moov with the track definitions) must lead
	// the byte stream, or the concatenated file has no codec/track info
	// and will not play. A mid-stream MAP change (a remux) re-announces
	// one; each segment carries the MAP it was announced under.
	let currentInit = null;
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		if (line.startsWith('#EXT-X-STREAM-INF:')) {
			const a = line.slice('#EXT-X-STREAM-INF:'.length);
			pending = {
				kind: 'variant',
				bandwidth: Number(hlsAttr(a, 'BANDWIDTH')) || 0,
				resolution: hlsAttr(a, 'RESOLUTION'),
				codecs: hlsAttr(a, 'CODECS'),
				url: null,
			};
			continue;
		}
		if (line.startsWith('#EXTINF:')) {
			const dur = Number(line.slice('#EXTINF:'.length).split(',')[0]);
			pending = { kind: 'segment', duration: Number.isFinite(dur) && dur > 0 ? dur : 0 };
			continue;
		}
		if (line.startsWith('#EXT-X-MAP:')) {
			const a = line.slice('#EXT-X-MAP:'.length);
			const uri = hlsAttr(a, 'URI');
			if (uri) {
				let size = 0;
				let offset = 0;
				const br = hlsAttr(a, 'BYTERANGE'); // "length" or "length@offset"
				if (br) {
					const [len, off] = String(br).split('@');
					size = Number(len) || 0;
					offset = Number(off) || 0;
				}
				currentInit = { url: resolveUrl(baseUrl, uri), size, offset };
			}
			continue;
		}
		if (line.startsWith('#')) { pending = null; continue; } // other tags
		const url = resolveUrl(baseUrl, line);
		if (!url) continue;
		if (!pending) continue;
		if (pending.kind === 'variant') {
			pending.url = url;
			variants.push(pending);
		} else {
			segments.push({ url, size: 0, duration: pending.duration, init: currentInit });
		}
		pending = null;
	}
	if (variants.length) {
		return {
			type: 'hls-master',
			variants: variants.map((v) => ({
				bandwidth: v.bandwidth,
				resolution: v.resolution,
				codecs: v.codecs,
				label: null,
				url: v.url,
				plan: { kind: 'hls-variant', url: v.url },
			})),
		};
	}
	if (segments.length) {
		return {
			type: 'hls-media',
			variants: [{
				bandwidth: 0,
				resolution: null,
				codecs: null,
				label: null,
				url: baseUrl, // the single quality IS the media playlist
				plan: { kind: 'hls-media', url: baseUrl, segments },
			}],
		};
	}
	return null;
}

/** An attribute value from a DASH element block (<Representation ...>).
    The name must start a token (start of the tag or after whitespace), so
    width="640" is found in bandwidth="800000" width="640" — not the
    width="…" INSIDE "bandwidth=…" (a bare substring match would return
    800000 as the width). */
function dashAttr(block, name) {
	const m = String(block || '').match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
	return m ? m[1] : null;
}

/** An ISO 8601 duration ("PT1H30M45S", "P1DT2H", "PT30.5S") in seconds.
    0 when the value is missing or unparseable. */
function iso8601DurationToSeconds(value) {
	const m = String(value || '').trim().toUpperCase().match(
		/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
	if (!m) return 0;
	return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600
		+ (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0);
}

/** Parse a DASH MPD into the shared shape. Returns null when no video
    Representation with resolvable segments is found. */
function parseDashManifest(text, baseUrl) {
	const xml = String(text || '');
	// The presentation duration lives on the MPD ROOT (mediaPresentationDuration
	// "PT30S", or a plain duration in seconds) — NOT in the SegmentTemplate,
	// whose duration="480000" timescale="90000" is a tick count. Reading the
	// first duration attribute anywhere (the old behavior) inflated the
	// segment count to ~timescale (90 000 phantom segments).
	const rootMatch = xml.match(/<MPD\b[^>]*>/);
	const root = rootMatch ? rootMatch[0] : '';
	const mpdDur = iso8601DurationToSeconds(dashAttr(root, 'mediaPresentationDuration'))
		|| Number(dashAttr(root, 'duration')) || 0;

	// SegmentTemplate (MPD- or AdaptationSet-level): the first one wins.
	const tplMatch = xml.match(/<SegmentTemplate\b[^>]*>/);
	const tpl = tplMatch ? tplMatch[0] : '';
	const tplMedia = dashAttr(tpl, 'media');
	const tplInit = dashAttr(tpl, 'initialization');
	const tplStart = Number(dashAttr(tpl, 'startNumber')) || 1;
	const tplDur = Number(dashAttr(tpl, 'duration')) || 0;
	const tplScale = Number(dashAttr(tpl, 'timescale')) || 1;

	// SegmentList: explicit <SegmentURL media="..."> entries.
	const segList = [];
	for (const m of xml.matchAll(/<SegmentURL\b[^>]*>/g)) {
		const u = dashAttr(m[0], 'media');
		if (u) segList.push(resolveUrl(baseUrl, u));
	}

	// SegmentTimeline: S entries (t, d, r) in the template's timescale.
	const timeline = [];
	for (const m of xml.matchAll(/<S\b[^>]*>/g)) {
		const s = m[0];
		const t = Number(dashAttr(s, 't')) || 0;
		const d = Number(dashAttr(s, 'd')) || 0;
		const rRaw = dashAttr(s, 'r');
		const r = rRaw != null ? (Number(rRaw) || 0) : 0;
		timeline.push({ t, d, r });
	}
	const segTimes = [];
	for (const s of timeline) {
		for (let k = 0; k <= s.r; k++) segTimes.push(s.t + k * s.d);
	}

	// Segment count for $Number$ / $Time$ templates.
	let segCount = 0;
	if (tplDur > 0 && mpdDur > 0) {
		const segDurSec = tplDur / tplScale;
		if (segDurSec > 0) segCount = Math.max(1, Math.ceil(mpdDur / segDurSec));
	}
	if (!segCount && segTimes.length) segCount = segTimes.length;

	// Representations (video first: a mimeType of video/* or a known video
	// codec; otherwise width/height; otherwise the first set).
	const reps = [];
	for (const m of xml.matchAll(/<Representation\b[^>]*>/g)) {
		const b = m[0];
		const mime = dashAttr(b, 'mimeType') || '';
		const codecs = dashAttr(b, 'codecs') || '';
		const width = Number(dashAttr(b, 'width')) || 0;
		const height = Number(dashAttr(b, 'height')) || 0;
		const isVideo = mime.startsWith('video/') ||
			/avc1|hev1?|hvc1|vp[89]|av01/i.test(codecs) || (width > 0 && height > 0);
		reps.push({
			bandwidth: Number(dashAttr(b, 'bandwidth')) || 0,
			codecs: codecs || null,
			resolution: (width > 0 && height > 0) ? `${width}x${height}` : null,
			isVideo,
		});
	}
	if (!reps.length) return null;

	// The variant's segments (all Representations share the template).
	const initUrl = tplInit ? resolveUrl(baseUrl, tplInit) : null;
	const buildSegments = () => {
		const out = [];
		if (segList.length) {
			for (const u of segList) out.push({ url: u, size: 0 });
			return out;
		}
		if (tplMedia && tplMedia.includes('$Number$')) {
			for (let i = 0; i < segCount; i++) {
				const u = resolveUrl(baseUrl, tplMedia.replace('$Number$', String(tplStart + i)));
				if (u) out.push({ url: u, size: 0 });
			}
			return out;
		}
		if (tplMedia && tplMedia.includes('$Time$')) {
			for (let i = 0; i < segCount; i++) {
				const t = segTimes[i] != null ? segTimes[i] : (tplDur > 0 ? i * tplDur : 0);
				const u = resolveUrl(baseUrl, tplMedia.replace('$Time$', String(t)));
				if (u) out.push({ url: u, size: 0 });
			}
		}
		return out;
	};
	const segments = buildSegments();
	if (!segments.length) return null; // nothing resolvable to fetch

	const videoReps = reps.filter((r) => r.isVideo);
	const chosen = videoReps.length ? videoReps : reps;
	return {
		type: 'dash',
		variants: chosen.map((r, i) => ({
			bandwidth: r.bandwidth,
			resolution: r.resolution,
			codecs: r.codecs,
			label: null,
			url: `${baseUrl}#rep-${i}`, // synthetic id (the picker's match key)
			plan: { kind: 'dash', initUrl, segments },
		})),
	};
}

/** Fetch a manifest's TEXT in the worker context. The cancel flag aborts
    an in-flight fetch (and a cancel before the fetch is a hard stop). */
async function fetchManifestText(url, cancelFlag) {
	if (cancelFlag && cancelFlag.cancelled) throw new Error(T('errCanceled', 'Download was canceled.'));
	let res;
	try {
		res = await fetch(url, {
			credentials: 'include',
			cache: 'no-store',
			signal: (cancelFlag && cancelFlag.signal) || undefined,
		});
	} catch (e) {
		if (cancelFlag && cancelFlag.cancelled) throw new Error(T('errCanceled', 'Download was canceled.'));
		throw e;
	}
	if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
	return res.text();
}

/** Parse a manifest's TEXT into the shared shape. A manifest that parses
    to nothing is offered as a single plain-file variant — the downloader
    can still fetch it as-is. (Text, not a url: the same parse serves the
    worker's own fetch AND the manifest text the content script fetches
    in the page context.) */
function parseManifestText(text, url) {
	if (String(text || '').trim() === '') throw new Error(T('errManifestEmpty', 'The stream manifest is empty.'));
	const isDash = /\.mpd(\?|#|$)/i.test(url) || /^\s*<\?xml/i.test(text) || /<MPD\b/i.test(text);
	let parsed = isDash ? parseDashManifest(text, url) : parseHlsManifest(text, url);
	if (!parsed) {
		parsed = isDash ? parseHlsManifest(text, url) : parseDashManifest(text, url); // cross-check
	}
	if (!parsed || !parsed.variants || !parsed.variants.length) {
		return {
			type: 'file',
			variants: [{
				bandwidth: 0, resolution: null, codecs: null, label: null,
				url, plan: { kind: 'file', url },
			}],
		};
	}
	return parsed;
}

/** Fetch a manifest (in the worker) and parse it — the worker-context
    half of the manifest path. */
async function fetchAndParseManifest(url, cancelFlag) {
	const text = await fetchManifestText(url, cancelFlag);
	return parseManifestText(text, url);
}

/** The user's variant choice (a variant url) or 'auto' -> the
    highest-bandwidth variant. */
function pickVariant(manifest, choice) {
	if (!manifest || !Array.isArray(manifest.variants) || !manifest.variants.length) return null;
	if (choice && choice !== 'auto') {
		const byUrl = manifest.variants.find((v) => v && v.url === choice);
		if (byUrl) return byUrl;
	}
	let best = manifest.variants[0];
	for (const v of manifest.variants) {
		if ((v && v.bandwidth || 0) > (best && best.bandwidth || 0)) best = v;
	}
	return best;
}

/** The hls-media plan's byte stream: each segment's #EXT-X-MAP init
    segment (the fMP4 moov) must LEAD the segments it applies to —
    without it the file has no track definitions and will not play
    (the CMAF shape). One init per MAP change (a mid-stream remux
    re-announces a new one); the common single-MAP case is one init in
    front of the first segment. initRange marks a BYTERANGE init (a
    slice of a shared init file) for the Range fetch below. */
function hlsSegmentsWithInit(plan) {
	const out = [];
	let lastInitKey = null;
	for (const seg of (plan && plan.segments) || []) {
		const init = seg && seg.init;
		if (init && init.url) {
			const key = init.url + '@' + (init.offset || 0) + '/' + (init.size || 0);
			if (key !== lastInitKey) {
				out.push({
					url: init.url,
					size: init.size || 0,
					duration: 0,
					initRange: init.size
						? { start: init.offset || 0, end: (init.offset || 0) + (init.size || 0) - 1 }
						: null,
				});
				lastInitKey = key;
			}
		}
		out.push(seg);
	}
	return out;
}

/** Resolve a variant to { url, segments }: an hls-master variant's media
    playlist is fetched for its segments; hls-media / dash plans already
    carry them; a 'file' plan is the single URL itself. `fetchText(url)`
    is the manifest-text fetcher for the caller's context: the worker's
    own fetch (its identity) or the content script's page-context fetch
    (the page's identity) — a master playlist's media playlist must come
    through the SAME context as the master did. */
async function resolveVariantPlan(manifest, variant, fetchText) {
	const plan = (variant && variant.plan) || {};
	if (plan.kind === 'dash') {
		// DASH fMP4: the initialization segment must lead the byte stream.
		const segments = (plan.segments || []).slice();
		if (plan.initUrl) segments.unshift({ url: plan.initUrl, size: 0 });
		return { url: variant.url, segments };
	}
	if (plan.kind === 'hls-media') {
		// CMAF HLS: the EXT-X-MAP init segment must lead too (same rule
		// as DASH — without the moov the file will not play).
		return { url: variant.url, segments: hlsSegmentsWithInit(plan) };
	}
	if (plan.kind === 'hls-variant' && plan.url) {
		const inner = await parseManifestText(await fetchText(plan.url), plan.url);
		if (inner.type === 'hls-media') {
			return { url: variant.url, segments: hlsSegmentsWithInit(inner.variants[0] && inner.variants[0].plan) };
		}
		const innerVariant = pickVariant(inner, 'auto');
		if (innerVariant && innerVariant.plan && innerVariant.plan.kind === 'hls-media') {
			return { url: variant.url, segments: hlsSegmentsWithInit(innerVariant.plan) };
		}
		return { url: variant.url, segments: [{ url: plan.url, size: 0 }] };
	}
	return { url: variant.url, segments: [{ url: variant.url, size: 0 }] };
}

/** Throttled progress push for a segment download: at most one per
    100 ms, so a burst of tiny segments cannot flood the popup. */
function makeProgressReporter(frameId, videoId) {
	let last = 0;
	return (received, total) => {
		const now = Date.now();
		if (now - last < PROGRESS_PUSH_INTERVAL_MS && !(total > 0 && received >= total)) return;
		last = now;
		pushProgress(frameId, videoId, received, total);
	};
}

/** Fetch every segment in order and concatenate it into one Blob.
    Returns { blob, mime } (the mime is the first segment's
    Content-Type). Cancel: checked between segments and via the fetch
    signal (a pending read is aborted at once). */
async function downloadSegmentList(segments, total, report, cancelFlag) {
	if (!segments || !segments.length) {
		throw new Error(T('errNoSegments', 'The stream playlist has no segments.'));
	}
	const canceled = () => new Error(T('errCanceled', 'Download was canceled.'));
	const parts = [];
	let received = 0;
	let mime = 'application/octet-stream';
	for (let i = 0; i < segments.length; i++) {
		if (cancelFlag && cancelFlag.cancelled) throw canceled();
		// Paused: hold at this segment until resume (or cancel, which
		// waitIfPaused turns into a cancel error).
		if (cancelFlag && typeof cancelFlag.waitIfPaused === 'function') {
			await cancelFlag.waitIfPaused();
		}
		let res;
		try {
			res = await fetch(segments[i].url, {
				credentials: 'include',
				cache: 'no-store',
				signal: (cancelFlag && cancelFlag.signal) || undefined,
				// A #EXT-X-MAP with BYTERANGE is a slice of a shared init
				// file: fetch only that slice.
				headers: segments[i].initRange
					? { Range: `bytes=${segments[i].initRange.start}-${segments[i].initRange.end}` }
					: undefined,
			});
		} catch (e) {
			if (cancelFlag && cancelFlag.cancelled) throw canceled();
			throw e;
		}
		if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
		const buf = await res.arrayBuffer();
		if (cancelFlag && cancelFlag.cancelled) throw canceled();
		if (i === 0) {
			const ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
			if (ct) mime = ct.split(';')[0].trim() || mime;
		}
		if (buf.byteLength) parts.push(new Uint8Array(buf));
		received += buf.byteLength;
		if (report) report(received, total);
	}
	if (!received) throw new Error(T('errEmptyBody', 'The video returned an empty body.'));
	// CMAF/DASH: the init (the FIRST part) carries the moov, and a live
	// muxer writes its durations as zero — the file plays but every player
	// and the OS property panel report "no length". Write the stream's real
	// total (the segments' declared durations) into it. No-op for a TS
	// stream (no moov) or when no duration is known.
	const totalSeconds = (segments || []).reduce((n, s) => n + (Number(s && s.duration) || 0), 0);
	if (totalSeconds > 0 && parts.length) {
		try {
			const fmp4 = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlFmp4;
			if (fmp4 && typeof fmp4.patchDuration === 'function') fmp4.patchDuration(parts[0], totalSeconds);
		} catch { /* best-effort: the save still proceeds, just without a length */ }
	}
	return { blob: new Blob(parts, { type: mime }), mime };
}

/** Swap the filename's extension for .ts (a TS-segment stream saves as
    a .ts file). */
function ensureTsName(filename) {
	const stem = String(filename || '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
	return (stem || 'video') + '.ts';
}

/* ---------------- page-context stream downloads ----------------
   "The page plays it, the extension gets a 403" is the hotlink-gate
   signature: the CDN checks the request's identity (usually the Referer,
   sometimes more) and whitelists the page's own media requests. The
   worker's fetches (extension identity, no page Referer) and the
   browser-driven download are exactly what it refuses. The cure is to
   make the PAGE do the fetching — its requests are indistinguishable
   from the player's — and ship the bytes to the worker over the usual
   chunk job (whose save funnel — folder, conflict, save-as, audio,
   history, sound — is unchanged). The manifest TEXT and the segment
   list are plain JSON, so they cross the messaging boundary fine. */

/** True when a page can be messaged at all (the precondition for the
    page-context path). */
function pageReachable(tabId) {
	return typeof chrome !== 'undefined' && chrome.tabs
		&& typeof chrome.tabs.sendMessage === 'function'
		&& tabId != null && tabId >= 0;
}

/** Ask the content script to fetch a manifest's TEXT in the page's own
    context. Resolves to its answer object: { ok: true, text } or
    { ok: false, error } — never rejects (a dead tab, a hung frame and
    a refusal are all just answers the caller can fall back from). */
function fetchManifestTextViaPage(tabId, frameId, url, timeoutMs) {
	if (!timeoutMs) timeoutMs = 30000; // a manifest is small; a hung frame is not a wait
	return new Promise((resolve) => {
		let done = false;
		const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
		const timer = setTimeout(
			() => finish({ ok: false, error: 'timeout waiting for the page' }),
			timeoutMs);
		try {
			chrome.tabs.sendMessage(tabId, { type: 'streamFetchText', url }, { frameId })
				.then((resp) => finish(resp || { ok: false, error: 'no response from the page' }))
				.catch((e) => finish({ ok: false, error: (e && e.message) || String(e) }));
		} catch (e) {
			finish({ ok: false, error: (e && e.message) || String(e) });
		}
	});
}

/** Ask the content script to fetch the plan's segments in the page's
    context and ship the bytes over the usual chunk job. Resolves to the
    job's result object ({ ok, ... } from the save funnel) — never
    rejects (a refused fetch, a lost page and a cancel are all answers). */
function shipSegmentsViaPage(tabId, frameId, plan) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (r) => { if (!done) { done = true; resolve(r); } };
		try {
			chrome.tabs.sendMessage(tabId, { type: 'streamSegments', ...plan }, { frameId })
				.then((resp) => finish(resp || { ok: false, error: 'no response from the page' }))
				.catch((e) => finish({ ok: false, error: (e && e.message) || String(e) }));
		} catch (e) {
			finish({ ok: false, error: (e && e.message) || String(e) });
		}
	});
}

/** Resolve the stream to a segment plan the CONTENT SCRIPT can fetch:
    manifest text (page context) -> parse -> variant -> plan. Returns
    the ship plan ({ segments, total, mime, filename, videoId,
    audioOnly, alsoAudio }); throws when the page path cannot produce
    it (the caller then falls back to the worker fetch, unless the user
    canceled). */
async function downloadStreamViaPage(tabId, frameId, msg, cancelFlag) {
	const manifestUrl = String(msg.manifestUrl || '');
	const fetchText = async (u) => {
		const r = await fetchManifestTextViaPage(tabId, frameId, u);
		if (!r || !r.ok || typeof r.text !== 'string') {
			throw new Error((r && r.error) || 'The page could not fetch the manifest');
		}
		return r.text;
	};
	const manifest = parseManifestText(await fetchText(manifestUrl), manifestUrl);
	if (cancelFlag && cancelFlag.cancelled) throw new Error(T('errCanceled', 'Download was canceled.'));
	const variant = pickVariant(manifest, String(msg.variant || 'auto'));
	if (!variant) throw new Error(T('errNoVariants', 'The manifest offers no downloadable video variants.'));
	const plan = await resolveVariantPlan(manifest, variant, fetchText);
	const segments = plan.segments || [];
	if (!segments.length) throw new Error(T('errNoSegments', 'The stream playlist has no segments.'));
	const total = segments.every((s) => s.size > 0)
		? segments.reduce((n, s) => n + s.size, 0)
		: 0;
	const firstSeg = String((segments[0] && segments[0].url) || '');
	let filename = String(msg.filename || 'video');
	// A .ts segment stream saves as .ts (the same rule the worker path
	// applies from the fetched mime; here it is decided from the URL,
	// which the plan already resolved).
	if (/\.(ts)(\?|#|$)/i.test(firstSeg) && !/\.ts$/i.test(filename)) {
		filename = ensureTsName(filename);
	}
	console.log(`[video-dl bg] page-context stream plan: "${manifestUrl}" -> ${segments.length} segment(s) (tab ${tabId} / frame ${frameId}) -> "${filename}"`);
	return {
		segments,
		total,
		// The blob's type: .ts segments are MPEG-TS, everything else
		// here (fMP4 / progressive) is MP4-shaped.
		mime: /\.(ts)(\?|#|$)/i.test(firstSeg) ? 'video/mp2t' : 'video/mp4',
		filename,
		videoId: msg.videoId != null ? msg.videoId : null,
		audioOnly: !!msg.audioOnly,
		alsoAudio: !!msg.alsoAudio,
	};
}

/* ---------------- pause / resume ----------------
   The background is the authority on an in-flight transfer, so it owns
   pause/resume: the popup asks, the worker applies it to whichever
   tracker holds the video — a chrome.downloads save (the direct
   strategy, or the blob-save phase of every other strategy: that IS
   the transfer), a chunk-stream job (incoming bytes are held), or a
   background fetch / segment loop (the pause gate blocks the read). */

/** Pause or resume this video's in-flight transfer. Returns
    { ok: true, paused } or { ok: false, error } — the error text is what
    the popup shows in the button's title when the transfer cannot be
    paused (already settled, a path without a gate, …). */
async function setPaused(videoId, paused) {
	if (videoId == null) {
		return { ok: false, error: T('pauseNotActive', 'This download is not active.') };
	}
	// 1) A browser-driven save — pause/resume it in the browser.
	const dlId = browserDlByVideo.get(videoId);
	if (dlId != null) {
		const fn = paused
			? (chrome.downloads && chrome.downloads.pause)
			: (chrome.downloads && chrome.downloads.resume);
		if (typeof fn !== 'function') {
			return { ok: false, error: T('pauseNotActive', 'This download is not active.') };
		}
		try {
			const p = fn.call(chrome.downloads, dlId);
			if (p && typeof p.catch === 'function') await p;
			return { ok: true, paused };
		} catch (e) {
			// The browser refuses (already in the requested state, or the
			// download settled between the render and the click).
			return { ok: false, error: errMsg(e) };
		}
	}
	// 2) A chunk-stream job: hold the incoming bytes (background-side —
	//    the content script cannot backpressure).
	const jobId = jobByVideo.get(videoId);
	if (jobId) {
		const job = jobs.get(jobId);
		if (job) {
			if (paused === !!job.paused) {
				return {
					ok: false,
					error: paused
						? T('pauseNotActive', 'This download is not active.')
						: T('resumeNotPaused', 'This download is not paused.'),
				};
			}
			job.paused = paused;
			if (!paused) {
				drainHold(job);
				pushJobProgress(job);
			}
			return { ok: true, paused };
		}
	}
	// 3) A background fetch / stream segment download: the pause gate.
	const flag = bgFetchByVideo.get(videoId);
	if (flag && typeof flag.pause === 'function') {
		if (paused === !!flag.paused) {
			return {
				ok: false,
				error: paused
					? T('pauseNotActive', 'This download is not active.')
					: T('resumeNotPaused', 'This download is not paused.'),
			};
		}
		if (paused) flag.pause();
		else flag.resume();
		return { ok: true, paused };
	}
	return { ok: false, error: T('pauseNotActive', 'This download is not active.') };
}

/** The LIVE pause state of a video's in-flight transfer (the popup
    starts its button in the right place when a download was paused
    before this popup opened). `active` is false once nothing is in
    flight for the video. */
async function getPauseState(videoId) {
	if (videoId == null) return { active: false, paused: false };
	const dlId = browserDlByVideo.get(videoId);
	if (dlId != null) {
		let paused = false;
		try {
			if (chrome.downloads && typeof chrome.downloads.fetch === 'function') {
				const d = await chrome.downloads.fetch(dlId);
				paused = !!(d && d.state && d.state.current === 'paused');
			}
		} catch { /* state unknown: assume running */ }
		return { active: true, paused };
	}
	const jobId = jobByVideo.get(videoId);
	if (jobId) {
		const job = jobs.get(jobId);
		if (job) return { active: true, paused: !!job.paused };
	}
	const flag = bgFetchByVideo.get(videoId);
	if (flag) return { active: true, paused: !!flag.paused };
	return { active: false, paused: false };
}

/* ---------------- messages ---------------- */

const HOST_ORIGINS = ['http://*/*', 'https://*/*'];

/** True if the host permission is granted. (No prompt here: if it were
    ever missing, the popup asks, since it holds the user gesture.) */
async function hasHostPermission() {
	try {
		return await chrome.permissions.contains({ origins: HOST_ORIGINS });
	} catch {
		return false;
	}
}

/** True if we may fetch cross-origin URLs from the worker. The host
    permission is required (granted at install); the request below is a
    defensive fallback in case it is ever missing. */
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
		// The request as the content script sent it (runDirectDownload
		// logs the folder-resolved name right before it starts).
		console.log(`[video-dl bg] direct download requested: url="${msg.url}" filename="${msg.filename}" videoId=${msg.videoId != null ? msg.videoId : 'null'}`);
		// The folder setting is applied in runDirectDownload (and in
		// saveBlob() for the other paths): the filename is relative to the
		// browser's download directory and subfolders are created on the
		// fly. A failed direct download is INTERMEDIATE: the content
		// script falls back to the page fetch and then the background
		// fetch, any of which may still succeed. The FINAL failure (all
		// paths exhausted) is notified by the downloadViaBackground /
		// saveBlob paths and the content script's backstop — notifying
		// here would raise a false alarm whenever a fallback recovers.
		(async () => {
			sendResponse(await runDirectDownload(
				String(msg.url || ''), String(msg.filename || ''),
				{
					videoId: msg.videoId != null ? msg.videoId : null,
					frameId: senderFrameId(sender),
					tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
					kind: 'video',
				}));
		})();
		return true; // async response
	}

	if (msg.type === 'saveCapture') {
		// A SEALED MediaSource capture from the content script: the url is
		// a blob: object URL the page created over its storage-bucket
		// capture file. The browser process resolves page-origin blob:
		// URLs, so the SAME chrome.downloads funnel as a direct download
		// saves it — download subfolder, filename pin + conflict action,
		// save-as, history, progress, notification and completion sound
		// all apply unchanged. The tab must stay alive until the save
		// settles (the object URL is tied to its registry).
		console.log(`[video-dl bg] capture save requested: url="${msg.url}" filename="${msg.filename}" videoId=${msg.videoId != null ? msg.videoId : 'null'} size=${msg.size != null ? msg.size : 'unknown'}`);
		(async () => {
			sendResponse(await runDirectDownload(
				String(msg.url || ''), String(msg.filename || ''),
				{
					videoId: msg.videoId != null ? msg.videoId : null,
					frameId: senderFrameId(sender),
					tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
					kind: 'video',
				}));
		})();
		return true; // async response
	}

	if (msg.type === 'getDownloadHistory') {
		// The popup's history view: the recorded entries with their LIVE
		// state (a download that is still running / was canceled shows as
		// such; a file the user deleted from the download folder shows as
		// "removed").
		(async () => {
			try {
				const [list, states] = await Promise.all([getHistory(), liveDownloadStates()]);
				const history = list.map((e) => {
					const d = states.get(e.id);
					const state = (d && d.state) || 'unknown';
					return {
						...e,
						state,
						filename: (d && d.filename) || e.filename,
						size: (d && typeof d.fileSize === 'number') ? d.fileSize : null,
					};
				});
				sendResponse({ ok: true, history });
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'redownload') {
		// Repeat a history entry: an http(s) source goes through the
		// browser download again; a captured blob: stream is re-driven
		// through the content script (if its tab + frame still exist).
		(async () => {
			try {
				const list = await getHistory();
				const item = list.find((e) => e.id === msg.historyId);
				if (!item) {
					sendResponse({ ok: false, error: T('histNoRedownload', 'This download can no longer be repeated.') });
					return;
				}
				if (item.url) {
					const res = await runDirectDownload(item.url, item.filename, {
						videoId: item.videoId != null ? item.videoId : null,
						frameId: item.frameId != null ? item.frameId : 0,
						tabId: item.tabId != null ? item.tabId : null,
						kind: item.kind || 'video',
					});
					if (!res || !res.ok) res = { ok: false, error: T('errRedownload', 'Could not re-download: $1', (res && res.error) || 'unknown error') };
					sendResponse(res);
					return;
				}
				if (item.tabId == null || item.videoId == null) {
					sendResponse({ ok: false, error: T('histNoRedownload', 'This download can no longer be repeated.') });
					return;
				}
				try {
					const resp = await chrome.tabs.sendMessage(
						item.tabId,
						{
							type: 'downloadVideo',
							id: item.videoId,
							filename: item.filename,
							audioOnly: item.kind === 'audio',
						},
						{ frameId: item.frameId != null ? item.frameId : 0 },
					);
					sendResponse(resp && resp.ok
						? { ok: true }
						: { ok: false, error: (resp && resp.error) || T('histNoRedownload', 'This download can no longer be repeated.') });
				} catch (e) {
					sendResponse({ ok: false, error: T('histNoRedownload', 'This download can no longer be repeated.') });
				}
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'openFile') {
		// Show the history entry in the browser's download folder.
		(async () => {
			try {
				const list = await getHistory();
				const item = list.find((e) => e.id === msg.historyId);
				if (!item || item.id == null) {
					sendResponse({ ok: false, error: T('histOpenError', 'Could not open the file (it may no longer exist).') });
					return;
				}
				if (!chrome.downloads || typeof chrome.downloads.show !== 'function') {
					sendResponse({ ok: false, error: T('histOpenError', 'Could not open the file (it may no longer exist).') });
					return;
				}
				const p = chrome.downloads.show(item.id);
				if (p && typeof p.catch === 'function') await p;
				sendResponse({ ok: true });
			} catch (e) {
				sendResponse({ ok: false, error: T('histOpenError', 'Could not open the file (it may no longer exist).') });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'clearHistory') {
		(async () => {
			try {
				await setHistory([]);
				sendResponse({ ok: true });
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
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
					try { port.postMessage({ type: 'result', ok: false, error: T('errCanceled', 'Download was canceled.') }); } catch { }
				}
			}
			const dlId = browserDlByVideo.get(videoId);
			if (dlId != null) {
				try { chrome.downloads.cancel(dlId).catch(() => { }); } catch { }
			}
			const flag = bgFetchByVideo.get(videoId);
			if (flag) {
				// cancel() (not just the flag flip) so a transfer that is
				// PAUSED in its read loop is released too — a cancel while
				// paused must not hang.
				if (typeof flag.cancel === 'function') {
					flag.cancel();
				} else {
					flag.cancelled = true;
					if (flag.abort) flag.abort(); // stop a pending fetch/read at once
				}
			}
		}
		sendResponse({ ok: true });
		return;
	}

	if (msg.type === 'pauseDownload' || msg.type === 'resumeDownload') {
		// Suspend / resume this video's in-flight transfer (see
		// setPaused): a browser download is paused in the browser, a
		// chunk job holds its incoming bytes, a fetch loop blocks on its
		// pause gate. The transfer keeps every byte it has.
		const paused = msg.type === 'pauseDownload';
		(async () => {
			try {
				sendResponse(await setPaused(msg.videoId != null ? msg.videoId : null, paused));
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'getPauseState') {
		// The live pause state of this video's in-flight transfer (the
		// popup starts its pause/resume button in the right place).
		(async () => {
			try {
				sendResponse(await getPauseState(msg.videoId != null ? msg.videoId : null));
			} catch {
				sendResponse({ active: false, paused: false });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'listStreamVariants') {
		// The popup's quality picker: parse the manifest (HLS/DASH) into
		// the selectable variants. A failure answers ok:false with a
		// reason — the picker then keeps "Best available". The page's
		// own context reads the manifest first (its identity passes a
		// hotlink gate that 403s the worker's fetch); the worker fetch
		// is the fallback, as before.
		(async () => {
			try {
				const url = String(msg.url || '');
				if (!/^https?:/i.test(url)) {
					sendResponse({ ok: false, error: 'Only http(s) URLs are supported.' });
					return;
				}
				const tabId = msg.tabId != null ? msg.tabId : null;
				const frameId = (typeof msg.frameId === 'number') ? msg.frameId : 0;
				if (pageReachable(tabId)) {
					const r = await fetchManifestTextViaPage(tabId, frameId, url, 15000);
					if (r && r.ok && typeof r.text === 'string') {
						const manifest = parseManifestText(r.text, url);
						sendResponse({ ok: true, type: manifest.type, variants: manifest.variants });
						return;
					}
					console.warn(`[video-dl bg] listStreamVariants: page fetch failed (${(r && r.error) || '?'}) — worker fetch`);
				}
				if (!(await hasHostPermission())) {
					sendResponse({ ok: false, error: 'no-host-permission' });
					return;
				}
				const manifest = await fetchAndParseManifest(url, null);
				sendResponse({
					ok: true,
					type: manifest.type,
					variants: manifest.variants,
				});
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}

	if (msg.type === 'downloadStream') {
		// The request as the popup sent it (the segment fetch and the save
		// log the manifest, the segment count and the final name).
		console.log(`[video-dl bg] stream download requested: url="${msg.url}" variant=${JSON.stringify(msg.variant)} filename="${msg.filename}" audioOnly=${!!msg.audioOnly} alsoAudio=${!!msg.alsoAudio}`);
		// A manifest video (.m3u8 / .mpd): the worker fetches the chosen
		// variant's segments (or the highest bandwidth for 'auto') and
		// saves them through the normal blob funnel — folder, conflict,
		// save-as, audio, notifications, history all apply. Cancellation
		// goes through the same bgFetchByVideo flag as background fetches.
		const videoId = msg.videoId != null ? msg.videoId : null;
		const frameId = (typeof msg.frameId === 'number') ? msg.frameId : senderFrameId(sender);
		const audioOnly = !!msg.audioOnly;
		const alsoAudio = !!msg.alsoAudio;
		const ctx = {
			videoId,
			frameId,
			tabId: msg.tabId != null ? msg.tabId : null,
			kind: audioOnly ? 'audio' : 'video',
		};
		const report = makeProgressReporter(frameId, videoId);
		const cancelFlag = makeCancelFlag(); // cancel AND pause (see the flag)
		(async () => {
			beginTransfer();
			if (videoId != null) bgFetchByVideo.set(videoId, cancelFlag);
			const filename = String(msg.filename || 'video');
			try {
				const manifestUrl = String(msg.manifestUrl || '');
				// PAGE-CONTEXT PATH FIRST (see the section above): the
				// page's own requests carry its identity, so a hotlink
				// gate (HTTP 403 to the extension's requests) still
				// serves them. Any failure that is not a user cancel
				// falls through to the worker fetch below — strictly
				// more capable than the worker path alone.
				const tabId = msg.tabId != null ? msg.tabId : null;
				if (pageReachable(tabId)) {
					try {
						const plan = await downloadStreamViaPage(tabId, frameId, msg, cancelFlag);
						const result = await shipSegmentsViaPage(tabId, frameId, plan);
						if (result && result.ok) {
							pushDownloadState(frameId, videoId, { state: 'done', filename: plan.filename });
							sendResponse({
								ok: true,
								filename: plan.filename,
								audioError: (result && result.audioError) || undefined,
							});
							return;
						}
						// A cancel is FINAL (the job's cancel result rides
						// back as the error) — no fallback for a stop the
						// user asked for.
						if (result && isCancelMessage((result && result.error) || '')) {
							throw new Error(result.error);
						}
						console.warn(`[video-dl bg] page-context stream failed (${(result && result.error) || 'unknown'}) — falling back to the worker fetch`);
					} catch (e) {
						if (cancelFlag && cancelFlag.cancelled) throw e;
						console.warn(`[video-dl bg] page-context stream unavailable (${errMsg(e)}) — falling back to the worker fetch`);
					}
				}
				if (!(await ensureHostPermission())) {
					const noPerm = T('errNoPermission', 'No permission to fetch the video from the extension.');
					notifyDownload(filename, false, noPerm, videoId);
					sendResponse({ ok: false, error: noPerm });
					return;
				}
				// Everything up to and including the segment fetch is
				// TRANSIENT-retried once (a manifest/segment request that
				// hiccups is worth one retry). The SAVE is NOT retried:
				// by then the bytes are in hand and a save failure is
				// final.
				const fetchStream = async () => {
					const manifest = await fetchAndParseManifest(manifestUrl, cancelFlag);
					const variant = pickVariant(manifest, String(msg.variant || 'auto'));
					if (!variant) {
						throw new Error(T('errNoVariants', 'The manifest offers no downloadable video variants.'));
					}
					const plan = await resolveVariantPlan(manifest, variant, (u) => fetchManifestText(u, cancelFlag));
					const segments = plan.segments || [];
					if (!segments.length) {
						throw new Error(T('errNoSegments', 'The stream playlist has no segments.'));
					}
					const total = segments.every((s) => s.size > 0)
						? segments.reduce((n, s) => n + s.size, 0)
						: 0;
					console.log(`[video-dl bg] stream download: "${manifestUrl}" -> ${segments.length} segment(s) -> "${filename}"`);
					const out = await downloadSegmentList(segments, total, report, cancelFlag);
					// The first segment's url rides out for the TS-name
					// rule below (a .ts url or video/mp2t mime saves .ts).
					return { ...out, firstSeg: String((segments[0] && segments[0].url) || '') };
				};
				const { blob, mime, firstSeg } = await withTransientRetry(fetchStream, 'the stream download');
				// TS segments (HLS) save as a .ts file regardless of the
				// row's extension (the popup keeps its naming for the rest).
				let fname = filename;
				if (mime === 'video/mp2t' || /\.ts(\?|#|$)/i.test(firstSeg)) {
					if (!/\.ts$/i.test(fname)) fname = ensureTsName(fname);
				}
				const tags = { title: msg.title || null, artist: msg.host || null };
				const result = await saveMediaBlob(blob, fname, audioOnly, videoId, tags, alsoAudio, ctx);
				// Settle the popup's row even if it was closed in the
				// meantime (a reopened popup reads the pushed state).
				pushDownloadState(frameId, videoId,
					result && result.ok
						? { state: 'done', filename: fname }
						: { state: 'error', error: (result && result.error) || T('popDownloadFailed', 'Download failed') });
				sendResponse(result);
			} catch (e) {
				// A stream failure is FINAL (the manifest path has no
				// fallbacks) — notify so a closed popup does not hide it.
				// UNLESS the popup asked for the capture fallback
				// (expectFallback): then this failure is intermediate and
				// the follow-up settles the notice (its success notice, or
				// the content script's backstop if that fails too).
				// (A cancel stays quiet either way — notifyDownload
				// filters those.)
				if (!msg.expectFallback) {
					notifyDownload(filename, false, errMsg(e), videoId);
				}
				pushDownloadState(frameId, videoId, { state: 'error', error: errMsg(e) });
				sendResponse({ ok: false, error: errMsg(e) });
			} finally {
				if (videoId != null) bgFetchByVideo.delete(videoId);
				endTransfer();
			}
		})();
		return true; // async response
	}

	if (msg.type === 'downloadStart') {
		// The job's full parameters as the content script sent them (it
		// logs the same set on the send side); the filename here is the
		// one the finished capture saves as.
		console.log(`[video-dl bg] download job ${msg.jobId}: total=${msg.total} byte(s), mime="${msg.mime || 'application/octet-stream'}", filename="${msg.filename || 'video'}", videoId=${msg.videoId != null ? msg.videoId : 'null'}, audioOnly=${!!msg.audioOnly}, alsoAudio=${!!msg.alsoAudio}, title=${JSON.stringify(msg.title || null)}, host=${JSON.stringify(msg.host || null)}, frameId=${senderFrameId(sender)}`);
		jobs.set(msg.jobId, {
			parts: [],
			// Paused (user hit the popup's pause button): incoming chunks
			// wait in `hold` instead of `parts`, so the transfer SUSPENDS
			// without losing bytes. The background is the authority — the
			// content script ships chunks in a tight loop and cannot
			// backpressure, so the hold must live here.
			paused: false,
			hold: [],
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
			// History attribution (the finished capture records it).
			ctx: {
				videoId: msg.videoId || null,
				frameId: senderFrameId(sender),
				tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
				kind: msg.audioOnly ? 'audio' : 'video',
			},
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
		// The request as the content script sent it (backgroundFetchDownload
		// logs the fetch start; saveBlob the name that lands on disk).
		console.log(`[video-dl bg] background fetch requested: url="${msg.url}" filename="${msg.filename}" audioOnly=${!!msg.audioOnly} alsoAudio=${!!msg.alsoAudio} videoId=${msg.videoId != null ? msg.videoId : 'null'}`);
		// Name-guaranteed fetch: the worker fetches the URL in the extension
		// context (bypasses CORS, keeps the profile's cookies) and saves it
		// through an object URL, so our filename always wins and
		// Content-Disposition cannot override it.
		const videoId = msg.videoId || null;
		const frameId = senderFrameId(sender);
		const audioOnly = !!msg.audioOnly;
		const alsoAudio = !!msg.alsoAudio;
		// History attribution (the save records it): the sender's tab and
		// frame, and the row's kind (an audio-only save records 'audio').
		const ctx = {
			videoId,
			frameId,
			tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
			kind: audioOnly ? 'audio' : 'video',
		};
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
		// aborts the fetch (stops a pending read immediately); a pause
		// request blocks the read loop (makeCancelFlag).
		const cancelFlag = makeCancelFlag();
		(async () => {
			beginTransfer();
			if (videoId != null) bgFetchByVideo.set(videoId, cancelFlag);
			const filename = String(msg.filename || 'video');
			try {
				if (!(await ensureHostPermission())) {
					const noPerm = T('errNoPermission', 'No permission to fetch the video from the extension.');
					notifyDownload(filename, false, noPerm, videoId);
					sendResponse({ ok: false, error: noPerm });
					return;
				}
				// ID3 tags for an audio-only MP3 save: the content script
				// knows the video's title and the page's host.
				const tags = { title: msg.title || null, artist: msg.host || null };
				sendResponse(await backgroundFetchDownload(
					String(msg.url || ''), filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx));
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
		// URL needs the host permission (granted at install): if it is
		// ever missing, the popup holds the user gesture, asks on
		// 'no-host-permission', and retries.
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
					if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
					blob = await res.blob();
				} else if (typeof msg.url === 'string' && /^https?:/i.test(msg.url)) {
					// A remote poster / file: extension-context fetch (the
					// profile's cookies, no CORS wall) under the host permission.
					if (!(await hasHostPermission())) {
						sendResponse({ ok: false, error: 'no-host-permission' });
						return;
					}
					const res = await fetch(msg.url, { credentials: 'include', cache: 'no-store' });
					if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
					blob = await res.blob();
				}
				if (!blob) {
					sendResponse({ ok: false, error: 'Nothing to save (no text, dataUrl, or url).' });
					return;
				}
				// No videoId: these saves are not part of a tracked download —
				// the history records them as 'file' (thumbnail / subtitles).
				sendResponse(await saveBlob(blob, filename, null, { kind: 'file' }));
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

/** Move the chunks that arrived while the job was PAUSED (held in
    `job.hold`, not counted in `received`) into `job.parts` — called on
    resume and before the job finishes. Order is preserved: hold chunks
    are always appended after the parts that were accepted before them. */
function drainHold(job) {
	if (!job || !job.hold || !job.hold.length) return;
	for (const b of job.hold) {
		job.parts.push(b);
		job.received += b.byteLength;
	}
	job.hold.length = 0;
}

chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== 'videoStream') {
		try { port.disconnect(); } catch { }
		return;
	}
	// The job id travels as the port's FIRST message (connectInfo only
	// accepts `name` / `includeTlsChannelId` — extra properties are
	// rejected, and properties set on the port object stay local to the
	// sender's realm). `hello` always precedes the first chunk.
	let job = null;
	let jobId = null;

	const adopt = () => {
		job = jobs.get(jobId) || null;
		if (!job) {
			console.warn(`[video-dl bg] stream port for unknown job ${jobId} — dropping`);
			try { port.disconnect(); } catch { }
			return;
		}
		portsByJob.set(jobId, port);
		// The port is in: cancel the never-connected cleanup timer.
		const connectTimer = jobConnectTimers.get(jobId);
		if (connectTimer) {
			clearTimeout(connectTimer);
			jobConnectTimers.delete(jobId);
		}
		console.log(`[video-dl bg] stream port connected for job ${jobId} (${job.received} bytes received so far)`);
	};

	const dropJob = () => {
		portsByJob.delete(jobId);
		const pendingConnect = jobConnectTimers.get(jobId);
		if (pendingConnect) {
			clearTimeout(pendingConnect);
			jobConnectTimers.delete(jobId);
		}
		const j = jobs.get(jobId);
		if (j && j.videoId != null) jobByVideo.delete(j.videoId);
		if (jobs.delete(jobId)) {
			endTransfer();
			console.log(`[video-dl bg] job ${jobId} dropped (${job.received} bytes received)`);
		}
	};

	port.onMessage.addListener((msg) => {
		if (!msg) return;
		if (msg.type === 'hello') {
			jobId = msg.jobId;
			adopt();
			return;
		}
		if (!job) return; // `hello` always precedes the first chunk
		if (msg.type === 'chunk') {
			// Some browsers mangle typed arrays in postMessage (they arrive
			// as plain objects); the sender ships a base64 copy for that.
			const bytes = isBytes(msg.data)
				? msg.data
				: (typeof msg.dataB64 === 'string' ? base64ToBytes(msg.dataB64) : null);
			if (bytes && bytes.byteLength) {
				if (job.paused) {
					// Paused: hold the bytes (the transfer is suspended,
					// not lost) until resume — see drainHold.
					job.hold.push(bytes);
				} else {
					job.parts.push(bytes);
					job.received += bytes.byteLength;
					pushJobProgress(job);
				}
			} else {
				console.warn('[video-dl bg] dropped a chunk with no usable bytes (payload mangled by the browser?)');
			}
		} else if (msg.type === 'done') {
			// Chunks that arrived while paused are part of the file too —
			// fold them in before the save.
			drainHold(job);
			// Final progress push so the popup's bar reaches the final
			// value (mid-stream pushes are throttled and may lag).
			pushProgress(job.frameId, job.videoId, job.received, job.total);
			finishJob(job).then(
				(result) => {
					// The content script settles on `type: 'result'` — the
					// save's own payload ({ ok, audioError? } or
					// { ok: false, error }) rides inside it.
					try { port.postMessage({ type: 'result', ...(result || { ok: true }) }); } catch { }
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
	// (Before `hello` there is no job to free — the connect timer owns
	// that cleanup.)
	port.onDisconnect.addListener(() => { if (job) dropJob(); });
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
	if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
	if (!res.body) throw new Error(T('errEmptyBody', 'The video returned an empty body.'));

	const head = await readBodyPrefix(res.body, cap);
	if (!head.byteLength) throw new Error(T('errEmptyBody', 'The video returned an empty body.'));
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
    the video AND a separate audio file are saved (see saveMediaBlob).
    A TRANSIENT failure (the fetch itself, or a read that drops) is
    retried exactly once — the content script does NOT wrap this call,
    so this is the strategy's one retry. */
async function backgroundFetchDownload(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx) {
	const once = () => backgroundFetchOnce(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx);
	return withTransientRetry(once, 'the background fetch');
}

async function backgroundFetchOnce(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx) {
	console.log(`[video-dl bg] background fetch started: "${url}" -> "${filename}"${audioOnly ? ' (audio only)' : ''}${alsoAudio ? ' (video + audio)' : ''}`);
	const canceled = () => new Error(T('errCanceled', 'Download was canceled.'));
	const signal = (cancelFlag && cancelFlag.signal) || undefined;
	let res;
	try {
		try {
			res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
		} catch (e) {
			// An abort is a user cancel, not a network failure (and must
			// not be "retried" by the fallback fetch below).
			if (cancelFlag && cancelFlag.cancelled) throw canceled();
			res = await fetch(url, { cache: 'no-store', signal });
		}
	} catch (e) {
		if (cancelFlag && cancelFlag.cancelled) throw canceled();
		throw e;
	}
	if (cancelFlag && cancelFlag.cancelled) throw canceled();
	if (!res.ok) throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));

	const canStream = !!(res.body && typeof res.body.getReader === 'function');
	if (!canStream) {
		const blob = await res.blob();
		if (cancelFlag && cancelFlag.cancelled) throw canceled();
		if (!blob.size) throw new Error(T('errEmptyBody', 'The video returned an empty body.'));
		return saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio, ctx);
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
			throw canceled();
		}
		// Paused: hold here (the pending read stays open and buffers)
		// until resume — cancel releases the wait as a cancel.
		if (cancelFlag && typeof cancelFlag.waitIfPaused === 'function') {
			await cancelFlag.waitIfPaused();
		}
		let step;
		try {
			step = await reader.read();
		} catch (e) {
			// An abort (cancel) rejects a pending read; surface it as a
			// cancel, not a network error.
			if (cancelFlag && cancelFlag.cancelled) throw canceled();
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
	if (!blob.size) throw new Error(T('errEmptyBody', 'The video returned an empty body.'));
	return saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio, ctx);
}

/* ---------------- offscreen document ----------------
   A Chrome MV3 service worker has NO URL.createObjectURL and NO Web
   Audio API — both are document-scoped in Chromium (the worker throws
   on both; a page has both). The offscreen document (offscreen/) does
   the two things the worker cannot: create object URLs for blob saves,
   and decode audio tracks. Everything else (fetch, encode, save,
   history) stays in the worker. When the offscreen API is absent
   (non-Chrome test sandboxes) every call falls back to the worker's
   own capabilities, so the code keeps running there. */

let offscreenReadyPromise = null;

function offscreenSupported() {
	return typeof chrome !== 'undefined'
		&& !!(chrome.offscreen && typeof chrome.offscreen.createDocument === 'function')
		&& typeof chrome.runtime !== 'undefined'
		&& typeof chrome.runtime.sendMessage === 'function';
}

/** Make sure the offscreen document is open (idempotent — it survives
    worker restarts, and creating a second one throws, which we treat
    as "already open"). Resolves true when available, null otherwise. */
function ensureOffscreen() {
	if (!offscreenSupported()) return Promise.resolve(null);
	if (!offscreenReadyPromise) {
		offscreenReadyPromise = (async () => {
			try {
				await chrome.offscreen.createDocument({
					url: 'offscreen/offscreen.html',
					reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.AUDIO_PLAYBACK],
					justification: 'Create blob URLs for downloads and decode audio tracks',
				});
			} catch (e) {
				// "Only a single offscreen document can be created" — the
				// worker restarted and the document is still open. Fine.
			}
			return true;
		})();
		offscreenReadyPromise.catch(() => { offscreenReadyPromise = null; });
	}
	return offscreenReadyPromise.then(() => true).catch(() => null);
}

/** Send a message to the offscreen document and wait for its response.
    Returns the response, or null when the document is unavailable (the
    caller falls back to the worker's own APIs). The document's listener
    may still be registering when createDocument resolves, so the ping
    retries briefly before the real message goes. Real message failures
    (timeout, clone error) are reported to the console and also yield
    null — the caller decides whether a fallback makes sense. */
async function offscreenMessage(msg, timeoutMs) {
	if (!(await ensureOffscreen())) return null;

	const send = (m, ms) => new Promise((resolve, reject) => {
		const to = setTimeout(() => reject(new Error('The offscreen helper timed out.')), ms);
		try {
			chrome.runtime.sendMessage(m, (r) => {
				clearTimeout(to);
				const err = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
				if (err) reject(new Error(err.message));
				else resolve(r);
			});
		} catch (e) {
			clearTimeout(to);
			reject(e);
		}
	});

	// Wait for the receiving end to be up (listener registration).
	let up = false;
	const deadline = Date.now() + 8000;
	while (!up && Date.now() < deadline) {
		try {
			await send({ type: 'offscreenPing' }, 2000);
			up = true;
		} catch {
			await new Promise((r) => setTimeout(r, 250));
		}
	}
	if (!up) return null;

	try {
		return await send(msg, timeoutMs || 30000);
	} catch (e) {
		console.warn('[video-dl bg] offscreen message failed:', (e && e.message) || e);
		return null;
	}
}

/** Ship a blob's bytes to the offscreen document and assemble the Blob
    there. BINARY TYPES DO NOT SURVIVE extension messaging (a Blob and an
    ArrayBuffer both arrive as plain objects — verified), so the bytes go
    as base64 chunks; a base64 string always makes the trip. 1 MiB per
    chunk (~1.33 MiB base64) stays far under the 64 MiB runtime-message
    cap. Returns the blob id; on any failure the partial assembly is
    aborted and the error is rethrown. */
const OFFSCREEN_CHUNK_BYTES = 1024 * 1024;
async function shipBlobToOffscreen(blob) {
	const begin = await offscreenMessage(
		{ type: 'osBeginBlob', mime: blob.type || '', size: blob.size }, 10000);
	if (!begin || !begin.ok || !begin.blobId) {
		throw new Error('The offscreen helper is not available.');
	}
	const blobId = begin.blobId;
	try {
		for (let off = 0; off < blob.size; off += OFFSCREEN_CHUNK_BYTES) {
			const part = new Uint8Array(
				await blob.slice(off, off + OFFSCREEN_CHUNK_BYTES).arrayBuffer());
			const r = await offscreenMessage(
				{ type: 'osBlobChunk', blobId, b64: bytesToBase64(part) }, 30000);
			if (!r || !r.ok) {
				throw new Error((r && r.error) || 'The blob transfer to the offscreen helper failed.');
			}
		}
		const fin = await offscreenMessage({ type: 'osFinishBlob', blobId }, 60000);
		if (!fin || !fin.ok) {
			throw new Error((fin && fin.error) || 'The offscreen helper could not assemble the blob.');
		}
		return blobId;
	} catch (e) {
		offscreenMessage({ type: 'osAbort', blobId }, 5000).catch(() => { });
		throw e;
	}
}

/** Save a blob through chrome.downloads under the given filename and wait
    for the (local) download to finish. The configured subfolder (settings
    page) is prefixed here — chrome.downloads filenames are relative to
    the browser's download directory. Conflict handling and the "save as"
    dialog come from the settings page too. With `videoId`, the in-flight
    download is tracked so a cancel request can stop it. `ctx` (optional)
    is the history attribution ({ videoId, frameId, tabId, kind }); the
    save is recorded in the download history once it has an id. */
async function saveBlob(blob, filename, videoId, ctx) {
	const c = ctx || {};
	// Object URLs are document-scoped: a real MV3 worker does not have
	// URL.createObjectURL. The bytes are shipped to the offscreen
	// document (base64 chunks — binary types do not survive extension
	// messaging) and the object URL is created there. The worker-own
	// call is the fallback for non-Chrome environments that have it.
	let objectUrl = null;
	let offscreenBlobId = null;
	if (offscreenSupported()) {
		try {
			offscreenBlobId = await shipBlobToOffscreen(blob);
			const r = await offscreenMessage({ type: 'osObjectUrl', blobId: offscreenBlobId }, 30000);
			if (r && r.ok && r.url) objectUrl = r.url;
			else throw new Error((r && r.error) || 'The offscreen helper could not create the object URL.');
		} catch (e) {
			console.warn('[video-dl bg] offscreen object URL failed:', (e && e.message) || e);
			if (offscreenBlobId != null) {
				// Drop the assembled blob (no URL was created).
				offscreenMessage({ type: 'osRevoke', blobId: offscreenBlobId }, 5000).catch(() => { });
			}
			objectUrl = null;
			offscreenBlobId = null;
		}
	}
	if (!objectUrl && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
		objectUrl = URL.createObjectURL(blob);
	}
	if (!objectUrl) {
		throw new Error('Object URLs are not available in this browser (blob saves need the offscreen helper).');
	}
	console.log(`[video-dl bg] saving blob as "${filename}" (${blob.size} bytes, objectUrl ${offscreenBlobId != null ? 'via offscreen document' : 'in worker'})`);
	try {
		const s = await getSettings();
		const fname = await withDownloadFolder(String(filename || ''));
		// Pin the name like the direct path does — the object URL has no
		// server name to fight, but the pin keeps this path identical to
		// the direct one on every browser.
		pinFilename(objectUrl, fname, s.conflictAction || 'uniquify');
		const id = await chrome.downloads.download({
			url: objectUrl,
			filename: fname,
			conflictAction: s.conflictAction || 'uniquify',
			saveAs: !!s.saveAs,
		});
		// Track it so a cancel request can stop the in-flight save.
		if (videoId != null) browserDlByVideo.set(videoId, id);
		// History line the moment the save has an id (its state is merged
		// from chrome.downloads at read time). Fire-and-forget: a history
		// write must never break the save.
		recordHistory({
			id,
			url: null,
			filename: String(filename || 'file'),
			videoId: videoId != null ? videoId : (c.videoId != null ? c.videoId : null),
			tabId: c.tabId != null ? c.tabId : null,
			frameId: c.frameId != null ? c.frameId : 0,
			kind: c.kind || 'video',
		}).catch(() => { });
		const state = await waitDownloadState(id);
		console.log(`[video-dl bg] save of "${filename}" settled: state=${state}`);
		if (state === 'interrupted') {
			const item = (await chrome.downloads.search({ id }).catch(() => [])).find((d) => d.id === id);
			throw new Error((item && item.error) || 'The download was interrupted (the server may have blocked it)');
		}
		if (state === 'canceled') throw new Error(T('errCanceled', 'Download was canceled.'));
		// The downloads id rides the notice (its action buttons).
		notifyDownload(filename, true, null, videoId, id);
		// Completion sound: independent of the notification gate, and
		// skipped for plain file saves (thumbnails / subtitles are not
		// downloads the user waits for). Debounced per video, so an
		// "also audio" double save dings once.
		if ((c.kind || 'video') !== 'file') {
			const vid = videoId != null ? videoId : (c.videoId != null ? c.videoId : null);
			playCompletionSound(vid).catch(() => { });
		}
		return { ok: true, state };
	} catch (e) {
		// A failed save is FINAL (the bytes were already in hand) — the
		// content script's backstop dedups against this notice.
		notifyDownload(filename, false, errMsg(e), videoId);
		return { ok: false, error: errMsg(e) };
	} finally {
		if (videoId != null) browserDlByVideo.delete(videoId);
		if (offscreenBlobId != null) {
			// Revoke where it was created (fire-and-forget).
			offscreenMessage({ type: 'osRevoke', blobId: offscreenBlobId }, 5000)
				.catch(() => { });
		} else if (objectUrl) {
			try { URL.revokeObjectURL(objectUrl); } catch { }
		}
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

/** Pull the decoded channels back from the offscreen document (base64
    parts — binary types do not cross the messaging boundary, and a long
    track's float32 data does not fit in one 64 MiB message), and
    duck-type them as the AudioBuffer the encoders consume
    (numberOfChannels / sampleRate / length / getChannelData) — no Web
    Audio object is needed in the worker. */
async function decodedAudioFrom(blobId, meta) {
	const channels = [];
	const partCount = Math.max(1, Number(meta.partCount) || 1);
	for (let c = 0; c < meta.channels; c++) {
		const parts = [];
		let total = 0;
		for (let p = 0; p < partCount; p++) {
			const r = await offscreenMessage(
				{ type: 'osDecodePart', blobId, channel: c, part: p }, 60000);
			if (!r || !r.ok) {
				throw new Error((r && r.error) || 'The offscreen helper lost the decoded audio.');
			}
			const u8 = base64ToBytes(r.b64 || '');
			parts.push(u8);
			total += u8.length;
		}
		const merged = new Uint8Array(total);
		let o = 0;
		for (const u8 of parts) { merged.set(u8, o); o += u8.length; }
		channels.push(new Float32Array(merged.buffer, 0, meta.length));
	}
	return {
		numberOfChannels: channels.length,
		sampleRate: meta.sampleRate,
		length: meta.length,
		duration: (meta.length / meta.sampleRate) || 0,
		getChannelData: (i) => channels[i],
	};
}

/** Decode the audio track of a media blob into an AudioBuffer-shaped
    object. Web Audio is document-scoped in Chromium — a real MV3
    service worker has NO AudioContext at all — so the offscreen
    document does the decodeAudioData and hands back the decoded
    channels. When the offscreen API is absent (non-Chrome test
    sandboxes) the worker's own context is the fallback, if it has one. */
async function decodeAudioTrack(blob) {
	// 1) Offscreen document (the real-browser path): ship the bytes
	//    (base64 chunks) and let the document do the decodeAudioData.
	//    The document is authoritative — in real Chrome the worker has
	//    no decoder, so a failed shipment or a failed decode is the
	//    final error (no silent fall-through).
	if (offscreenSupported()) {
		const blobId = await shipBlobToOffscreen(blob);
		try {
			const meta = await offscreenMessage({ type: 'osDecode', blobId }, 180000);
			if (meta && meta.ok) {
				const audio = await decodedAudioFrom(blobId, meta);
				console.log(`[video-dl bg] audio track decoded (offscreen): ${audio.duration.toFixed(1)} s, ${audio.numberOfChannels} channel(s), ${audio.sampleRate} Hz`);
				return audio;
			}
			throw new Error('Could not extract audio from this video (no decodable audio track?): '
				+ ((meta && meta.error) || 'the offscreen audio helper is not available'));
		} finally {
			// Free the document's copy (the assembled blob and, after a
			// decode, its channels — a long video's can be gigabytes).
			offscreenMessage({ type: 'osRevoke', blobId }, 5000).catch(() => { });
		}
	}

	// 2) The worker's own context (non-Chrome environments only).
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
async function saveVideoAndAudio(blob, filename, videoId, tags, ctx) {
	const c = ctx || {};
	const videoResult = await saveBlob(blob, filename, videoId, { ...c, kind: c.kind || 'video' });
	if (!videoResult || !videoResult.ok) {
		return { ok: false, error: (videoResult && videoResult.error) || 'The video save failed.' };
	}
	try {
		const audio = await encodeAudioBlob(blob, tags);
		await saveBlob(audio, ensureAudioName(filename, await audioExtFor()), videoId, { ...c, kind: 'audio' });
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
async function saveMediaBlob(blob, filename, audioOnly, videoId, tags, alsoAudio = false, ctx) {
	const c = ctx || {};
	console.log(`[video-dl bg] saving media "${filename}" — mode: ${alsoAudio ? 'video + audio' : audioOnly ? 'audio only' : 'video'}`);
	if (alsoAudio) return saveVideoAndAudio(blob, filename, videoId, tags, c);
	if (!audioOnly) return saveBlob(blob, filename, videoId, c);
	const audio = await encodeAudioBlob(blob, tags);
	return saveBlob(audio, ensureAudioName(filename, await audioExtFor()), videoId, { ...c, kind: 'audio' });
}

async function finishJob(job) {
	const blob = new Blob(job.parts, { type: job.mime });
	console.log(`[video-dl bg] stream job finished: ${job.parts.length} chunk(s), ${job.received} bytes -> saving "${job.filename}"`);
	job.parts.length = 0; // the blob owns the bytes now
	const result = await saveMediaBlob(blob, job.filename, job.audioOnly, job.videoId,
		{ title: job.title, artist: job.host }, job.alsoAudio, job.ctx);
	console.log(`[video-dl bg] stream job saved: ok=${!!(result && result.ok)}${result && result.error ? ` error=${result.error}` : ''}${result && result.audioError ? ` audioError=${result.audioError}` : ''}`);
	return result;
}

function waitDownloadState(id, timeoutMs = 5 * 60 * 1000) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (state) => {
			if (settled) return;
			settled = true;
			try { chrome.downloads.onChanged.removeListener(listener); } catch { }
			clearTimeout(timer);
			resolve(state);
		};
		const listener = (delta) => {
			if (delta.id === id && delta.state && delta.state.current) {
				const s = delta.state.current;
				if (s === 'complete' || s === 'canceled' || s === 'interrupted') finish(s);
			}
		};
		const timer = setTimeout(() => finish('timeout'), timeoutMs);
		// Register the listener FIRST, then check the live state: a
		// download that settles before the listener is up (a fast 403 /
		// 404, or an instant blob save) would otherwise never be seen and
		// this would hang until the timeout. The post-registration check
		// closes that window; from now on the listener catches every
		// transition. The re-check is belt-and-braces for a state commit
		// that lands between the listener and the search.
		chrome.downloads.onChanged.addListener(listener);
		const TERMINAL = ['complete', 'canceled', 'interrupted'];
		const check = () => {
			try {
				chrome.downloads.search({ id }).then((list) => {
					const item = (list || []).find((d) => d.id === id);
					if (item && TERMINAL.indexOf(item.state) !== -1) finish(item.state);
				}).catch(() => { });
			} catch { /* search unavailable: the listener or timeout settles it */ }
		};
		check();
		setTimeout(check, 150);
	});
}
