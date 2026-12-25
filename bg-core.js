/* Service worker part 1 of 3 — state, settings, registry, UI plumbing.

   importScripts'd FIRST by background.js (after vendor/lame.min.js, shared/i18n.js,
   shared/fmp4.js). Job maps + the in-flight session registry, transient-retry helpers,
   settings read/write, keep-alive alarm, site blocklist, popup-vs-side-panel mode,
   the right-click context menu — and the worker's immediate boot calls (refreshBlockedHosts,
   applyUiMode, reconcileInflightJobs, createContextMenu), whose definitions all live here.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

const I18N = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlI18n || null;

/* The shared pure modules background.js importScripts BEFORE this file: the
   filename rules, the base64 pair and the progress throttle gate. Aliases keep
   the call sites short — they are hard dependencies here, exactly like T is on
   I18N (a realm without them is not a realm this extension runs in). */
const NAMING = globalThis.PageVideoDlNaming;
const BINARY = globalThis.PageVideoDlBinary;
const PROGRESS = globalThis.PageVideoDlProgress;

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

/* PROTOCOL CODE — deliberately NOT translated: isCancelMessage (bg-downloads.js)
   detects a user cancel by matching /cancel/i against the error text, and that
   string crosses realms as plain text (a content-script answer arrives here as a
   string). A translated "canceled" message would silently break cancel detection
   in every locale whose word for it does not contain "cancel" (fr, uk). Same
   category as 'no-mark' / 'no-host-permission': machine-consumed strings stay
   English; the UI layer translates what it shows. */
const ERR_CANCELED = 'Download was canceled.';

/* Cloudflare's INTERACTIVE browser check answered the download request (the
   "Just a moment..." page, cf-mitigated: challenge). Same category as
   ERR_CANCELED / 'no-host-permission': a machine-consumed code that stays
   English as it crosses realms — the UI layer (the popup row and the failure
   notification) is what translates it into the plain-language explanation.
   It is distinct from a plain 403: an interactive challenge is satisfied only
   by executing its JavaScript, so no Referer/Origin/cookie injection can pass
   it and the download is not salvageable by any strategy — the user must be
   told so plainly instead of seeing a bare "HTTP 403". */
const ERR_CLOUDFLARE_CHALLENGE = 'ERR_CLOUDFLARE_CHALLENGE';

/* Bunny Shield's (and other anti-bot shields') INTERACTIVE browser check
   answered the download request — the "Establishing a secure connection ..."
   interstitial (/.bunny-shield/assets/shield-challenge.js). Same category
   as ERR_CLOUDFLARE_CHALLENGE: a machine-consumed code that stays English
   as it crosses realms; the UI layer translates it. It is distinct from a
   plain 403: the shield is satisfied only by executing its challenge
   JavaScript in a browser, so no Referer/Origin/cookie injection can pass
   it — the field case (pimpbunny.com) still 403'd after the DNR retry
   injected the page's Referer AND its bunny_shield_id cookie. */
const ERR_SHIELD_CHALLENGE = 'ERR_SHIELD_CHALLENGE';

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
/** jobId -> timer that drops a job whose chunks STOPPED arriving on an
    open port (a frozen page keeps the port but ships nothing). Re-armed on
    every accepted chunk, so a paused job — bytes held in `hold`, still
    shipping — is never mistaken for a dead one. Without it a stalled
    transfer pins activeTransfers (and the keep-alive alarm) forever. */
const jobStallTimers = new Map();
/** Silence grace period for an OPEN chunk job: no accepted chunk for this
    long means the transfer is dead (a frozen tab, a hung page). 3 minutes
    of total silence is under 6 KB/s sustained — effectively dead anyway.
    Overridable from tests via a sandbox global. */
const JOB_STALL_TIMEOUT_MS = (typeof __JOB_STALL_TIMEOUT_MS === 'number' && __JOB_STALL_TIMEOUT_MS > 0)
	? __JOB_STALL_TIMEOUT_MS
	: 3 * 60 * 1000;
/** videoId -> chrome.downloads id of an in-flight browser save (for cancel) */
const browserDlByVideo = new Map();
/** videoId -> { cancelled } flag for an in-flight background fetch */
const bgFetchByVideo = new Map();
/** tabId -> Map(frameId -> videoCount) */
const frameCounts = new Map();

