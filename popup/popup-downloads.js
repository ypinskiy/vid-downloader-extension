/* Popup part 3 of 3 — downloading, per-row saves, progress, helpers.

   Loaded LAST by popup.html. The download strategy chain (downloadRow), thumbnail/
   subtitle saves, the live progress bar with speed/ETA, and the small helpers.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

'use strict';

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

/* Subtitle format conversion — shared/subtitles.js (pure, unit-tested):
   the options page's subtitleFormat choice decides whether a subtitle save
   writes WebVTT (the text as the content script produced it) or SubRip
   (.srt, converted here from the same text). */
const SUBS = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlSubtitles;

/** Save this row's subtitle tracks (from the page's textTracks) — one
    file per track, named <stem>.<lang|index>.<ext> when there is more
    than one track. The format is the options-page choice: WebVTT (the
    browser-native .vtt) or SubRip (.srt, converted from the same text). */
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
		// The options page picks the saved format: WebVTT (the browser's
		// native .vtt) or SubRip (.srt, converted from the same text).
		const wantSrt = subtitleFormat === 'srt';
		const ext = wantSrt ? 'srt' : 'vtt';
		for (let i = 0; i < subs.length; i++) {
			const s = subs[i];
			const tag = subs.length > 1 ? (s.lang || String(i + 1)) : '';
			const filename = tag ? `${prefix}${stem}.${tag}.${ext}` : `${prefix}${stem}.${ext}`;
			const text = (SUBS && subtitleFormat === 'srt') ? SUBS.vttToSrt(s.text) : s.text;
			await saveFileViaBackground({ text, mime: wantSrt ? 'text/plain' : 'text/vtt', filename });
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
		// The content script rides its capture-failure diagnostics here
		// (errCaptureEmpty site + counts): the popup console is what field
		// reports contain, so the failure mode must be visible HERE, not
		// only in a content console nobody opens.
		// (also on SUCCESS for capture saves — the drive verdict and capture
		// facts explain a file that "downloaded but plays wrong" without a
		// content console)
		if (resp && resp.diag) { if (resp.ok) log('capture diagnostics:', resp.diag); else logErr('diagnostics:', resp.diag); }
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
	// Do NOT set an inline width here: the indeterminate CSS rule
	// (.progress.indeterminate .fill { width: 35% }) is a class selector,
	// and an inline style would override it — the fill would be 0% wide
	// and the sliding animation invisible (the bar looked empty). Clear
	// any inline width from a previous attempt so the class rule applies.
	fill.style.width = '';
	// Initialize the progress entry so speed calculation works from the first tick
	const key = progressKey(row.dataset.frameId, row.dataset.vidId);
	if (!progressByKey.has(key)) {
		progressByKey.set(key, { received: 0, total: 0, speed: 0, t: Date.now() });
	}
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

/* The row's kind badge and the progress ETA are user-facing strings like any
   other — the popKind* / popEtaLeft keys exist in all four dictionaries; these
   two functions were the last place that hardcoded English. */
function kindLabel(kind) {
	if (kind === 'url') return L('popKindUrl', 'direct file');
	if (kind === 'blob') return L('popKindBlob', 'blob: stream');
	return L('popKindNone', 'no source yet');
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
/** "12s left" / "3m 20s left" / "1h 05m left" for the progress readout —
    the duration is formatted here, the "… left" wrapper comes from the
    popEtaLeft key (all four locales). */
function etaText(secs) {
	secs = Math.max(0, Math.ceil(secs));
	let dur;
	if (secs < 60) {
		dur = `${secs}s`;
	} else {
		const m = Math.floor(secs / 60);
		if (m < 60) { const s = secs % 60; dur = s ? `${m}m ${s}s` : `${m}m`; }
		else {
			const h = Math.floor(m / 60);
			const mm = m % 60;
			dur = mm ? `${h}h ${mm}m` : `${h}h`;
		}
	}
	return L('popEtaLeft', '$1 left', [dur]);
}
