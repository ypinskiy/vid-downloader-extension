/* Service worker part 2 of 3 — download machinery.

   importScripts'd SECOND by background.js. Completion notifications, the completion
   sound, tab icon/badge state, filename pinning (onDeterminingFilename), direct
   browser downloads, the download history, HLS/DASH manifest parsing + segment
   download, page-context stream fetches, page-path watchers, pause/resume.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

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
	// Cloudflare's interactive browser check: a specific gate no header/cookie
	// retry can pass — say so plainly instead of the generic "server refused".
	if (raw === ERR_CLOUDFLARE_CHALLENGE) {
		return T('errCloudflareChallenge', 'This site is protected by Cloudflare\'s browser check, which the extension can\'t complete automatically, so this video can\'t be downloaded.');
	}
	// Bunny Shield's interactive browser check: the same, for the shield's
	// interstitial (/.bunny-shield/) — no header/cookie retry can pass it.
	if (raw === ERR_SHIELD_CHALLENGE) {
		return T('errShieldChallenge', 'This site is protected by an anti-bot browser check (a challenge page that must be solved in the browser), which the extension can\'t complete automatically, so this video can\'t be downloaded.');
	}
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
/** Cap on the failure-notice map: entries older than the dedup window are
    dead weight, but a long worker life with many distinct videos must not
    grow it unbounded (the notifToDownload / recentCompletionSounds pattern). */
const FAILURE_NOTICE_CAP = 100;

/** Claim the failure-notice slot for a video. Returns false when a notice
    for the same video went out within the window (dedup: skip). */