/* ---------------- short-lived admission tokens (token families) ----------------
   Some video sites embed a short-lived admission token (a JWT) in the stream
   URL — often in the PATH (/v1/g/current.<token>/play/master.m3u8). When the
   token expires (these are often minutes, not hours), every derived segment
   fetch returns HTTP 403, and a download that outlives the token dies
   mid-stream.

   The MAIN-world network hook (content/mse-hook.js) watches the page's own
   fetch/XHR traffic and reports every ADMISSION-TOKEN CHANGE (the page's
   player re-admitting with a fresh token) as a `tokenRefresh` message. The
   background keys those by a "token family" — the URL's origin + path with
   the token blanked out — so two admissions of the same shape (differing
   only in the token) share a key.

   The registry below remembers, per family, the most recent stream download
   the background was asked for (its manifest URL, filename, variant, audio
   flags, tab/frame). When a fresh token arrives for a family whose download
   FAILED recently, the background can resume it with the fresh token — the
   one mechanism that turns a token-expiry truncation into a complete
   download. It is best-effort and bounded (a retry budget per family): a
   site whose player never re-admits simply never triggers a resume, and the
   partial-save path is what the user gets there. */
const JWT = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlJwt || null;
/** family key -> { manifestUrl, filename, variant, audioOnly, alsoAudio, tabId, frameId, videoId, lastFailedAt, resumeAttempts, completed, cancelled, pageContext, paused, walking, pendingRefresh, saveClaimed, completion }
    - pageContext: the download runs through the CONTENT SCRIPT's OPFS accumulation
      (the tokenized page-context path). A token refresh then resumes it by telling
      the content script to CONTINUE from its recorded segment count — forward
      progress across token lifetimes, so the download lands as ONE file.
    - paused: the content-script accumulation stopped on a token expiry, awaiting
      a refresh.
    - walking: the downloadStream handler's page-context attempt is STILL in
      flight (plan walk / segment shipping). A token refresh that arrives now is
      DEFERRED into pendingRefresh (never dispatched to the worker restart path
      — it would race the active walk) and consumed in the paused branch.
    - pendingRefresh: the freshest deferred refresh's manifest URL (a superseded
      one is dropped; newest wins).
    - saveClaimed: this family's save slot is taken — a family saves AT MOST
      ONCE, no matter how many paths reach the save funnel (the field's double
      partial save). claimTokenFamilySave/claimTokenFamilySaveRelease own it.
    - completion: { promise, resolve } the downloadStream handler awaits
      so the popup's row settles when the accumulation finally finishes. */
const tokenFamilyRegistry = new Map();
const TOKEN_FAMILY_CAP = 64;
/** Freshest observed admission token per ADMISSION IDENTITY (the stable
    claims — admission_epoch+video_id, see JWT.admissionIdentity): identity ->
    { token, exp, iat, at, url }. Why this exists next to the family registry:
    the family registry is keyed per URL SHAPE (tokenFamilyKey blanks the token
    but keeps the path), so a rendition segment observation (`.../segmentN.m4s`)
    never matches the registered manifest family (`.../master.m3u8`) — yet it
    carries the SAME fresh admission. The ledger is shape-free: every tokenRefresh
    observation (even one with no tracked download) records the freshest token
    per identity, so (a) a download whose manifest token is stale can be started
    with the freshest one, and (b) handleTokenRefresh can match an observation
    to a registered family ACROSS URL shapes and rebuild its manifest URL. */
const admissionTokenLedger = new Map();
const ADMISSION_LEDGER_CAP = 64;

/** Record an observed admission token (from a tokenRefresh relay). Keeps the
    freshest exp per identity. Best-effort: a URL with no decodable admission
    token is ignored (no identity — nothing to key on). */
function noteAdmissionToken(url) {
	if (!JWT || typeof JWT.admissionIdentity !== 'function') return null;
	const u = String(url == null ? '' : url);
	if (!u) return null;
	const found = JWT.findTokenInUrl(u);
	if (!found || typeof found.exp !== 'number') return null;
	const identity = JWT.admissionIdentity(u);
	if (!identity) return null;
	const prev = admissionTokenLedger.get(identity);
	if (prev && prev.exp >= found.exp) return prev; // a staler sighting — keep the fresh one
	const rec = { token: found.token, exp: found.exp, iat: found.iat != null ? found.iat : null, at: Date.now(), url: u };
	admissionTokenLedger.set(identity, rec);
	while (admissionTokenLedger.size > ADMISSION_LEDGER_CAP) {
		admissionTokenLedger.delete(admissionTokenLedger.keys().next().value);
	}
	return rec;
}

/** The freshest observed token for a URL's admission identity, or null. */
function latestAdmissionToken(url) {
	if (!JWT || typeof JWT.admissionIdentity !== 'function') return null;
	const identity = JWT.admissionIdentity(String(url == null ? '' : url));
	if (!identity) return null;
	return admissionTokenLedger.get(identity) || null;
}
/** How many token-refresh resumes a single family may attempt (bounded so a
   pathological re-admit loop cannot spin forever). With forward-progress resume
   each resume makes REAL progress (the accumulation continues from the recorded
   segment count), so this is a safety net, not the primary stop condition — the
   download completes on its own once every segment is received. Set generously
   so a legitimate large/slow download is never cut short (a 784 MB stream at
   ~1.5 MB/s needs ~2-3 token lifetimes; a slower connection needs more). */
const TOKEN_RESUME_MAX_ATTEMPTS = 24;

/** The family key for a URL: origin + pathname with any detected admission
    token blanked out, so admissions that differ only in the token share a key.
    The derivation itself lives in shared/jwt.js (the ONE place that knows how to
    find and read such a token) — this delegates to it so the worker and the
    content script always compute the SAME key. Falls back to the raw URL string
    when the module is unavailable. */
function tokenFamilyKey(url) {
	if (JWT && typeof JWT.tokenFamilyKey === 'function') return JWT.tokenFamilyKey(url);
	return String(url == null ? '' : url);
}

/** Attach a completion waiter to a family's registry entry: the downloadStream
    handler awaits `entry.completion.promise`, which resolves when the family's
    accumulation finishes (a resume completed it). Idempotent per entry — a later
    call replaces the waiter (the newest await wins). Returns the promise. */
function armTokenFamilyCompletion(key) {
	const entry = tokenFamilyRegistry.get(key);
	if (!entry) return Promise.resolve(null);
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	entry.completion = { promise, resolve };
	return promise;
}

/** Resolve a family's completion waiter (the accumulation finished — the
    download is done or definitively failed). Safe to call when there is no
    waiter (the downloadStream handler already settled). */
function resolveTokenFamilyCompletion(key) {
	const entry = tokenFamilyRegistry.get(key);
	if (entry && entry.completion && entry.completion.resolve) {
		const r = entry.completion.resolve;
		entry.completion = null;
		try { r(); } catch { }
	}
}

const isWebUrl = (url) => typeof url === 'string' && /^https?:/i.test(url);
const errMsg = (e) => (e && e.message) || String(e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Delete `map[key]` ONLY when it still holds `value` — the identity guard
    for every videoId-keyed tracker (jobByVideo, browserDlByVideo,
    bgFetchByVideo). A retry replaces the mapping with a newer job / download
    id / cancel flag; the OLD transfer's cleanup must never delete the NEW
    one's entry (an unconditional delete silently killed cancel/pause for
    the retried download). */
function deleteIfCurrent(map, key, value) {
	if (key == null || value == null) return;
	if (map.get(key) === value) map.delete(key);
}

/** How long to wait before the ONE automatic retry of a transient
    network failure. Overridable from tests via a sandbox global (so a
    test does not really wait two seconds). */
const RETRY_DELAY_MS = (typeof __RETRY_DELAY_MS === 'number' && __RETRY_DELAY_MS >= 0)
	? __RETRY_DELAY_MS
	: 2000;

/* ---------------- in-flight job registry (chrome.storage.session) ----------------
   MV3 can terminate the service worker at any time (~30 s after its last
   event, or on an extension reload). A terminated worker takes every
   in-flight chunk job with it — the bytes live only in its heap. The
   content script settles its row when the port dies (shipViaPort's
   onDisconnect), but a popup that did NOT initiate the download (or one
   reopened mid-transfer) would keep showing a stale "downloading" row,
   and a browser-driven save whose worker died is never reconciled.

   The fix: every chunk job records itself in chrome.storage.session —
   keyed by jobId, stamped with this worker's boot id. Session storage
   survives worker termination but NOT a browser restart (exactly the
   window these records matter in). On startup the new worker reads the
   registry: any record whose boot id differs belongs to a DEAD worker —
   its job can never finish, so the row is settled as an error and the
   record is dropped. Records with THIS boot id are live (they belong to
   this worker instance) and are removed when the job settles. */