function claimFailureNotice(videoId) {
	if (videoId == null) return true;
	const t = recentFailureNotices.get(videoId);
	if (t != null && Date.now() - t < FAILURE_NOTICE_WINDOW_MS) return false;
	recentFailureNotices.set(videoId, Date.now());
	while (recentFailureNotices.size > FAILURE_NOTICE_CAP) {
		const oldest = recentFailureNotices.keys().next().value;
		recentFailureNotices.delete(oldest);
	}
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
	sweepFilenamePins();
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

/** Sweep expired pins out of the map. Expired entries are only removed when
    their URL is re-pinned or taken — a long worker life with many distinct
    URLs would otherwise grow filenamePins unbounded. Called lazily from
    pinFilename (which already filters per-URL) once the map grows past a
    threshold, so no timer is needed and the worker can still idle out. */
const PIN_SWEEP_THRESHOLD = 200;
function sweepFilenamePins() {
	if (filenamePins.size <= PIN_SWEEP_THRESHOLD) return;
	const now = Date.now();
	for (const [url, arr] of filenamePins) {
		if (!arr || !arr.length || arr[arr.length - 1].expires <= now) {
			filenamePins.delete(url);
		}
	}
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
		let dlId = null; // the browser download id (identity-guarded cleanup below)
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
			dlId = id;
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
				if (state === 'canceled') throw new Error(ERR_CANCELED);
				if (state === 'complete') {
					await enforceName(id);
					// A "timeout" is still running: no notice yet. The
					// downloads id rides the notice (its action buttons),
					// and the completion sound is independent of it.
					notifyDownload(wanted, true, null, videoId, id);
					playCompletionSound(videoId).catch(() => { });
				} else if (state === 'timeout') {
					// The wait gave up but the browser is STILL working on
					// it (a huge file on a slow link): do not claim a
					// completion that has not happened — follow the REAL
					// settlement instead and fire the notice / sound / name
					// enforcement when the download actually finishes. A
					// late cancel stays quiet (a deliberate user stop).
					watchTerminalState(id, (final) => {
						console.log(`[video-dl bg] timed-out direct download ${id} settled later: state=${final}`);
						if (final === 'complete') {
							enforceName(id).catch(() => { });
							notifyDownload(wanted, true, null, videoId, id);
							playCompletionSound(videoId).catch(() => { });
						} else if (final === 'interrupted') {
							const item = chrome.downloads.search({ id }).then((list) => {
								const d = (list || []).find((x) => x.id === id);
								notifyDownload(wanted, false, (d && d.error) || 'The download was interrupted.', videoId);
							}).catch(() => {
								notifyDownload(wanted, false, 'The download was interrupted.', videoId);
							});
						}
					});
				}
				return { ok: true, id };
			} finally {
				if (onProgress) chrome.downloads.onProgress.removeListener(onProgress);
			}
		} finally {
			// The transfer is over (completed, failed, or canceled):
			// a later cancel request must not touch this id. Identity-
			// guarded: a retry's newer download keeps its own mapping.
			if (videoId != null) deleteIfCurrent(browserDlByVideo, videoId, dlId);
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

/** Forget ONE history record (the history view's per-row Remove). The file on
    disk is untouched — only the record goes. An in-flight download keeps
    running; its state simply stops being shown. */
async function removeHistoryEntry(historyId) {
	if (historyId == null) return;
	const list = await getHistory();
	const next = list.filter((e) => e && e.id !== historyId);
	if (next.length === list.length) return; // nothing matched — already gone
	await setHistory(next);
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
async function fetchManifestText(url, cancelFlag, gate) {
	if (cancelFlag && cancelFlag.cancelled) throw new Error(ERR_CANCELED);
	const opts = {
		credentials: 'include',
		cache: 'no-store',
		signal: (cancelFlag && cancelFlag.signal) || undefined,
	};
	let res;
	try {
		res = await fetch(url, opts);
	} catch (e) {
		if (cancelFlag && cancelFlag.cancelled) throw new Error(ERR_CANCELED);
		throw e;
	}
	// A refusal on a REFERER-gated CDN: the page's identity passes where
	// the extension's does not. Retry once with the page's Referer
	// injected — `gate` (makeRefererGate in bg-io.js) installs its
	// origin-scoped DNR session rule on the first ensure and keeps it for
	// the whole download, so the plain re-fetch below already carries the
	// Referer (and every later segment fetch is covered for free).
	if ((res.status === 401 || res.status === 403) && gate && await gate.ensure(url)) {
		console.log(`[video-dl bg] manifest fetch refused (HTTP ${res.status}) — retrying with the page's Referer via the DNR rule`);
		try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => { }); } catch { /* nothing to cancel */ }
		try {
			res = await fetch(url, opts);
		} catch (e) {
			if (cancelFlag && cancelFlag.cancelled) throw new Error(ERR_CANCELED);
			throw e;
		}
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
async function fetchAndParseManifest(url, cancelFlag, gate) {
	const text = await fetchManifestText(url, cancelFlag, gate);
	return parseManifestText(text, url);
}

/** The pipeline core BOTH stream paths share (the worker-fetch orchestration
    in bg-io.js and the page-context one below): manifest text -> parse ->
    pick the wanted variant -> resolve its segment plan. Returns
    { segments, total }. Throws errNoVariants / errNoSegments when the
    manifest cannot produce a download — identical errors on either path, so
    the two can never drift into different failure messages. `fetchText` is
    the path's own text fetcher (worker fetch with the cancel flag, or the
    page-context fetch); it receives every url the plan needs (the manifest
    itself plus any nested media playlist). */
async function buildStreamPlan({ manifestUrl, variantWanted, fetchText }) {
	const text = await fetchText(manifestUrl);
	const manifest = parseManifestText(text, manifestUrl);
	const variant = pickVariant(manifest, String(variantWanted || 'auto'));
	if (!variant) throw new Error(T('errNoVariants', 'The manifest offers no downloadable video variants.'));
	const plan = await resolveVariantPlan(manifest, variant, fetchText);
	const segments = plan.segments || [];
	if (!segments.length) throw new Error(T('errNoSegments', 'The stream playlist has no segments.'));
	let total = segments.every((s) => s.size > 0)
		? segments.reduce((n, s) => n + s.size, 0)
		: 0;
	// HLS segments carry no byte size in the manifest, so `total` is 0 and
	// the progress bar runs indeterminate forever. Estimate it from the
	// variant's declared bandwidth and the segments' total duration:
	// bytes ≈ bandwidth (bits/s) × duration (s) / 8. This is an estimate,
	// not a guarantee — but it turns a permanently-indeterminate bar into a
	// real one, which is what the user sees.
	if (!total && variant.bandwidth > 0) {
		const totalDuration = segments.reduce((n, s) => n + (Number(s.duration) || 0), 0);
		if (totalDuration > 0) {
			total = Math.round((variant.bandwidth * totalDuration) / 8);
		}
	}
	return { segments, total };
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

/** Throttled progress push for a segment download — the shared gate in
    shared/progress.js (PROGRESS.makeThrottledPush): at most one per 100 ms,
    so a burst of tiny segments cannot flood the popup; the final value always
    goes out. */
function makeProgressReporter(frameId, videoId) {
	return PROGRESS.makeThrottledPush(
		PROGRESS.DEFAULT_INTERVAL_MS,
		(received, total) => pushProgress(frameId, videoId, received, total));
}

/** Fetch every segment in order and concatenate it into one Blob.
    Returns { blob, mime } (the mime is the first segment's
    Content-Type). Cancel: checked between segments and via the fetch
    signal (a pending read is aborted at once). */
/** Per-segment resilience (the field report that drove this): ONE transient
    503 on ONE segment used to abort a whole 919-segment walk, and a segment
    403 after the plan's admission token expired mid-walk was a hard error too
    — a stream longer than one token lifetime could never finish. Now:
      - TRANSIENT failures (network throws, 408/429/5xx) retry the SAME segment
        a bounded number of times with a short backoff before giving up;
      - a 401/403 consults the optional `tokenRefresher(url)` (the caller wires
        it to the freshest admission token observed from the page): when a
        FRESHER token exists, the segment's URL (and every later one's, via the
        same refresher) is rebuilt with JWT.swapTokenInUrl and the segment is
        retried — the walk rides the page's token rotations instead of dying on
        the first one.
    Hard refusals (404/410, a 401/403 with no fresher token) and cancels still
    throw at once, and the error keeps the `Fetch failed: HTTP n` shape. */
const SEGMENT_TRANSIENT_RETRIES = 3;
const SEGMENT_TOKEN_SWAPS = 3;

async function downloadSegmentList(segments, total, report, cancelFlag, tokenRefresher, gate) {
	if (!segments || !segments.length) {
		throw new Error(T('errNoSegments', 'The stream playlist has no segments.'));
	}
	const canceled = () => new Error(ERR_CANCELED);
	const JWTm = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlJwt || null;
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
		let url = segments[i].url;
		let attempt = 0;   // transient retries spent on this segment
		let swaps = 0;     // token swaps tried on this segment
		let refered = false; // the referer-gate retry spent on this segment
		let res;
		for (;;) {
			try {
				res = await fetch(url, {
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
				if (attempt++ < SEGMENT_TRANSIENT_RETRIES) {
					console.log(`[video-dl bg] segment ${i + 1}/${segments.length}: network error (${errMsg(e)}) — transient retry ${attempt}/${SEGMENT_TRANSIENT_RETRIES}`);
					await sleep(400 * attempt);
					continue;
				}
				throw e;
			}
			if (res.ok) break;
			const status = res.status;
			// A 401/403 mid-walk is usually the plan's token EXPIRING, not a
			// refusal: ask the caller for a fresher admission token and swap it
			// in when there is one (the page's player keeps re-admitting — the
			// walk rides the rotation).
			if ((status === 401 || status === 403) && typeof tokenRefresher === 'function' && swaps < SEGMENT_TOKEN_SWAPS) {
				let fresh = null;
				try { fresh = await tokenRefresher(url); } catch { fresh = null; }
				const cur = (JWTm && typeof JWTm.findTokenInUrl === 'function') ? JWTm.findTokenInUrl(url) : null;
				if (fresh && fresh.token && JWTm && typeof JWTm.swapTokenInUrl === 'function'
						&& (!cur || typeof cur.exp !== 'number' || typeof fresh.exp !== 'number' || fresh.exp > cur.exp)) {
					const nextUrl = JWTm.swapTokenInUrl(url, fresh.token);
					if (nextUrl && nextUrl !== url) {
						swaps++;
						console.log(`[video-dl bg] segment ${i + 1}/${segments.length}: HTTP ${status} — admission token expired mid-walk, swapped in a fresher one (exp ${cur && typeof cur.exp === 'number' ? cur.exp : 'unknown'} -> ${fresh.exp}), retrying`);
						url = nextUrl;
						continue;
					}
				}
			}
			// A refusal on a REFERER-gated CDN (no admission token in
			// play): retry with the page's Referer injected via the
			// gate's origin-scoped DNR rule (installed once for the whole
			// walk — makeRefererGate in bg-io.js). Once per segment: a
			// second refusal is final (the gate wants more than a
			// Referer — e.g. a custom auth header).
			if ((status === 401 || status === 403) && gate && !refered && await gate.ensure(url)) {
				refered = true;
				console.log(`[video-dl bg] segment ${i + 1}/${segments.length}: HTTP ${status} — referer-gated, retrying with the page's Referer`);
				try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => { }); } catch { /* nothing to cancel */ }
				const segOpts = {
					credentials: 'include',
					cache: 'no-store',
					signal: (cancelFlag && cancelFlag.signal) || undefined,
					// A #EXT-X-MAP with BYTERANGE is a slice of a shared
					// init file: the retry fetches only that slice too.
					headers: segments[i].initRange
						? { Range: `bytes=${segments[i].initRange.start}-${segments[i].initRange.end}` }
						: undefined,
				};
				try {
					res = await fetch(url, segOpts);
				} catch (e) {
					if (cancelFlag && cancelFlag.cancelled) throw canceled();
					if (attempt++ < SEGMENT_TRANSIENT_RETRIES) {
						console.log(`[video-dl bg] segment ${i + 1}/${segments.length}: referer-retry network error (${errMsg(e)}) — transient retry ${attempt}/${SEGMENT_TRANSIENT_RETRIES}`);
						await sleep(400 * attempt);
						continue;
					}
					throw e;
				}
				if (res.ok) break;
			}
			const transient = status === 408 || status === 429 || status >= 500;
			if (transient && attempt++ < SEGMENT_TRANSIENT_RETRIES) {
				console.log(`[video-dl bg] segment ${i + 1}/${segments.length}: HTTP ${status} — transient, retry ${attempt}/${SEGMENT_TRANSIENT_RETRIES}`);
				await sleep(400 * attempt);
				continue;
			}
			throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${status}`, status));
		}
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
	const blob = new Blob(parts, { type: mime });
	parts.length = 0; // the blob owns the bytes now — free the part references
	return { blob, mime };
}

/* The .ts extension swap (a TS-segment stream saves as a .ts file) is
   NAMING.swapExtension in shared/naming.js — the one implementation, loaded
   by every realm that names a file. */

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

/* ---------------- page-path stream watchers ----------------
   The gated-stream path asks the content script to fetch the segments in
   the PAGE's context and ship them over a chunk job; the downloadStream
   handler awaits that whole transfer through ONE chrome.tabs.sendMessage
   promise. A frozen frame swallows the request without ever answering —
   the pending promise would pin activeTransfers (and the keep-alive alarm,
   and the worker itself) for the rest of its life. The watcher gives that
   await a death signal: it fires when the chunk job never starts (the no-job
   deadline below) or when the stall watchdog drops it — either way the
   handler falls through to the worker fetch. Keyed by videoId (the popup
   always sends one for stream rows); without an id there is nothing to
   correlate on, and the await waits as before. */
const pagePathWatchers = new Map(); // videoId key -> { jobId, dead, timer, tokenFamily, resolveDeath }

/** Grace period for the FIRST sign of life from a page-context transfer:
    the chunk job must start within this window of the request (a frozen
    frame never starts it; a live one announces itself in milliseconds).
    Overridable from tests via a sandbox global. */
const PAGE_PATH_NO_JOB_MS = (typeof __PAGE_PATH_NO_JOB_MS === 'number' && __PAGE_PATH_NO_JOB_MS > 0)
	? __PAGE_PATH_NO_JOB_MS
	: 3 * 60 * 1000;

/** Register a watcher for a page-path transfer and return it. Its `death`
    promise resolves when the transfer is declared dead (no job ever started,
    or its chunk job stalled) — shipSegmentsViaPage races against it.
    `tokenFamily` (set by the downloadStream handler when the plan carries a
    family key) marks a tokenized accumulation walk — see
    rearmPagePathWatcher. */
function watchPagePath(key) {
	let resolveDeath;
	const death = new Promise((resolve) => { resolveDeath = () => resolve(); });
	const w = { jobId: null, dead: false, timer: 0, tokenFamily: false, resolveDeath };
	armNoJobTimer(key, w);
	pagePathWatchers.set(key, w);
	return w;
}

/** (Re-)start a watcher's no-job deadline. A tokenized accumulation walk
    NEVER starts a chunk job (its bytes go straight to the page's OPFS
    record), so this timer is its ONLY death signal — a walk longer than the
    window (a 1000-segment stream on a slow page) would otherwise be declared
    dead mid-walk and restart from segment 0 via the worker fetch (a second
    partial file). A family walk reports progress per segment, and every
    report re-arms the deadline (rearmPagePathWatcher): the page is
    answering, the walk is alive. */
function armNoJobTimer(key, w) {
	try { clearTimeout(w.timer); } catch { }
	w.timer = setTimeout(() => {
		if (!w.dead && w.jobId == null) {
			killPagePathWatcher(key, 'no chunk job ever started (the page is not answering)');
		}
	}, PAGE_PATH_NO_JOB_MS);
}

/** Re-arm a live watcher's no-job deadline from a liveness signal (a
    progress report from a token-family accumulation walk). A no-op unless
    the watcher is alive, has NO chunk job (the job's own watchdogs then own
    its death), and is marked as a token-family walk — a plain page-path
    transfer keeps its original fixed deadline (a frozen frame must still be
    caught within the window). */
function rearmPagePathWatcher(key) {
	const w = pagePathWatchers.get(key);
	if (!w || w.dead || w.jobId != null || !w.tokenFamily) return;
	armNoJobTimer(key, w);
}

/** Declare a page-path transfer dead: settle its await (the downloadStream
    handler falls through to the worker fetch). Idempotent. */
function killPagePathWatcher(key, reason) {
	const w = pagePathWatchers.get(key);
	if (!w || w.dead) return;
	w.dead = true;
	try { clearTimeout(w.timer); } catch { }
	console.warn(`[video-dl bg] page-path watcher ${key}: ${reason}`);
	w.resolveDeath();
}

/** Retire a watcher once its transfer settled (normally or not). */
function releasePagePathWatcher(key, w) {
	if (!w) return;
	try { clearTimeout(w.timer); } catch { }
	if (pagePathWatchers.get(key) === w) pagePathWatchers.delete(key);
}

/** Ask the content script to fetch the plan's segments in the page's
    context and ship the bytes over the usual chunk job. Resolves to the
    job's result object ({ ok, ... } from the save funnel) — never
    rejects (a refused fetch, a lost page and a cancel are all answers).
    `death` (optional) resolves when the transfer is declared dead by its
    watcher — a frozen frame that never answers must not pin this await. */
function shipSegmentsViaPage(tabId, frameId, plan, death) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (r) => { if (!done) { done = true; resolve(r); } };
		if (death) death.then(() => finish({ ok: false, error: 'the page stopped answering' }));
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
    audioOnly, alsoAudio, familyKey }); throws when the page path cannot
    produce it (the caller then falls back to the worker fetch, unless the
    user canceled).

    `familyKey` is set ONLY when the manifest URL carries a short-lived
    admission token: it tells the content script to route this plan through
    the OPFS accumulation (a token expiry pauses, a resume continues from
    the recorded segment count — one final file). A plain URL has no family,
    so the plan keeps streaming straight to the chunk job. */
async function downloadStreamViaPage(tabId, frameId, msg, cancelFlag, pageRefOut) {
	const manifestUrl = String(msg.manifestUrl || '');
	// The path's text fetcher: the PAGE fetches (its identity passes a
	// hotlink gate). A cancel is checked before every fetch — including the
	// nested media-playlist ones resolveVariantPlan makes.
	const fetchText = async (u) => {
		if (cancelFlag && cancelFlag.cancelled) throw new Error(ERR_CANCELED);
		const r = await fetchManifestTextViaPage(tabId, frameId, u);
		// The content script piggybacks its frame's origin on EVERY reply
		// (success or failure): the worker-fetch fallback injects it as
		// the Referer of a refused fetch (a referer-gated CDN the
		// page-context fetch cannot read — no ACAO). Capture it even on
		// the failure reply — that is the common case on this gate.
		if (pageRefOut && r && typeof r.pageRef === 'string' && r.pageRef && !pageRefOut.ref) {
			pageRefOut.ref = r.pageRef;
		}
		if (!r || !r.ok || typeof r.text !== 'string') {
			throw new Error((r && r.error) || 'The page could not fetch the manifest');
		}
		return r.text;
	};
	// The pipeline core both stream paths share (parse -> variant -> plan).
	const { segments, total } = await buildStreamPlan({
		manifestUrl,
		variantWanted: msg.variant,
		fetchText,
	});
	const firstSeg = String((segments[0] && segments[0].url) || '');
	let filename = String(msg.filename || 'video');
	// A .ts segment stream saves as .ts (the same rule the worker path
	// applies from the fetched mime; here it is decided from the URL,
	// which the plan already resolved).
	if (/\.(ts)(\?|#|$)/i.test(firstSeg) && !/\.ts$/i.test(filename)) {
		filename = NAMING.swapExtension(filename, 'ts', 'video');
	}
	// The token family key, set ONLY when the manifest URL carries a
	// short-lived admission token (tokenFamilyKey falls back to the raw URL
	// for a plain URL, but registerTokenFamily skips those — so we gate on
	// the token actually being present). The content script routes a
	// family-keyed plan through the OPFS accumulation.
	const familyKey = (JWT && typeof JWT.findTokenInUrl === 'function' && JWT.findTokenInUrl(manifestUrl))
		? tokenFamilyKey(manifestUrl)
		: '';
	console.log(`[video-dl bg] page-context stream plan: "${manifestUrl}" -> ${segments.length} segment(s) (tab ${tabId} / frame ${frameId}) -> "${filename}"${familyKey ? ` family=${familyKey}` : ''}`);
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
		familyKey,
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