const WORKER_BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const INFLIGHT_KEY = 'pvInflightJobs';

/** True when chrome.storage.session is usable (guarded like every other
    storage access: a sandbox without it just skips the registry). */
function sessionAvailable() {
	try {
		return !!(typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
			&& typeof chrome.storage.session.get === 'function'
			&& typeof chrome.storage.session.set === 'function');
	} catch { return false; }
}

/** Read the in-flight registry: { jobId: record }. Never throws. */
async function readInflight() {
	if (!sessionAvailable()) return {};
	try {
		const out = await chrome.storage.session.get(INFLIGHT_KEY);
		const rec = out && out[INFLIGHT_KEY];
		return (rec && typeof rec === 'object') ? rec : {};
	} catch { return {}; }
}

/** Record that a chunk job is in flight (this worker's boot id). Best
    effort: a storage failure must never break the download. */
async function markJobInflight(jobId, info) {
	if (!sessionAvailable() || jobId == null) return;
	try {
		const rec = await readInflight();
		rec[String(jobId)] = { boot: WORKER_BOOT_ID, ...info };
		await chrome.storage.session.set({ [INFLIGHT_KEY]: rec });
	} catch { /* best effort */ }
}

/** Drop a job's registry record (the job settled — done, canceled or
    dropped). Best effort. */
async function unmarkJobInflight(jobId) {
	if (!sessionAvailable() || jobId == null) return;
	try {
		const rec = await readInflight();
		if (rec[String(jobId)] === undefined) return;
		delete rec[String(jobId)];
		await chrome.storage.session.set({ [INFLIGHT_KEY]: rec });
	} catch { /* best effort */ }
}

/** Startup reconciliation: settle the rows of jobs a PREVIOUS worker boot
    had in flight when it died. Each orphaned record gets one terminal
    state push (the popup settles the row; a popup that initiated it skips
    the duplicate — its own message response is the authority) and the
    record is dropped so it never resurfaces. Runs once per worker start,
    fire-and-forget: nothing here may throw into the boot path. */
async function reconcileInflightJobs() {
	if (!sessionAvailable()) return;
	let rec;
	try {
		rec = await readInflight();
	} catch { return; }
	const orphans = Object.entries(rec).filter(([, v]) => v && v.boot !== WORKER_BOOT_ID);
	if (!orphans.length) return;
	console.warn(`[video-dl bg] reconciling ${orphans.length} in-flight job(s) left by a previous worker boot`);
	for (const [jobId, info] of orphans) {
		delete rec[jobId];
		// Settle the row: videoId is the popup's row key. A record without
		// one (should not happen — downloadStart always carries it) has no
		// row to settle; dropping it is enough.
		if (info && info.videoId != null) {
			pushDownloadState(info.frameId, info.videoId, {
				state: 'error',
				error: T('errWorkerRestarted', 'The extension restarted while this download was in progress.'),
			});
		}
	}
	try {
		await chrome.storage.session.set({ [INFLIGHT_KEY]: rec });
	} catch { /* best effort */ }
}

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
				return Promise.reject(new Error(ERR_CANCELED));
			}
			if (!flag.paused) return Promise.resolve();
			return new Promise((resolve) => {
				(flag._pauseWaiters = flag._pauseWaiters || []).push(resolve);
			}).then(() => {
				if (flag.cancelled) throw new Error(ERR_CANCELED);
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
    outside the download directory. The composed RELATIVE path also goes
    through NAMING.fitRelativePath: a long configured folder plus a
    site-folder prefix must not push the save past Windows' MAX_PATH. */
async function withDownloadFolder(filename) {
	const { downloadFolder } = await getSettings();
	const folder = String(downloadFolder || '')
		.replace(/\\/g, '/')
		.split('/')
		.filter((p) => p && p !== '.' && p !== '..')
		.join('/');
	return NAMING.fitRelativePath(folder ? `${folder}/${String(filename)}` : String(filename));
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

/* Startup reconciliation (#1): if the previous worker boot died with chunk
   jobs in flight, their registry records (chrome.storage.session) are still
   here — settle the rows they name and drop them. Fire-and-forget: a storage
   failure must never break the boot path. */
reconcileInflightJobs().catch(() => { });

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

