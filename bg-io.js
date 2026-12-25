/* Service worker part 3 of 3 — message API, byte assembly, offscreen, audio.

   importScripts'd LAST by background.js. The runtime.onMessage handler chain,
   chunk-job assembly + watchdogs, the onConnect port plumbing, thumbnail/size probes,
   the offscreen-document bridge (blob assembly, audio decode, ding), WAV/MP3 encoding
   and ID3 tagging.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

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
		// A token-family accumulation walk reports progress WITHOUT ever
		// starting a chunk job (its bytes go straight to the page's OPFS
		// record), so its watcher's no-job deadline is the only death
		// signal — and a walk longer than that window would be declared
		// dead mid-walk (restart from segment 0 → a second partial file).
		// A progress report IS the page answering: re-arm the deadline.
		if (msg.videoId != null) rearmPagePathWatcher(String(msg.videoId));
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

	if (msg.type === 'videosMetaChanged' && sender.tab) {
		// A content script's video entries changed in a way the ROWS show
		// (the audio SourceBuffer's type landed after the render, a capture
		// sealed, a player swapped its src): relay the signal and let an
		// open popup re-scan — its rows are snapshots, and without this a
		// late-arriving value (the field's false "no audio" badge) never
		// corrected itself. Debounced content-side (scheduleMetaPush).
		chrome.runtime.sendMessage({
			type: 'videosMetaChanged',
			frameId: senderFrameId(sender),
		}).catch(() => { });
		return;
	}

	if (msg.type === 'extractorFindings' && sender.tab) {
		// A content script merged site-specific extractor findings (YouTube,
		// Vimeo, …) into its video entries. Findings usually arrive AFTER an
		// open popup rendered (the extractor's first poll is ~2 s after
		// load), so relay the signal and let the popup re-scan: the rows it
		// painted carry the DOM title, not the platform's own, and lack the
		// extractor's direct sources.
		chrome.runtime.sendMessage({
			type: 'extractorFindings',
			frameId: senderFrameId(sender),
			platform: msg.platform || null,
			videoId: msg.videoId != null ? msg.videoId : null,
		}).catch(() => { });
		return;
	}

	if (msg.type === 'tokenRefresh' && sender.tab) {
		// The page's player re-admitted with a FRESH short-lived admission
		// token (the MAIN-world network hook observed a request URL whose
		// JWT exp changed). This is the signal that a token-expiry-truncated
		// download CAN be completed: swap the fresh token into the failed
		// download's manifest URL and retry. Best-effort and bounded — a site
		// whose player never re-admits never sends this, and the partial-save
		// path is what the user gets there.
		handleTokenRefresh(msg, sender);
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
			const res = await runDirectDownload(
				String(msg.url || ''), String(msg.filename || ''),
				{
					videoId: msg.videoId != null ? msg.videoId : null,
					frameId: senderFrameId(sender),
					tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
					kind: 'video',
				});
			// A token-family accumulation save (stream accumulation only —
			// an MSE capture carries no familyKey): settle the family. A
			// resume walk can outlive the worker's 60 s resume wait and save
			// through this handler; the held downloadStream await (armed by
			// the hold block) is ONLY released here otherwise — without this,
			// the row would hang on "Cancel" forever after the save landed.
			if (res && res.ok && msg.familyKey) {
				const entry = tokenFamilyRegistry.get(msg.familyKey);
				if (entry) {
					entry.completed = true;
					entry.paused = false;
					resolveTokenFamilyCompletion(msg.familyKey);
				}
			}
			sendResponse(res);
		})();
		return true; // async response
	}

	if (msg.type === 'accumWalkSettled') {
		// How an accumulation walk ENDED (the content script's resume walk
		// answers 'walking' immediately — a production walk runs for minutes,
		// far beyond any message-reply window — and reports its end here).
		// 'complete' needs nothing: the walk's save settles the family
		// (saveCapture carries the familyKey; the re-ship fallback sends
		// tokenFamilySettle). 'paused' keeps the family armed and consumes a
		// refresh parked mid-walk (the freshest token rides it without
		// waiting for a third re-admit). 'failed'/'canceled' settle the held
		// downloadStream await — a GENUINE end only, never a message timeout.
		const key = String(msg.familyKey || '');
		const entry = key ? tokenFamilyRegistry.get(key) : null;
		const status = String(msg.status || 'failed');
		console.log(`[video-dl bg] accumulation walk settled for ${key}: status=${status}${msg.error ? ` error="${msg.error}"` : ''}${typeof msg.segmentsDone === 'number' ? ` at ${msg.segmentsDone} segment(s)` : ''}`);
		if (entry && !entry.cancelled && !entry.completed) {
			if (status === 'paused') {
				entry.paused = true;
				const pending = entry.pendingRefresh;
				if (pending) {
					entry.pendingRefresh = null;
					console.log(`[video-dl bg] accumulation paused again for ${key} — applying a refresh parked mid-walk`);
					resumeTokenFamilyAccum(key, entry, pending).catch((e) => {
						console.warn(`[video-dl bg] parked token-refresh resume (accumulation) failed for ${key}:`, (e && e.message) || e);
					});
				}
			} else if (status === 'failed') {
				entry.lastFailedAt = Date.now();
				entry.completed = false;
				resolveTokenFamilyCompletion(key);
			} else if (status === 'canceled') {
				resolveTokenFamilyCompletion(key);
			}
		}
		sendResponse({ ok: true });
		return;
	}

	if (msg.type === 'tokenFamilySettle') {
		// A token family's accumulation saved through a path that does NOT
		// ride the saveCapture message (the blob-URL-failed chunk-port
		// re-ship, the audio-only re-stream, the in-memory fallback): mark
		// the family completed and settle any held downloadStream await.
		// Idempotent — a family the saveCapture path already settled is
		// untouched, and a completed/cancelled family is never rewritten.
		const key = String(msg.familyKey || '');
		const entry = key ? tokenFamilyRegistry.get(key) : null;
		if (entry && !entry.completed && !entry.cancelled) {
			entry.completed = true;
			entry.paused = false;
			resolveTokenFamilyCompletion(key);
		}
		sendResponse({ ok: true });
		return;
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

	if (msg.type === 'deleteHistoryItem') {
		// The history view's per-row Remove: forget ONE entry. The file on
		// disk is untouched — this only drops the record (and an in-flight
		// download keeps running; its state simply stops being shown).
		(async () => {
			try {
				await removeHistoryEntry(msg.historyId);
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
					try { port.postMessage({ type: 'result', ok: false, error: ERR_CANCELED }); } catch { }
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
			// A tokenized page-context stream accumulates in the CONTENT
			// SCRIPT's OPFS store, not a chunk job the background can hold:
			// mark its token family cancelled so no token refresh resumes it,
			// and settle the held downloadStream await so the row lands on
			// "canceled" instead of hanging.
			cancelTokenFamilyForVideo(videoId);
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
					sendResponse({ ok: false, error: T('errHttpOnly', 'Only http(s) URLs are supported.') });
					return;
				}
				const tabId = msg.tabId != null ? msg.tabId : null;
				const frameId = (typeof msg.frameId === 'number') ? msg.frameId : 0;
				let pageRef = '';
				if (pageReachable(tabId)) {
					const r = await fetchManifestTextViaPage(tabId, frameId, url, 15000);
					if (r && r.ok && typeof r.text === 'string') {
						const manifest = parseManifestText(r.text, url);
						sendResponse({ ok: true, type: manifest.type, variants: manifest.variants });
						return;
					}
					// The reply piggybacks the frame's origin even on
					// failure: a referer-gated CDN (no ACAO) CORS-blocks
					// the page read, and the worker fallback below retries
					// its refused manifest fetch with that Referer (the
					// same cure the download path applies).
					if (r && typeof r.pageRef === 'string' && r.pageRef) pageRef = r.pageRef;
					console.warn(`[video-dl bg] listStreamVariants: page fetch failed (${(r && r.error) || '?'}) — worker fetch`);
				}
				if (!(await hasHostPermission())) {
					sendResponse({ ok: false, error: 'no-host-permission' });
					return;
				}
				const gate = makeRefererGate(pageRef || null);
				let manifest;
				try {
					manifest = await fetchAndParseManifest(url, null, gate);
				} finally {
					if (gate) gate.dispose().catch(() => { });
				}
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
		console.log(`[video-dl bg] stream download requested: manifestUrl="${msg.manifestUrl}" variant=${JSON.stringify(msg.variant)} filename="${msg.filename}" audioOnly=${!!msg.audioOnly} alsoAudio=${!!msg.alsoAudio} expectFallback=${!!msg.expectFallback}`);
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
		// A page-path transfer gets a death signal: if its frame never
		// answers (frozen tab), the await below settles anyway and this
		// handler falls through to the worker fetch — it must not pin the
		// keep-alive forever. See the watchers section above.
		const watchKey = videoId != null ? String(videoId) : null;
		const watcher = watchKey ? watchPagePath(watchKey) : null;
		// Remember this stream download against its token family, so a later
		// token refresh (the page's player re-admitting with a fresh admission
		// token) can resume it. Only tokenized manifests are tracked (a plain
		// URL has no family). See the registry in bg-core.js.
		registerTokenFamily(msg.manifestUrl, {
			manifestUrl: String(msg.manifestUrl || ''),
			filename: String(msg.filename || 'video'),
			variant: msg.variant,
			audioOnly,
			alsoAudio,
			tabId: msg.tabId != null ? msg.tabId : null,
			frameId,
			videoId,
			title: msg.title || null,
			host: msg.host || null,
		});
		(async () => {
			beginTransfer();
			if (videoId != null) bgFetchByVideo.set(videoId, cancelFlag);
			const filename = String(msg.filename || 'video');
			try {
				let manifestUrl = String(msg.manifestUrl || '');
				// Fresh-token start: the popup may hand over a manifest URL whose
				// admission token has since EXPIRED (the page sat open; the
				// source's token aged out) — then EVERY fetch 403s, page identity
				// included (the token itself is dead). If the admission ledger
				// holds a fresher token for the same admission (observed from the
				// page's own traffic), swap it in BEFORE starting: the page-context
				// path can then run from the beginning — its OPFS accumulation is
				// the forward-progress path that survives token lifetimes — instead
				// of double-403ing into a worker walk that dies at the first
				// rotation (the download.log field report).
				if (JWT && typeof JWT.findTokenInUrl === 'function' && JWT.findTokenInUrl(manifestUrl)) {
					const timing0 = JWT.tokenTiming(manifestUrl);
					const fresh0 = latestAdmissionToken(manifestUrl);
					if (fresh0 && timing0 && typeof timing0.exp === 'number'
							&& typeof fresh0.exp === 'number' && fresh0.exp > timing0.exp
							&& typeof JWT.swapTokenInUrl === 'function') {
						const swapped = JWT.swapTokenInUrl(manifestUrl, fresh0.token);
						if (swapped && swapped !== manifestUrl) {
							console.log(`[video-dl bg] stream download: swapped in a fresher admission token at start (exp ${timing0.exp} -> ${fresh0.exp}) — the requested manifest's token was staler`);
							manifestUrl = swapped;
						}
					}
				}
				// PAGE-CONTEXT PATH FIRST (see the section above): the
				// page's own requests carry its identity, so a hotlink
				// gate (HTTP 403 to the extension's requests) still
				// serves them. Any failure that is not a user cancel
				// falls through to the worker fetch below — strictly
				// more capable than the worker path alone.
				const tabId = msg.tabId != null ? msg.tabId : null;
				// The content script piggybacks its frame's origin on its
				// streamFetchText replies: the worker-fetch fallback needs
				// it to inject the page's Referer into a refused fetch (a
				// referer-gated CDN with no ACAO CORS-blocks the
				// page-context read — the erome field case).
				const pageRefOut = {};
				if (pageReachable(tabId)) {
					try {
						const plan = await downloadStreamViaPage(tabId, frameId, msg, cancelFlag, pageRefOut);
						// A tokenized plan routes the content script's walk
						// through the OPFS accumulation, which NEVER starts a
						// chunk job — its per-segment progress reports are the
						// page's liveness signal and re-arm the watcher's no-job
						// deadline (otherwise a walk longer than that window
						// would be declared dead mid-walk and restart from
						// segment 0 via the worker fetch: a second partial
						// file). See rearmPagePathWatcher in bg-downloads.js.
						if (plan && plan.familyKey && watcher) watcher.tokenFamily = true;
						// The page-context walk is IN FLIGHT: a token refresh
						// that arrives from here until this attempt settles is
						// DEFERRED (pendingRefresh on the family entry —
						// handleTokenRefresh checks entry.walking), never
						// dispatched to the worker restart path: it would race
						// this walk and can land a second partial file (the
						// field's double-partial save). The paused branch
						// below consumes the deferral with the fresh token.
						markTokenFamilyWalking(msg.manifestUrl, true);
						const result = await shipSegmentsViaPage(tabId, frameId, plan, watcher ? watcher.death : null);
						markTokenFamilyWalking(msg.manifestUrl, false);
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
						// A tokenized accumulation PAUSED on a token expiry:
						// the content script's OPFS record keeps every byte,
						// and a token refresh will resume it (forward progress
						// from the recorded segment count). This is INTERMEDIATE,
						// not a failure — do NOT fall back to the worker fetch
						// (which would restart from segment 0 and produce a
						// second partial file). Hold here until the family's
						// accumulation completes, then settle.
						if (result && result.status === 'paused' && plan.familyKey) {
							markTokenFamilyPageContext(msg.manifestUrl);
							const famKey = tokenFamilyKey(String(msg.manifestUrl || ''));
							const completion = armTokenFamilyCompletion(famKey);
							console.log(`[video-dl bg] page-context accumulation paused (token expiry) for ${plan.familyKey} — holding for a token refresh`);
							// Consume a refresh DEFERRED while the walk was
							// still in flight: its fresh token resumes the
							// accumulation NOW (forward progress from the
							// OPFS record), instead of being lost while the
							// hold waits.
							{
								const ef = tokenFamilyRegistry.get(famKey);
								const pending = ef && ef.pendingRefresh;
								if (pending) {
									ef.pendingRefresh = null;
									console.log(`[video-dl bg] applying a refresh deferred during the walk: resuming the accumulation for ${famKey} with a fresh token`);
									resumeTokenFamilyAccum(famKey, ef, pending).catch((e) => {
										console.warn(`[video-dl bg] deferred token-refresh resume (accumulation) failed for ${famKey}:`, (e && e.message) || e);
									});
								}
							}
							await completion;
							// The accumulation finished (a resume completed it,
							// or it was cancelled / definitively failed). Settle
							// the row from the family's final state.
							const e = tokenFamilyRegistry.get(tokenFamilyKey(String(msg.manifestUrl || '')));
							if (e && e.cancelled) {
								// A user cancel stopped the accumulation: settle
								// the row as canceled (never a resume).
								throw new Error(ERR_CANCELED);
							}
							if (e && e.completed) {
								pushDownloadState(frameId, videoId, { state: 'done', filename: e.filename });
								sendResponse({ ok: true, filename: e.filename });
							} else {
								throw new Error(T('popDownloadFailed', 'Download failed'));
							}
							return;
						}
						markTokenFamilyWalking(msg.manifestUrl, false); // not paused: the walk is over (idempotent if already cleared)
						console.warn(`[video-dl bg] page-context stream failed (${(result && result.error) || 'unknown'}) — falling back to the worker fetch`);
					} catch (e) {
						// The attempt is over: never leave the family flagged
						// as walking (a stuck flag would defer every later
						// refresh and it would never be consumed).
						markTokenFamilyWalking(msg.manifestUrl, false);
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
				// A referer-gated CDN the page-context fetch cannot read
				// (no ACAO): the worker's fetches retry refused ones with
				// the page's Referer injected via a temporary DNR rule
				// (makeRefererGate — ONE origin-scoped rule for the whole
				// walk, disposed when the fetch settles).
				const refererGate = makeRefererGate(pageRefOut.ref || null);
				if (refererGate) {
					// Remember it on the token family: a token-refresh
					// resume re-walks the same gated URLs and needs the
					// same cure.
					const fam = tokenFamilyRegistry.get(tokenFamilyKey(String(msg.manifestUrl || '')));
					if (fam) fam.pageRef = refererGate.pageRef;
				}
				// Everything up to and including the segment fetch is
				// TRANSIENT-retried once (a manifest/segment request that
				// hiccups is worth one retry). The SAVE is NOT retried:
				// by then the bytes are in hand and a save failure is
				// final.
				const fetchStream = async () => {
					// The pipeline core both stream paths share (parse ->
					// variant -> plan); this path's text fetcher is the
					// worker's own fetch, cancel-aware.
					const { segments, total } = await buildStreamPlan({
						manifestUrl,
						variantWanted: msg.variant,
						fetchText: (u) => fetchManifestText(u, cancelFlag, refererGate),
					});
					console.log(`[video-dl bg] stream download: "${manifestUrl}" -> ${segments.length} segment(s) -> "${filename}"`);
					// The walk rides the page's token rotations: on a mid-walk
					// 401/403, the freshest observed admission token is swapped in.
					const out = await downloadSegmentList(segments, total, report, cancelFlag,
						() => latestAdmissionToken(manifestUrl), refererGate);
					// The first segment's url rides out for the TS-name
					// rule below (a .ts url or video/mp2t mime saves .ts).
					return { ...out, firstSeg: String((segments[0] && segments[0].url) || '') };
				};
				let fetched;
				try {
					fetched = await withTransientRetry(fetchStream, 'the stream download');
				} finally {
					// The rule(s) live only for the fetch walk — the save
					// phase needs no Referer injection.
					if (refererGate) refererGate.dispose().catch(() => { });
				}
				const { blob, mime, firstSeg } = fetched;
				// Save-slot claim: a token family saves AT MOST ONCE. If a
				// token-refresh resume already claimed (or took) the family's
				// save, this fetch would land a SECOND file for the same
				// download (the field's double partial save) — the row settles
				// through the claiming path's own state push instead.
				if (JWT && typeof JWT.findTokenInUrl === 'function' && JWT.findTokenInUrl(manifestUrl)
					&& !claimTokenFamilySave(tokenFamilyKey(manifestUrl))) {
					console.warn(`[video-dl bg] stream fallback: the token family for "${manifestUrl}" is already being saved by another path — not saving a second file`);
					sendResponse({ ok: false, error: T('popDownloadFailed', 'Download failed') });
					return;
				}
				// TS segments (HLS) save as a .ts file regardless of the
				// row's extension (the popup keeps its naming for the rest).
				let fname = filename;
				if (mime === 'video/mp2t' || /\.ts(\?|#|$)/i.test(firstSeg)) {
					if (!/\.ts$/i.test(fname)) fname = NAMING.swapExtension(fname, 'ts');
				}
				const tags = { title: msg.title || null, artist: msg.host || null };
				const result = await saveMediaBlob(blob, fname, audioOnly, videoId, tags, alsoAudio, ctx);
				// Settle the popup's row even if it was closed in the
				// meantime (a reopened popup reads the pushed state). The
				// save's own name wins when it settled (a TS -> MP4 remux
				// swaps the extension; the row must show what landed).
				pushDownloadState(frameId, videoId,
					result && result.ok
						? { state: 'done', filename: (result && result.filename) || fname }
						: { state: 'error', error: (result && result.error) || T('popDownloadFailed', 'Download failed') });
				if (result && result.ok) {
					markTokenFamilyCompleted(msg.manifestUrl);
				} else if (JWT && typeof JWT.findTokenInUrl === 'function' && JWT.findTokenInUrl(manifestUrl)) {
					// The save failed: nothing landed — give the family's
					// claim back so a later token-refresh resume may still
					// try (within the budget).
					claimTokenFamilySaveRelease(tokenFamilyKey(manifestUrl));
				}
				sendResponse(result);
			} catch (e) {
				// LOGGED (it used to be silent — a worker-fetch fallback failure
				// left no trace in the console at all, which made the field
				// report impossible to diagnose from the log alone).
				console.warn(`[video-dl bg] stream download FAILED for "${msg.manifestUrl}": ${errMsg(e)}`);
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
				// Mark the family's download as failed: a token refresh for
				// this family within the resume window can now complete it.
				markTokenFamilyFailed(msg.manifestUrl);
				pushDownloadState(frameId, videoId, { state: 'error', error: errMsg(e) });
				sendResponse({ ok: false, error: errMsg(e) });
			} finally {
				if (videoId != null) deleteIfCurrent(bgFetchByVideo, videoId, cancelFlag);
				releasePagePathWatcher(watchKey, watcher);
				endTransfer();
			}
		})();
		return true; // async response
	}

	/* ---------------- multi-track capture merge (messages) ----------------
	   A multi-SourceBuffer MSE capture (separate video + audio tracks) is
	   reconstructed into clean per-track fMP4s by the content script, which
	   ships their bytes here (mergeStart -> mergeChunk* -> mergeTrackDone*
	   -> mergeDone). The background assembles each track's blob, merges them
	   in the offscreen (Mediabunny — a lossless encoded-packet copy, like
	   the TS remux), and saves the single valid multi-track MP4 through the
	   normal funnel. On any merge failure the content script falls back to
	   the raw capture (today's behavior) — the download is never lost. */
	if (msg.type === 'mergeStart') {
		const tracks = new Map();
		for (const t of (msg.tracks || [])) tracks.set(t.track, { size: Number(t.size) || 0, parts: [] });
		mergeSessions.set(msg.mergeId, {
			total: Number(msg.total) || 0,
			received: 0,
			tracks,
			params: {
				mime: msg.mime || 'video/mp4',
				filename: msg.filename || 'video',
				videoId: msg.videoId != null ? msg.videoId : null,
				audioOnly: !!msg.audioOnly,
				alsoAudio: !!msg.alsoAudio,
				title: msg.title || null,
				host: msg.host || null,
				frameId: senderFrameId(sender),
				tabId: (sender && sender.tab && sender.tab.id != null) ? sender.tab.id : null,
			},
		});
		console.log(`[video-dl bg] merge ${msg.mergeId}: ${tracks.size} track(s), ${msg.total} byte(s), videoId=${msg.videoId != null ? msg.videoId : 'null'}, frameId=${senderFrameId(sender)}`);
		sendResponse({ ok: true });
		return;
	}
	if (msg.type === 'mergeChunk') {
		const s = mergeSessions.get(msg.mergeId);
		const t = s && s.tracks.get(msg.track);
		if (!t) { sendResponse({ ok: false, error: 'The merge session is gone.' }); return; }
		const u8 = base64ToBytes(msg.dataB64 || '');
		if (u8.length) {
			t.parts.push(u8);
			s.received += u8.length;
			pushProgress(s.params.frameId, s.params.videoId, s.received, s.total);
		}
		sendResponse({ ok: true });
		return;
	}
	if (msg.type === 'mergeTrackDone') {
		const s = mergeSessions.get(msg.mergeId);
		if (s) console.log(`[video-dl bg] merge ${msg.mergeId}: track ${msg.track} complete (${s.received}/${s.total} bytes)`);
		sendResponse({ ok: true });
		return;
	}
	if (msg.type === 'mergeDone') {
		(async () => {
			const s = mergeSessions.get(msg.mergeId);
			mergeSessions.delete(msg.mergeId);
			if (!s) { sendResponse({ ok: false, error: 'The merge session is gone.' }); return; }
			let result = null;
			try { result = await mergeTracksAndSave(s); }
			catch (e) { console.warn('[video-dl bg] mergeTracksAndSave threw:', (e && e.message) || e); }
			sendResponse(result || { ok: false, error: 'The merge did not succeed — the raw capture will save.' });
		})();
		return true; // async response
	}
	if (msg.type === 'mergeCancel') {
		mergeSessions.delete(msg.mergeId);
		sendResponse({ ok: true });
		return;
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
		// Link a page-path watcher to this job: the no-job deadline must
		// not kill a transfer that DID start (its stall watchdog takes over
		// from here — see armStallTimer in the port's adopt).
		if (msg.videoId != null) {
			const w = pagePathWatchers.get(String(msg.videoId));
			if (w && !w.dead) w.jobId = msg.jobId;
		}
		// Registry: if THIS worker dies before the job settles, the next
		// boot finds the record and settles the row (see reconcileInflightJobs).
		markJobInflight(msg.jobId, {
			videoId: msg.videoId != null ? msg.videoId : null,
			frameId: senderFrameId(sender),
			filename: msg.filename || 'video',
			total: Number(msg.total) || 0,
			startedAt: Date.now(),
		});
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
			// A page-path transfer whose port never opened is dead: settle
			// its watcher so the downloadStream handler falls through to
			// the worker fetch instead of awaiting a frozen frame forever.
			if (j && j.videoId != null) {
				const w = pagePathWatchers.get(String(j.videoId));
				if (w && !w.dead && w.jobId === msg.jobId) killPagePathWatcher(String(j.videoId), 'its chunk job never connected');
			}
			dropJobById(msg.jobId);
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
		// Throttled like the chunk path (the shared gate in
		// shared/progress.js): a bursty CDN can yield many small reads, and
		// the popup does not need more than ~10 ticks/s.
		const report = makeProgressReporter(frameId, videoId);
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
				// The page's own Referer (its origin + '/'): a referer-gated
				// CDN refuses the extension's identity with a 403 but serves
				// the page's — backgroundFetchOnce injects it via a temporary
				// DNR rule when the plain fetch is refused. Only a real
				// http(s) origin qualifies (an opaque/absent one is ignored).
				const pageRef = (typeof msg.pageRef === 'string' && /^https?:\/\//i.test(msg.pageRef))
					? msg.pageRef : '';
				sendResponse(await backgroundFetchDownload(
					String(msg.url || ''), filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx, pageRef));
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
				if (videoId != null) deleteIfCurrent(bgFetchByVideo, videoId, cancelFlag);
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
					// Capped read: these saves are thumbnails / subtitles / posters —
					// small by nature. An uncapped res.blob() on a URL that turns out
					// to be a huge file (a misconfigured poster, a hostile page) would
					// pull the whole thing into the worker's heap; readBodyPrefix stops
					// at the cap and cancels the stream instead. A body-less response
					// falls back to blob() (there is nothing to cap then).
					blob = res.body
						? new Blob([await readBodyPrefix(res.body, SAVE_FILE_MAX_BYTES)], { type: (typeof msg.mime === 'string' && msg.mime) || '' })
						: await res.blob();
				}
				if (!blob) {
					sendResponse({ ok: false, error: T('errNothingToSave', 'Nothing to save (no text, dataUrl, or url).') });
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
					sendResponse({ ok: false, error: T('errHttpOnly', 'Only http(s) URLs are supported.') });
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
					sendResponse({ ok: false, error: T('errHttpOnly', 'Only http(s) URLs are supported.') });
					return;
				}
				if (!(await hasHostPermission())) {
					sendResponse({ ok: false, error: 'no-host-permission' });
					return;
				}
				const size = await probeFileSize(url);
				sendResponse(size
					? { ok: true, size }
					: { ok: false, error: T('errNoSizeReported', 'The server did not report a file size.') });
			} catch (e) {
				sendResponse({ ok: false, error: errMsg(e) });
			}
		})();
		return true; // async response
	}
});

/* ---------------- streamed bytes (blob: / MSE / fetched) ---------------- */

/** Throttled progress push for a chunk job — the shared gate in
    shared/progress.js (PROGRESS.makeThrottledPush): at most one per 100 ms,
    so a burst of 1 MiB chunks from a fast page cannot flood the popup; the
    final value always goes out. Each job carries its own emitter. */
function pushJobProgress(job) {
	if (!job.videoId) return;
	if (!job.throttledPush) {
		job.throttledPush = PROGRESS.makeThrottledPush(
			PROGRESS.DEFAULT_INTERVAL_MS,
			(received, total) => pushProgress(job.frameId, job.videoId, received, total));
	}
	job.throttledPush(job.received, job.total);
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

/* ---------------- chunk-job watchdogs ----------------
   Two timers keep a leaked or stalled chunk job from pinning the worker:
   - the CONNECT timer (jobConnectTimers, set in the downloadStart handler)
     drops a job whose stream port never opens at all;
   - the STALL timer below drops one whose chunks STOP arriving on an open
     port — a frozen page keeps the port but ships nothing. Both are cleared
     when the job settles (done / cancel / disconnect). */

function clearStallTimer(jobId) {
	const t = jobStallTimers.get(jobId);
	if (t) clearTimeout(t);
	jobStallTimers.delete(jobId);
}

/** (Re-)arm a job's stall timer: it fires only if NO chunk is accepted for
    JOB_STALL_TIMEOUT_MS — every accepted chunk pushes the deadline out. */
function armStallTimer(jobId) {
	clearStallTimer(jobId);
	jobStallTimers.set(jobId, setTimeout(() => {
		jobStallTimers.delete(jobId);
		stallDropJob(jobId);
	}, JOB_STALL_TIMEOUT_MS));
}

/** Free a chunk job and everything tracking it: the port reference, both
    cleanup timers, the videoId mapping (identity-guarded — a retry's newer
    job keeps its own entry) and the keep-alive count. */
function dropJobById(jobId) {
	portsByJob.delete(jobId);
	clearStallTimer(jobId);
	const pendingConnect = jobConnectTimers.get(jobId);
	if (pendingConnect) {
		clearTimeout(pendingConnect);
		jobConnectTimers.delete(jobId);
	}
	const j = jobs.get(jobId);
	if (j && j.videoId != null) deleteIfCurrent(jobByVideo, j.videoId, jobId);
	if (jobs.delete(jobId)) {
		endTransfer();
		console.log(`[video-dl bg] job ${jobId} dropped (${j ? j.received : 0} bytes received)`);
	}
	// The job settled: its registry record must not survive to confuse the
	// next boot's reconciliation (fire-and-forget; a storage failure just
	// leaves a stale record that reconciles as an orphan — harmless).
	unmarkJobInflight(jobId);
}

/** A chunk job's stream went silent (a frozen page keeps its port open but
    ships nothing): free the job, tell the content script so its row settles
    instead of hanging on a result that would never arrive, and settle any
    page-path watcher waiting on it (the downloadStream handler then falls
    through to the worker fetch). */
function stallDropJob(jobId) {
	const j = jobs.get(jobId);
	if (!j) return; // settled in the meantime
	console.warn(`[video-dl bg] job ${jobId} stalled — no chunks for ${JOB_STALL_TIMEOUT_MS} ms, dropping it`);
	if (j.videoId != null) killPagePathWatcher(String(j.videoId), 'its chunk job stalled');
	const port = portsByJob.get(jobId);
	if (port) {
		try {
			port.postMessage({ type: 'result', ok: false, error: T('errTransferStalled', 'The download stalled — no data arrived for several minutes.') });
		} catch { }
	}
	dropJobById(jobId);
	if (port) { try { port.disconnect(); } catch { } }
}

/** Call `cb(state)` once when the browser-driven download `id` reaches a
    terminal state (complete / canceled / interrupted). Used by the timeout
    path: waitDownloadState gave up waiting, but the browser is still
    working on it — the cancel tracking and the completion notice must
    follow the REAL settlement, not the abandoned wait. */
function watchTerminalState(id, cb) {
	if (id == null || typeof chrome === 'undefined' || !chrome.downloads
		|| !chrome.downloads.onChanged || typeof chrome.downloads.onChanged.addListener !== 'function') return;
	const listener = (delta) => {
		if (!delta || delta.id !== id || !delta.state || !delta.state.current) return;
		const s = delta.state.current;
		if (s === 'complete' || s === 'canceled' || s === 'interrupted') {
			try { chrome.downloads.onChanged.removeListener(listener); } catch { }
			try { cb(s); } catch { }
		}
	};
	chrome.downloads.onChanged.addListener(listener);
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
		// The port is in: cancel the never-connected cleanup timer and
		// start the stall watchdog (re-armed on every accepted chunk).
		const connectTimer = jobConnectTimers.get(jobId);
		if (connectTimer) {
			clearTimeout(connectTimer);
			jobConnectTimers.delete(jobId);
		}
		armStallTimer(jobId);
		console.log(`[video-dl bg] stream port connected for job ${jobId} (${job.received} bytes received so far)`);
	};

	const dropJob = () => { dropJobById(jobId); };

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
				// The transfer is alive: push the stall deadline out.
				armStallTimer(jobId);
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

/* Cap on the saveFile remote fetch: these saves are thumbnails / subtitles /
   posters — small by nature. A generous ceiling (256 MiB) that still stops a
   misconfigured or hostile URL from pulling an unbounded body into the worker's
   heap. readBodyPrefix cancels the stream once the cap is reached. */
const SAVE_FILE_MAX_BYTES = 256 * 1024 ** 2;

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

/* The base64 pair lives in shared/binary.js (BINARY, aliased in bg-core.js):
   one implementation for every realm that moves bytes. Some browsers mangle
   typed arrays in runtime message responses (they arrive as plain objects);
   a base64 string always survives the trip, so it is shipped alongside the
   raw bytes and used as a fallback. */
const bytesToBase64 = BINARY.bytesToBase64;
const base64ToBytes = BINARY.base64ToBytes;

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
async function backgroundFetchDownload(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx, pageRef) {
	const once = () => backgroundFetchOnce(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx, pageRef);
	return withTransientRetry(once, 'the background fetch');
}

/* ---------- referer-gate bypass (hotlink-guarded CDNs) ----------
   A CDN that gates on the request's REFERER refuses every extension-
   identity request with a 403 while the page's own <video> plays fine
   (its media request carries the page's Referer — the field case: an
   erome video that downloads as SERVER_FORBIDDEN + HTTP 403 on every
   fallback). NEITHER fallback can carry the Referer on its own:
   - fetch() cannot set it — Chromium strips the forbidden Referer
     header even in the extension context (verified empirically: the
     server never sees it);
   - chrome.downloads has no referrer option, and DNR rules do not
     apply to its requests (also verified).
   What DOES work: a temporary declarativeNetRequest session rule that
   injects the Referer into the EXACT url being fetched — DNR rules
   apply to the extension's own fetch requests (verified: the gated
   server sees the injected Referer and serves the bytes). The rule is
   scoped to the one url (regex-escaped, anchored), lives only for the
   fetch, and is removed in a finally. A rule that leaks (the worker
   dying between install and removal) is harmless: it only re-adds the
   same page Referer to that one url, and session rules die with the
   browser. Requires the declarativeNetRequest permission; without it
   (or without a pageRef) this degrades to today's plain fetch. */

function dnrAvailable() {
	return typeof chrome !== 'undefined' && chrome.declarativeNetRequest
		&& typeof chrome.declarativeNetRequest.updateSessionRules === 'function';
}

/** A session-rule id that cannot collide with a rule a previous worker
    instance left behind (session rules outlive the worker): the current
    maximum + 1, queried from the API (fallback: a time-seeded counter). */
async function nextDnrRuleId() {
	try {
		const rules = await chrome.declarativeNetRequest.getSessionRules();
		return (rules || []).reduce((m, r) => Math.max(m, r.id | 0), 0) + 1;
	} catch {
		return (Date.now() % 1000000000) + 1;
	}
}

/** DIAGNOSTIC for the gated-CDN field case: dump what a refusing server
    actually said — status text plus the headers that identify the gate
    (server / via / www-authenticate / allow) and whether the response
    REDIRECTED. A 302 to a different URL/host matters because the DNR
    Referer rule matches the ORIGINAL url only — the redirected request
    would carry no injected Referer. Diagnostics must never break the
    download: everything is wrapped and failures are swallowed. */
/** True when a refused response is Cloudflare's INTERACTIVE browser check —
    the "Just a moment..." page a real browser passes by executing the
    challenge's JavaScript. cf-mitigated is Cloudflare's own "which feature
    mitigated this" marker; a value containing "challenge" is the interactive
    check. This is NOT a plain 403: no Referer/Origin/cookie injection
    satisfies it, because the blocker is the un-executed challenge, not a
    request header. Detecting it lets the UI say so plainly instead of showing
    a bare "HTTP 403" the user cannot act on. */
function cloudflareChallengeFromHeaders(res) {
	try {
		if (!res || !res.headers) return false;
		return /challenge/i.test(String(res.headers.get('cf-mitigated') || ''));
	} catch { return false; }
}

async function logRefusalDiagnostics(res, label, readBody) {
	// The interactive-challenge kind detected ('cloudflare' | 'shield' |
	// null). Bunny Shield's interstitial (the pimpbunny field case) carries
	// no cf-mitigated header — its tell is the BODY (/.bunny-shield/ assets),
	// which only the readBody pass can see. Callers that throw the
	// protocol code must use the return value, not re-guess from headers.
	let challenge = null;
	const markChallenge = (kind) => { if (!challenge) challenge = kind; };
	try {
		if (!res || !res.headers) return false;
		const bits = [];
		const server = res.headers.get('server'); if (server) bits.push(`server=${server}`);
		// Cloudflare edge + mitigation markers: cf-ray identifies the edge,
		// cf-mitigated (e.g. "challenge") says WHICH Cloudflare feature answered.
		const ray = res.headers.get('cf-ray'); if (ray) bits.push(`cf-ray=${ray}`);
		const mitigated = res.headers.get('cf-mitigated');
		if (mitigated) { bits.push(`cf-mitigated=${mitigated}`); if (/challenge/i.test(mitigated)) markChallenge('cloudflare'); }
		const via = res.headers.get('via'); if (via) bits.push(`via=${via}`);
		const wa = res.headers.get('www-authenticate'); if (wa) bits.push(`www-authenticate=${wa}`);
		const allow = res.headers.get('allow'); if (allow) bits.push(`allow=${allow}`);
		console.warn(`[video-dl bg] ${label}: HTTP ${res.status} ${res.statusText || ''}${res.redirected ? ` (redirected to ${res.url})` : ''}${bits.length ? ` — ${bits.join(', ')}` : ''}`);
		// Cloudflare puts the reason in the BODY — an HTML error page naming
		// "Error 1020" (WAF/firewall rule), "Error 1005" (ban), "Error 1010"
		// (browser signature), or a challenge. Read a snippet so the next field
		// report names the exact gate instead of just "HTTP 403". Guarded by
		// content-length so a (bizarrely large) refusal body is never fully
		// pulled; diagnostics must never break the download.
		if (readBody) {
			try {
				const len = Number(res.headers.get('content-length') || 0);
				if (len && len > 65536) {
					console.warn(`[video-dl bg] ${label} body skipped (content-length ${len})`);
				} else {
					const text = String(await res.text()).replace(/\s+/g, ' ');
					// The interactive-challenge body markers — the backup for a
					// challenge served WITHOUT the cf-mitigated header. Cloudflare's
					// interstitial names itself; Bunny Shield's does too (the
					// /.bunny-shield/ challenge assets, "Establishing a secure
					// connection") — a plain 403 body carries neither.
					if (/just a moment|cf-chl|challenge-platform|turnstile|checking your browser|cf-browser-verification/i.test(text)) markChallenge('cloudflare');
					else if (/bunny-shield|shield-challenge|establishing a secure connection/i.test(text)) markChallenge('shield');
					const m = /(?:error\s*(\d{3,4})|cf-error-code[^>]*?value="(\d{3,4})")/i.exec(text);
					console.warn(`[video-dl bg] ${label} body${m ? ` (Cloudflare Error ${m[1] || m[2]})` : ''}: ${text.slice(0, 400)}`);
				}
			} catch { /* body unreadable */ }
		}
	} catch { /* diagnostics must never break the download */ }
	return challenge;
}

/** The page's cookies for url, as chrome.cookies records them. Read via the
    cookies API — which CAN see HttpOnly cookies, unlike document.cookie. A
    Cloudflare-gated site gates on the cf_clearance / session cookie too, and
    a CROSS-SITE extension fetch does not carry a SameSite cookie even with
    credentials:'include' (the page's same-site <video> does) — so the
    clearance cookie must be read and re-injected as a Cookie header. Returns
    [] when the cookies permission is absent or the read fails. */
async function cookiesForUrl(url) {
	try {
		if (typeof chrome !== 'undefined' && chrome.cookies && typeof chrome.cookies.getAll === 'function') {
			const cookies = await chrome.cookies.getAll({ url });
			return cookies || [];
		}
	} catch { /* no cookies permission / read failed */ }
	return [];
}

/** fetch(url) with the page's full request fingerprint (Referer, Origin,
    Sec-Fetch-* + the page's cookies) injected via a temporary DNR rule, so a
    gated CDN sees the same identity the page's own <video> request carries. */
async function fetchWithPageReferer(url, pageRef, signal) {
	if (!dnrAvailable()) return fetch(url, { cache: 'no-store', signal });
	const id = await nextDnrRuleId();
	let installed = false;
	// Derive the page's ORIGIN from the pageRef (the full page URL) for the
	// Origin header. A same-origin page request sends Origin: <page-origin>
	// (or no Origin at all for GET); the extension's cross-origin fetch sends
	// Origin: chrome-extension://... which a strict CDN refuses. Override it
	// to match what the page would send.
	let pageOrigin = '';
	try { pageOrigin = new URL(pageRef).origin; } catch { /* fall through */ }
	// The headers to inject — the extension's fetch must carry the SAME
	// fingerprint as the page's <video> media request:
	// - Referer: the full page URL (what the browser sends for same-origin).
	// - Origin: the page's origin (overrides the chrome-extension:// one).
	// - Sec-Fetch-Site: same-origin (the extension's fetch is cross-site
	//   from the extension's perspective; a server checking this refuses it).
	// - Sec-Fetch-Mode: no-cors + Sec-Fetch-Dest: video — the media-request
	//   fingerprint a <video src> carries. A CDN that serves the player but
	//   403s every fetch() gates on exactly these (the cums.net field case:
	//   Referer + Origin + cookies alone still 403'd). If Chromium refuses
	//   to override Sec-Fetch headers through DNR this is a harmless no-op.
	const fullHdrs = [{ header: 'Referer', operation: 'set', value: pageRef }];
	if (pageOrigin) fullHdrs.push({ header: 'Origin', operation: 'set', value: pageOrigin });
	fullHdrs.push({ header: 'Sec-Fetch-Site', operation: 'set', value: 'same-origin' });
	fullHdrs.push({ header: 'Sec-Fetch-Mode', operation: 'set', value: 'no-cors' });
	fullHdrs.push({ header: 'Sec-Fetch-Dest', operation: 'set', value: 'video' });
	// The <video> element's Accept — a fetch() sends "*/*" instead. An
	// anti-bot shield (Bunny Shield) may treat the missing media Accept
	// as a scraper tell; closing this gap costs nothing.
	fullHdrs.push({ header: 'Accept', operation: 'set', value: 'video/*,video/x-msvideo,video/x-m4v,video/mp4,video/webm,*/*;q=0.9' });
	// The minimal rule — the pre-existing behaviour. Tried ONLY if the full
	// rule is rejected, so one header DNR refuses to override can never
	// regress us back to zero injection.
	const minHdrs = [{ header: 'Referer', operation: 'set', value: pageRef }];
	const condition = {
		// The exact url only — never a broad origin match.
		regexFilter: '^' + String(url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
		resourceTypes: ['xmlhttprequest', 'other', 'media'],
	};
	// The page's cookies for this url. A Cloudflare-gated site gates on the
	// cf_clearance / session cookie too — and a CROSS-SITE extension fetch
	// does not carry a SameSite cookie even with credentials:'include', while
	// the page's same-site <video> does. chrome.cookies can read the HttpOnly
	// clearance cookie; injecting it as a Cookie header is the only way to
	// carry it. Tried FIRST; if DNR refuses the Cookie header (or the value
	// is too long) the chain falls back to the header-only rule, then to
	// Referer-only — so a refusal can never regress injection to zero.
	const cookies = await cookiesForUrl(url);
	const cookieHeader = cookies.length ? cookies.map(c => `${c.name}=${c.value}`).join('; ') : '';
	if (cookies.length) {
		console.log(`[video-dl bg] referer-rule fetch: injecting ${cookies.length} cookie(s): ${cookies.map(c => c.name).join(', ')}`);
	} else {
		console.log('[video-dl bg] referer-rule fetch: no cookies to inject (no cookies permission, or none for this url)');
	}
	const attempts = [];
	if (cookieHeader) attempts.push({ hdrs: [...fullHdrs, { header: 'Cookie', operation: 'set', value: cookieHeader }], label: 'full + cookie' });
	attempts.push({ hdrs: fullHdrs, label: 'full' });
	attempts.push({ hdrs: minHdrs, label: 'referer-only' });
	for (const attempt of attempts) {
		try {
			await chrome.declarativeNetRequest.updateSessionRules({
				addRules: [{ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders: attempt.hdrs }, condition }],
			});
			installed = true;
			console.log(`[video-dl bg] referer rule installed (${attempt.label})`);
			break;
		} catch (e) {
			console.warn(`[video-dl bg] referer rule install failed (${attempt.label}) — trying the next:`, (e && e.message) || e);
		}
	}
	try {
		// credentials: 'include' — the retry must carry the page's COOKIES
		// alongside the DNR-injected Referer. A server that gates on BOTH
		// (e.g. cums.net: Referer + session cookie) would still 403 a
		// cookie-less retry. The first attempt (backgroundFetchOnce) sends
		// cookies but no Referer; this retry sends the Referer (via DNR)
		// and now ALSO the cookies — the only call that has both.
		const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
		console.log(`[video-dl bg] referer-rule fetch returned HTTP ${res.status} for ${url}${res.redirected ? ` (redirected to ${res.url})` : ''}`);
		// Read the body HERE (it can be consumed only once) and hand the
		// challenge detection back to the caller — a body-only shield
		// (Bunny Shield, no cf-mitigated header) is invisible to the
		// header-only check the caller can still do.
		let challenge = null;
		if (!res.ok) challenge = await logRefusalDiagnostics(res, `referer-rule fetch for ${url}`, true);
		return { res, challenge };
	} finally {
		if (installed) {
			try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }); } catch { /* session rules die with the browser anyway */ }
		}
	}
}

/** A per-download REFERER-GATE helper for the stream paths (manifest
    text + segment walk). The first refused (401/403) fetch calls
    ensure(url): it installs ONE DNR session rule scoped to the url's
    ORIGIN (regex-anchored) — every later fetch to that origin (the
    manifest retry, all the segments) then carries the page's Referer
    for free, no per-URL rule churn (a 1000-segment gated walk would
    otherwise install and remove a thousand rules). dispose() removes
    them all when the walk settles. A rule that leaks (the worker dying
    between install and dispose) is harmless: it only re-adds the same
    page Referer to that one origin, and session rules die with the
    browser. Returns null when there is nothing to gate (no pageRef /
    no DNR) — callers treat null as "plain fetch, as today". */
function makeRefererGate(pageRef) {
	if (!pageRef || !dnrAvailable()) return null;
	const rules = new Map(); // origin -> rule id
	// Derive the page's ORIGIN from the pageRef for the Origin header.
	let pageOrigin = '';
	try { pageOrigin = new URL(pageRef).origin; } catch { /* fall through */ }
	// Build the header set once (shared by all rules this gate installs):
	// the same fingerprint set fetchWithPageReferer injects — Referer +
	// Origin + Sec-Fetch-Site + the media-request Sec-Fetch-Mode/Dest.
	// A strict CDN checks these; injecting only the Referer leaves the
	// extension's chrome-extension:// Origin and cors/empty fetch mode
	// visible and the server refuses (the cums.net field case).
	const gateFullHdrs = [{ header: 'Referer', operation: 'set', value: pageRef }];
	if (pageOrigin) gateFullHdrs.push({ header: 'Origin', operation: 'set', value: pageOrigin });
	gateFullHdrs.push({ header: 'Sec-Fetch-Site', operation: 'set', value: 'same-origin' });
	gateFullHdrs.push({ header: 'Sec-Fetch-Mode', operation: 'set', value: 'no-cors' });
	gateFullHdrs.push({ header: 'Sec-Fetch-Dest', operation: 'set', value: 'video' });
	// The <video> element's Accept (see fetchWithPageReferer).
	gateFullHdrs.push({ header: 'Accept', operation: 'set', value: 'video/*,video/x-msvideo,video/x-m4v,video/mp4,video/webm,*/*;q=0.9' });
	// The minimal rule — the pre-existing behaviour, tried ONLY if the full
	// header set is rejected so one header DNR refuses can never regress the
	// gate back to zero injection.
	const gateMinHdrs = [{ header: 'Referer', operation: 'set', value: pageRef }];
	return {
		pageRef,
		/** Make sure the Referer rule for url's origin is installed.
		    Resolves true when url is covered (a rule is in place). */
		async ensure(url) {
			let origin;
			try { origin = new URL(url).origin; } catch { return false; }
			if (!origin || origin === 'null') return false;
			if (rules.has(origin)) return true;
			const id = await nextDnrRuleId();
			const condition = {
				// The url's origin only — never a broader match.
				regexFilter: '^' + origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/',
				resourceTypes: ['xmlhttprequest', 'other', 'media'],
			};
			for (const requestHeaders of [gateFullHdrs, gateMinHdrs]) {
				try {
					await chrome.declarativeNetRequest.updateSessionRules({
						addRules: [{ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders }, condition }],
					});
					rules.set(origin, id);
					console.log(`[video-dl bg] referer-gate: installed a Referer rule for ${origin} (${pageRef})`);
					if (requestHeaders !== gateFullHdrs) console.warn('[video-dl bg] referer-gate fell back to Referer-only (the full header set was rejected)');
					return true;
				} catch (e) {
					console.warn('[video-dl bg] referer rule install failed — plain fetch:', (e && e.message) || e);
				}
			}
			return false;
		},
		async dispose() {
			const ids = Array.from(rules.values());
			rules.clear();
			if (!ids.length) return;
			try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }); } catch { /* session rules die with the browser anyway */ }
		},
	};
}

async function backgroundFetchOnce(url, filename, report, audioOnly, alsoAudio, videoId, cancelFlag, tags, ctx, pageRef) {
	console.log(`[video-dl bg] background fetch started: "${url}" -> "${filename}"${audioOnly ? ' (audio only)' : ''}${alsoAudio ? ' (video + audio)' : ''}`);
	const canceled = () => new Error(ERR_CANCELED);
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
	// A server refusal on a REFERER-gated CDN: the page's own identity
	// passes where the extension's does not. Retry once with the page's
	// Referer injected via a temporary DNR rule (see fetchWithPageReferer)
	// — without this a gated direct-url download has no path left: the
	// browser direct download 403s (no Referer, and DNR cannot help its
	// requests), and the page-context fetch is CORS-blocked on CDNs that
	// send no Access-Control-Allow-Origin (the field case). 401/403 only:
	// a cancel or a network error is never "re-sent with a Referer".
	if (res.redirected) console.log(`[video-dl bg] background fetch redirected: ${url} -> ${res.url}`);
	let retriedWithRule = false;
	let ruleChallenge = null;
	if ((res.status === 403 || res.status === 401) && pageRef && dnrAvailable()) {
		console.log(`[video-dl bg] background fetch refused (HTTP ${res.status}) — retrying with the page's Referer (${pageRef}) via a temporary DNR rule`);
		await logRefusalDiagnostics(res, 'plain background fetch', false);
		try { if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => { }); } catch { /* nothing to cancel */ }
		const ruleResult = await fetchWithPageReferer(url, pageRef, signal);
		res = ruleResult.res;
		ruleChallenge = ruleResult.challenge || null;
		retriedWithRule = true;
	}
	if (!res.ok) {
		// DIAGNOSTIC: the final refusal — status text + gate-identifying
		// headers + any redirect. Without this the only clue in the log was
		// the caller's generic "Fetch failed: HTTP n". Skipped when the DNR
		// retry already logged this very response (fetchWithPageReferer).
		let challenge = retriedWithRule ? ruleChallenge : null;
		if (!challenge && cloudflareChallengeFromHeaders(res)) challenge = 'cloudflare';
		if (!retriedWithRule && !challenge && (res.status === 403 || res.status === 401)) {
			challenge = await logRefusalDiagnostics(res, `background fetch for ${url}`, true);
		}
		// An INTERACTIVE browser check (Cloudflare's "Just a moment..." or
		// Bunny Shield's "Establishing a secure connection ..."): a fetch()
		// cannot execute the challenge's JavaScript, so NO retry
		// (Referer/Origin/cookie injection) will ever pass it. Raise the
		// plain-language code instead of a bare "Fetch failed: HTTP 403" the
		// user cannot act on. A plain 403 from a non-Cloudflare server
		// carries no cf-mitigated header and no challenge body, so it is
		// unaffected — it keeps the generic error and the strategy fallbacks.
		if (challenge === 'cloudflare') {
			console.warn(`[video-dl bg] Cloudflare INTERACTIVE challenge on ${url} — no header/cookie retry can satisfy it; surfacing errCloudflareChallenge instead of a bare HTTP ${res.status}`);
			throw new Error(ERR_CLOUDFLARE_CHALLENGE);
		}
		if (challenge === 'shield') {
			console.warn(`[video-dl bg] Bunny Shield INTERACTIVE challenge on ${url} — no header/cookie retry can satisfy it; surfacing errShieldChallenge instead of a bare HTTP ${res.status}`);
			throw new Error(ERR_SHIELD_CHALLENGE);
		}
		throw new Error(T('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
	}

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
	parts.length = 0; // the blob owns the bytes now — free the part references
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
/** Liveness of the offscreen document, as confirmed by a successful ping or
    message round trip. false = unconfirmed (first use after a worker start)
    or known-dead: the next offscreenMessage probes — and, when dead, has
    ensureOffscreen re-create the document — before its real message goes.
    true = a round trip succeeded, so bulk shipments skip the per-message
    probe entirely. */
let offscreenAlive = false;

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

/** One runtime message to the extension, with a timeout. Rejects on a
    timeout, a lastError (e.g. "Receiving end does not exist" when the
    document is gone) or a synchronous throw. */
function osSend(m, ms) {
	return new Promise((resolve, reject) => {
		const to = setTimeout(() => reject(new Error(T('errOffscreenTimeout', 'The offscreen helper timed out.'))), ms);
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
}

/** True when an error means "the receiving end is GONE" (Chrome discarded
    or closed the offscreen document), as opposed to "busy or slow" (a
    timeout — the document may answer later messages fine). */
const OFFSCREEN_DEAD_RE = /receiving end does not exist|could not establish connection|message port closed/i;

/** The document died: forget the confirmation so the next ensureOffscreen
    re-creates it. State that lived INSIDE the old document (a partially
    shipped blob, decoded channels) is gone with it — an operation in
    flight fails cleanly and its caller falls back; later operations get
    the fresh document. */
function markOffscreenDead() {
	offscreenAlive = false;
	offscreenReadyPromise = null;
}

/** Probe until the document's listener answers (it may still be loading
    when createDocument resolves). Sets offscreenAlive on success. */
async function pingOffscreen() {
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
		try {
			await osSend({ type: 'offscreenPing' }, 2000);
			offscreenAlive = true;
			return true;
		} catch {
			await new Promise((r) => setTimeout(r, 250));
		}
	}
	return false;
}

/** Send a message to the offscreen document and wait for its response.
    Returns the response, or null when the document is unavailable (the
    caller falls back to the worker's own APIs). The probe runs only while
    liveness is unconfirmed — first use after a worker start, or after a
    death — so a bulk shipment pays for ONE ping, not one per message. A
    dead-document error re-creates the document and retries ONCE; a timeout
    (a busy document) is reported as before and does NOT trigger recovery. */
async function offscreenMessage(msg, timeoutMs) {
	if (!(await ensureOffscreen())) return null;

	// Wait for the receiving end to be up when unconfirmed (listener
	// registration after createDocument, or re-creation after a death).
	if (!offscreenAlive && !(await pingOffscreen())) return null;

	try {
		const r = await osSend(msg, timeoutMs || 30000);
		offscreenAlive = true; // any successful round trip confirms liveness
		return r;
	} catch (e) {
		if (!OFFSCREEN_DEAD_RE.test(String((e && e.message) || e))) {
			console.warn('[video-dl bg] offscreen message failed:', (e && e.message) || e);
			return null;
		}
		// The document is gone: re-create it and retry ONCE.
		console.warn('[video-dl bg] offscreen document died — re-creating it');
		markOffscreenDead();
		try {
			if (!(await ensureOffscreen())) return null;
			if (!(await pingOffscreen())) return null;
			const r = await osSend(msg, timeoutMs || 30000);
			offscreenAlive = true;
			return r;
		} catch (e2) {
			console.warn('[video-dl bg] offscreen retry failed:', (e2 && e2.message) || e2);
			return null;
		}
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
		throw new Error(T('errOffscreenUnavailable', 'The offscreen helper is not available.'));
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

/* ---------------- MPEG-TS -> MP4 remux (Mediabunny) ----------------
   An assembled MPEG-TS stream (an HLS save) used to land on disk as a
   raw .ts: playable, but not the container most tools prefer — and its
   audio track could never be decoded for an audio-only save
   (decodeAudioData does not parse MPEG-TS). The remux turns those
   saves into MP4 with Mediabunny (vendor/mediabunny.js, loaded in the
   offscreen document): its Conversion COPIES the H.264/HEVC/AAC/MP3
   packets losslessly when they map into MP4 and TRANSCODES via WebCodecs
   when they do not (e.g. MPEG-2 video) — the hybrid the feature is
   built on. A remux that is unavailable or fails is NEVER fatal: the
   helper returns null and the caller saves the raw .ts exactly as
   before — the download is never lost.

   Where the MP4 bytes live depends on the save mode:
     - a plain video save: the MP4 is BORN in the offscreen document
       (its object URL rides out as `premade`; saveBlob saves that URL
       and revokes the blob when the save settles) — the worker never
       holds the bytes;
     - an audio save (audioOnly / alsoAudio): the worker PULLS the MP4
       back (32 MiB base64 parts, the osDecodePart pattern) so
       decodeAudioTrack can ship it for the decode, and frees the
       document's copy — the worker's is authoritative from then on. */

/** True when `blob`/`filename` describe an MPEG-TS stream: the stream's
    mime (video/mp2t, case-insensitive — servers spell it both ways) or a
    .ts filename. The same two signals the stream paths' TS-name rule
    uses, so whatever would have been named .ts is the one remuxed. A
    false positive (a non-TS file with a .ts name) fails the remux
    cleanly — Mediabunny refuses unrecognizable input — and the raw file
    saves as before. */
function isMpegTs(blob, filename) {
	const mime = (blob && typeof blob.type === 'string') ? blob.type.toLowerCase() : '';
	return mime === 'video/mp2t' || /\.ts$/i.test(String(filename || ''));
}

/** Pull a registered offscreen blob's bytes back into the worker as a
    Blob, in 32 MiB base64 parts (the osDecodePart pattern — a base64
    string always survives the messaging boundary; 42.7 MiB of base64
    stays under the 64 MiB runtime-message cap). */
const OFFSCREEN_PULL_PART_BYTES = 32 * 1024 * 1024;
async function pullOffscreenBlob(blobId, size, mime) {
	const total = Math.max(0, Number(size) || 0);
	const partCount = Math.ceil(total / OFFSCREEN_PULL_PART_BYTES);
	const parts = [];
	for (let p = 0; p < partCount; p++) {
		const r = await offscreenMessage({ type: 'osGetBlobPart', blobId, part: p }, 60000);
		if (!r || !r.ok) {
			throw new Error((r && r.error) || 'The offscreen helper lost the blob.');
		}
		const u8 = base64ToBytes(r.b64 || '');
		if (u8.length) parts.push(u8);
	}
	let merged = 0;
	for (const u8 of parts) merged += u8.length;
	const out = new Uint8Array(merged);
	let o = 0;
	for (const u8 of parts) { out.set(u8, o); o += u8.length; }
	parts.length = 0; // free the part references — the blob owns the bytes
	return new Blob([out], { type: mime || '' });
}

/** Remux an assembled MPEG-TS blob to MP4 (see the section above).
    Returns null when the input is not TS, or the remux is unavailable /
    fails (the caller saves the raw .ts). Otherwise:
      { blob, premade, filename }
    - `blob`: the MP4 as a worker-side Blob when `needBytes` (the audio
      modes decode it), null for a plain video save (the offscreen holds
      it);
    - `premade`: { url, blobId } — the offscreen's object URL for the
      MP4 (saveBlob saves it and revokes it when the save settles), or
      null when `needBytes` (the worker's pulled copy replaces it);
    - `filename`: the name with its extension swapped to .mp4. */
async function remuxTsToMp4(blob, filename, needBytes) {
	if (!isMpegTs(blob, filename)) return null;
	if (!offscreenSupported()) return null; // no document, no remux
	const newFilename = NAMING.swapExtension(filename, 'mp4', 'video');
	let tsBlobId = null;
	let mp4BlobId = null;
	try {
		tsBlobId = await shipBlobToOffscreen(blob);
		const res = await offscreenMessage({ type: 'osRemux', blobId: tsBlobId }, 600000);
		if (!res || !res.ok || !res.blobId || !res.url) {
			throw new Error((res && res.error) || 'The remux did not produce an MP4.');
		}
		mp4BlobId = res.blobId;
		console.log(`[video-dl bg] TS remuxed to MP4: ${res.size} bytes -> "${newFilename}"`);
		if (needBytes) {
			// The audio modes need the MP4's bytes in the worker: pull
			// them back, then free the document's copy — the worker's is
			// authoritative from here on.
			const workerBlob = await pullOffscreenBlob(mp4BlobId, res.size, 'video/mp4');
			offscreenMessage({ type: 'osRevoke', blobId: mp4BlobId }, 5000).catch(() => { });
			return { blob: workerBlob, premade: null, filename: newFilename };
		}
		return { blob: null, premade: { url: res.url, blobId: mp4BlobId }, filename: newFilename };
	} catch (e) {
		// Never lose the download: free whatever the document kept and
		// let the caller save the raw .ts.
		if (mp4BlobId != null) offscreenMessage({ type: 'osRevoke', blobId: mp4BlobId }, 5000).catch(() => { });
		else if (tsBlobId != null) offscreenMessage({ type: 'osRevoke', blobId: tsBlobId }, 5000).catch(() => { });
		console.warn('[video-dl bg] TS remux unavailable — saving the raw .ts:', (e && e.message) || e);
		return null;
	}
}

/* ---------------- multi-track capture merge ----------------
   A capture of SEPARATE video+audio SourceBuffers is two fMP4 tracks
   interleaved into one byte stream — malformed (the "13-hour file"
   report: a wrong duration, playback that stops early). The content
   script reconstructs the clean per-track fMP4s from its slice log and
   ships their bytes (the merge message handlers above). Here each track
   is assembled into a blob, the tracks are merged in the offscreen
   (Mediabunny — an encoded-packet copy, lossless, the same principle as
   the TS remux), and the single valid multi-track MP4 is saved through
   the normal funnel. Returns null when the merge is unavailable/fails —
   the content script then saves the raw interleaved capture (today's
   behavior: the download is never lost). */
const mergeSessions = new Map();
async function mergeTracksAndSave(s) {
	const p = s.params;
	const trackBlobs = [];
	for (const t of s.tracks.values()) {
		let size = 0;
		for (const u8 of t.parts) size += u8.length;
		const buf = new Uint8Array(size);
		let o = 0;
		for (const u8 of t.parts) { buf.set(u8, o); o += u8.length; }
		t.parts.length = 0;
		trackBlobs.push(new Blob([buf], { type: p.mime }));
	}
	if (trackBlobs.length < 2) return null;
	if (!offscreenSupported()) {
		console.warn('[video-dl bg] multi-track merge: the offscreen document is unavailable — the raw capture will save');
		return null;
	}
	let mergedBlobId = null;
	try {
		const blobIds = [];
		for (const b of trackBlobs) blobIds.push(await shipBlobToOffscreen(b));
		const res = await offscreenMessage({ type: 'osMergeTracks', blobIds }, 600000);
		if (!res || !res.ok || !res.blobId || !res.url) {
			throw new Error((res && res.error) || 'The merge did not produce an MP4.');
		}
		mergedBlobId = res.blobId;
		console.log(`[video-dl bg] multi-track merge produced ${res.size} bytes — pulling back to save`);
		// saveMediaBlob takes a worker-side blob; the merged file is MP4
		// (its own TS remux is a no-op). Pull the bytes back, free the
		// document's copy.
		const mergedBlob = await pullOffscreenBlob(mergedBlobId, res.size, 'video/mp4');
		offscreenMessage({ type: 'osRevoke', blobId: mergedBlobId }, 5000).catch(() => { });
		mergedBlobId = null;
		const filename = NAMING.swapExtension(p.filename, 'mp4', 'video');
		const ctx = { videoId: p.videoId, frameId: p.frameId, tabId: p.tabId, kind: 'video' };
		return await saveMediaBlob(mergedBlob, filename, p.audioOnly, p.videoId,
			{ title: p.title, artist: p.host }, p.alsoAudio, ctx);
	} catch (e) {
		console.warn('[video-dl bg] multi-track merge failed — the raw capture will save:', (e && e.message) || e);
		return null;
	} finally {
		if (mergedBlobId != null) offscreenMessage({ type: 'osRevoke', blobId: mergedBlobId }, 5000).catch(() => { });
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
async function saveBlob(blob, filename, videoId, ctx, premade) {
	const c = ctx || {};
	let dlId = null; // the browser download id (identity-guarded cleanup below)
	// Object URLs are document-scoped: a real MV3 worker does not have
	// URL.createObjectURL. The bytes are shipped to the offscreen
	// document (base64 chunks — binary types do not survive extension
	// messaging) and the object URL is created there. The worker-own
	// call is the fallback for non-Chrome environments that have it.
	// `premade` ({ url, blobId }) skips the resolution entirely: the object
	// URL already exists because the offscreen document produced the bytes
	// (the TS -> MP4 remux holds the MP4 blob and its URL there). The save
	// funnel below is identical either way — it saves the URL and revokes the
	// offscreen blob when it settles.
	let objectUrl = null;
	let offscreenBlobId = null;
	if (premade && premade.url) {
		objectUrl = premade.url;
		offscreenBlobId = premade.blobId != null ? premade.blobId : null;
	} else if (offscreenSupported()) {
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
		throw new Error(T('errObjectUrlUnavailable', 'Object URLs are not available in this browser (blob saves need the offscreen helper).'));
	}
	console.log(`[video-dl bg] saving blob as "${filename}" (${blob && blob.size != null ? blob.size : '?'} bytes, objectUrl ${offscreenBlobId != null ? 'via offscreen document' : 'in worker'})`);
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
		dlId = id;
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
		if (state === 'canceled') throw new Error(ERR_CANCELED);
		if (state !== 'timeout') {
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
		} else {
			// The wait gave up but the browser is STILL writing the file:
			// do not claim a completion that has not happened — follow the
			// REAL settlement and fire the notice / sound when the save
			// actually finishes. A late cancel stays quiet (notifyDownload
			// filters deliberate stops).
			watchTerminalState(id, (final) => {
				console.log(`[video-dl bg] timed-out save of "${filename}" settled later: state=${final}`);
				if (final === 'complete') {
					notifyDownload(filename, true, null, videoId, id);
					if ((c.kind || 'video') !== 'file') {
						const vid = videoId != null ? videoId : (c.videoId != null ? c.videoId : null);
						playCompletionSound(vid).catch(() => { });
					}
				} else if (final === 'interrupted') {
					chrome.downloads.search({ id }).then((list) => {
						const d = (list || []).find((x) => x.id === id);
						notifyDownload(filename, false, (d && d.error) || 'The download was interrupted.', videoId);
					}).catch(() => {
						notifyDownload(filename, false, 'The download was interrupted.', videoId);
					});
				}
			});
		}
		return { ok: true, state };
	} catch (e) {
		// A failed save is FINAL (the bytes were already in hand) — the
		// content script's backstop dedups against this notice.
		notifyDownload(filename, false, errMsg(e), videoId);
		return { ok: false, error: errMsg(e) };
	} finally {
		if (videoId != null) deleteIfCurrent(browserDlByVideo, videoId, dlId);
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

/* The extension-swap names (audio-only .wav/.mp3, HLS .ts) come from
   shared/naming.js — NAMING.swapExtension, aliased in bg-core.js: one
   implementation, the same rules the popup and the content script apply. */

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
			throw new Error(T('errNoAudioTrack', 'Could not extract audio from this video (no decodable audio track?): $1',
				(meta && meta.error) || T('errOffscreenUnavailable', 'The offscreen helper is not available.')));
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
		throw new Error(T('errAudioUnsupported', 'Audio extraction is not supported in this browser.'));
	}
	try {
		const audio = await ctx.decodeAudioData(arrayBuffer);
		const durSec = (typeof audio.duration === 'number') ? audio.duration : (audio.length / audio.sampleRate);
		console.log(`[video-dl bg] audio track decoded: ${durSec.toFixed(1)} s, ${audio.numberOfChannels} channel(s), ${audio.sampleRate} Hz`);
		return audio;
	} catch (e) {
		console.warn('[video-dl bg] audio decode failed:', (e && e.message) || e);
		throw new Error(T('errNoAudioTrack', 'Could not extract audio from this video (no decodable audio track?): $1',
			(e && e.message) || e));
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
	if (!Cls) throw new Error(T('errMp3EncoderMissing', 'The MP3 encoder is not available in this browser build.'));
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
		throw new Error(T('errMp3Empty', 'MP3 encoding produced no data.'));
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
    format (WAV by default, MP3 / Opus when the settings page says so),
    with ID3 tags on an MP3 when they were provided. Returns the encoded
    audio Blob; the caller picks the extension (see audioExtFor).

    WAV and MP3 are encoded HERE (pure JS: the WAV writer, lamejs) — the
    worker decodes the track and encodes it. Opus is the exception: its
    encoder is WebCodecs AudioEncoder, which a real MV3 service worker
    does NOT have, so the offscreen document encodes it (osEncodeOpus)
    and the worker pulls the WebM bytes back (see encodeOpusWebmBlob). */
async function encodeAudioBlob(blob, tags) {
	const s = await getSettings();
	if (s.audioFormat === 'opus') {
		return encodeOpusWebmBlob(blob, Number(s.mp3Bitrate) || 192);
	}
	const audio = await decodeAudioTrack(blob);
	if (s.audioFormat === 'mp3') {
		const bitrate = Number(s.mp3Bitrate) || 192;
		return withId3Tags(encodeMp3(audio, bitrate), tags);
	}
	return encodeWav(audio);
}

/** Encode a media blob's audio track as Opus in a WebM container. The
    Opus encoder (WebCodecs AudioEncoder) is document-scoped, so the
    offscreen document does the decode + encode (osEncodeOpus); the worker
    ships the SOURCE blob there, pulls the compressed WebM back, and frees
    the document's copy. Returns the WebM Blob (type audio/webm). */
async function encodeOpusWebmBlob(blob, bitrateKbps) {
	if (!offscreenSupported()) {
		throw new Error(T('errOffscreenUnavailable', 'The offscreen helper is not available.'));
	}
	const srcBlobId = await shipBlobToOffscreen(blob);
	let webmBlobId = null;
	try {
		const res = await offscreenMessage(
			{ type: 'osEncodeOpus', blobId: srcBlobId, bitrate: (bitrateKbps || 0) * 1000 }, 300000);
		if (!res || !res.ok || !res.blobId) {
			throw new Error((res && res.error) || T('errEncodeFailed', 'The audio encode failed.'));
		}
		webmBlobId = res.blobId;
		console.log(`[video-dl bg] Opus encoded (WebM): ${res.size} bytes`);
		// Pull the compressed WebM back into the worker (the save funnel
		// takes a Blob), then free the document's copy.
		const webm = await pullOffscreenBlob(webmBlobId, res.size, 'audio/webm');
		offscreenMessage({ type: 'osRevoke', blobId: webmBlobId }, 5000).catch(() => { });
		return webm;
	} catch (e) {
		if (webmBlobId != null) offscreenMessage({ type: 'osRevoke', blobId: webmBlobId }, 5000).catch(() => { });
		throw e;
	}
}

/** The extension `encodeAudioBlob` will produce, from the settings. The
    mapping lives in shared/naming.js (audioExtensionFor) — the one source
    of truth, so the worker, the content script and the popup can never
    drift on what an "opus" save is called (.webm, not .opus). */
async function audioExtFor() {
	const s = await getSettings();
	return NAMING.audioExtensionFor(s.audioFormat);
}

/** Save the video first (primary), then decode + save a separate audio
    file from the same bytes ("also save audio" mode). If the audio
    decode fails, the video still counts as saved: the result carries
    `audioError` so the popup can surface it. `premade` (optional) is
    the TS->MP4 remux's offscreen object URL for the video save (see
    remuxTsToMp4); it is used only there — the audio decode works from
    the worker-side blob either way. */
async function saveVideoAndAudio(blob, filename, videoId, tags, ctx, premade) {
	const c = ctx || {};
	const videoResult = await saveBlob(blob, filename, videoId, { ...c, kind: c.kind || 'video' }, premade);
	if (!videoResult || !videoResult.ok) {
		return { ok: false, error: (videoResult && videoResult.error) || 'The video save failed.' };
	}
	try {
		const audio = await encodeAudioBlob(blob, tags);
		await saveBlob(audio, NAMING.swapExtension(filename, await audioExtFor()), videoId, { ...c, kind: 'audio' });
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
	// An MPEG-TS input (an HLS save) is remuxed to MP4 first: lossless
	// copy when the codecs map into MP4, WebCodecs transcode when they
	// do not (see the remux section above). The audio modes need the
	// MP4's bytes in the worker (the helper pulls them back); a plain
	// video save uses the document's object URL directly. A failed or
	// unavailable remux leaves blob/filename untouched — the raw .ts
	// saves exactly as before.
	const remuxed = await remuxTsToMp4(blob, filename, audioOnly || alsoAudio);
	let premade = null;
	if (remuxed) {
		if (remuxed.blob) blob = remuxed.blob;
		premade = remuxed.premade;
		filename = remuxed.filename;
	}
	let result;
	let savedName = filename;
	if (alsoAudio) {
		result = await saveVideoAndAudio(blob, filename, videoId, tags, c, premade);
	} else if (!audioOnly) {
		result = await saveBlob(blob, filename, videoId, c, premade);
	} else {
		savedName = NAMING.swapExtension(filename, await audioExtFor());
		const audio = await encodeAudioBlob(blob, tags);
		result = await saveBlob(audio, savedName, videoId, { ...c, kind: 'audio' });
	}
	// The name that actually landed on disk (a remux swaps .ts -> .mp4) —
	// callers settle their rows / responses with it.
	if (result && result.ok) result.filename = savedName;
	return result;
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

/* ---------------- short-lived admission tokens: registry + resume ----------------
   See the registry comment in bg-core.js. These helpers keep the token-family
   registry current and implement the one mechanism that turns a token-expiry
   truncation into a complete download: when the page's player re-admits with a
   FRESH admission token (observed by the MAIN-world network hook and relayed as
   a `tokenRefresh` message), a download that failed recently for that family is
   resumed with the fresh token.

   The resume is deliberately conservative:
     - it only fires for a family whose download FAILED within the resume
       window (a stale failure is not resumed — the user moved on);
     - it is bounded per family (a retry budget), so a pathological re-admit
       loop cannot spin forever;
     - a cancel is never resumed (a deliberate stop is final);
     - the resume re-runs the SAME stream pipeline (buildStreamPlan -> fetch
       segments -> save funnel), so the save gets folder / conflict / save-as /
       audio / history / notification handling for free. */

/** Remember a stream download against its token family. Only tokenized
    manifests are tracked (a plain URL has no family — tokenFamilyKey falls
    back to the raw URL, but registerTokenFamily skips those). */
function registerTokenFamily(manifestUrl, record) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(manifestUrl == null ? '' : manifestUrl);
	if (!url) return;
	const found = JWT.findTokenInUrl(url);
	if (!found) return; // not tokenized — nothing to track
	const key = tokenFamilyKey(url);
	tokenFamilyRegistry.set(key, Object.assign({
		lastFailedAt: 0,
		resumeAttempts: 0,
		// The admission identity of the manifest's token (the claims stable
		// across rotations): lets handleTokenRefresh match an observation made
		// on a DIFFERENT URL shape (a rendition segment) to this family.
		admissionId: (typeof JWT.admissionIdentity === 'function') ? JWT.admissionIdentity(url) : null,
	}, record));
	while (tokenFamilyRegistry.size > TOKEN_FAMILY_CAP) {
		tokenFamilyRegistry.delete(tokenFamilyRegistry.keys().next().value);
	}
	const timing = JWT.tokenTiming(url);
	if (timing && typeof timing.lifetimeSec === 'number') {
		console.log(`[video-dl bg] token family tracked: ${key} — admission token lifetime ${timing.lifetimeSec}s${typeof timing.remainingSec === 'number' ? `, ${Math.round(timing.remainingSec)}s left` : ''}`);
	}
}

/** Mark a family's download as running through the CONTENT SCRIPT's OPFS
    accumulation (the tokenized page-context path). A token refresh then resumes
    it by telling the content script to CONTINUE from its recorded segment count
    (forward progress — one final file), instead of re-running the worker path
    from segment 0. */
function markTokenFamilyPageContext(manifestUrl) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(manifestUrl == null ? '' : manifestUrl);
	if (!url) return;
	if (!JWT.findTokenInUrl(url)) return;
	const entry = tokenFamilyRegistry.get(tokenFamilyKey(url));
	if (entry) entry.pageContext = true;
}

/** A user cancel arrived for a video: mark every token family it belongs to
    CANCELLED so no later token refresh resumes it (a deliberate stop is final),
    and settle the held downloadStream await so the row lands on "canceled"
    instead of hanging. The content script's OPFS accumulation is stopped
    separately (the popup also sends cancelDownload to the content script, which
    flags its fetch walk). Identity-free: the family key is derived from the
    manifest URL. */
function cancelTokenFamilyForVideo(videoId) {
	if (videoId == null) return;
	for (const [key, entry] of tokenFamilyRegistry) {
		if (entry.videoId === videoId) {
			entry.cancelled = true;
			entry.completed = true; // settle any held await as a final stop
			resolveTokenFamilyCompletion(key);
		}
	}
}

/** Mark a family's download as failed (so a token refresh within the resume
    window can complete it). Identity-free: the family key is derived from the
    manifest URL, and the registry entry is replaced on each download anyway. */
function markTokenFamilyFailed(manifestUrl) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(manifestUrl == null ? '' : manifestUrl);
	if (!url) return;
	if (!JWT.findTokenInUrl(url)) return;
	const key = tokenFamilyKey(url);
	const entry = tokenFamilyRegistry.get(key);
	if (entry) { entry.lastFailedAt = Date.now(); entry.completed = false; }
}

/** Mark a family's download as COMPLETED (a token refresh must not resume a
    download that already finished) AND settle any held await: a completed
    family has nothing left to wait for, so the downloadStream hold block
    must be released even when the completion came from a path that did not
    go through the resume itself (e.g. an orphaned walk that outlived the
    worker's resume wait and saved via the content script's saveCapture).
    Safe with no waiter — armTokenFamilyCompletion/resolveTokenFamilyCompletion
    are both no-ops when nothing is armed. */
function markTokenFamilyCompleted(manifestUrl) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(manifestUrl == null ? '' : manifestUrl);
	if (!url) return;
	if (!JWT.findTokenInUrl(url)) return;
	const key = tokenFamilyKey(url);
	const entry = tokenFamilyRegistry.get(key);
	if (entry) entry.completed = true;
	resolveTokenFamilyCompletion(key);
}

/** Mark a family's page-context walk IN FLIGHT (the downloadStream handler's
    attempt from plan walk until it settles). A token refresh that arrives
    during a walk is DEFERRED (handleTokenRefresh stores it as pendingRefresh)
    instead of dispatched to the worker restart path — a restart races the
    active walk and can save a second partial file (the field's double
    partial save). Non-tokenized URLs are ignored (no family). */
function markTokenFamilyWalking(manifestUrl, walking) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(manifestUrl == null ? '' : manifestUrl);
	if (!url) return;
	if (!JWT.findTokenInUrl(url)) return;
	const entry = tokenFamilyRegistry.get(tokenFamilyKey(url));
	if (entry) entry.walking = !!walking;
}

/** Claim a family's SAVE slot: a token family saves AT MOST ONCE — no path
    (worker fallback, token-refresh resume, re-dispatch) may land a second
    file for the same download. Returns false when the slot is already taken
    (or the family is unknown). A failed save releases the claim so a later
    resume may still try (claimTokenFamilySaveRelease). */
function claimTokenFamilySave(key) {
	const entry = tokenFamilyRegistry.get(key);
	if (!entry || entry.saveClaimed) return false;
	entry.saveClaimed = true;
	return true;
}

/** Release a family's save claim after a FAILED save (nothing landed, so the
    family may still be saved — a later resume gets its one shot back). */
function claimTokenFamilySaveRelease(key) {
	const entry = tokenFamilyRegistry.get(key);
	if (entry) entry.saveClaimed = false;
}

/** A token refresh was observed for a URL family. Decide whether to resume an
    incomplete download for it.

    The trigger is deliberately simple: a token refresh IS the signal that a
    fresh admission token exists, so any tracked family whose download has not
    completed is a resume candidate — bounded by the per-family attempt budget
    (a pathological re-admit loop cannot spin forever) and skipped for a family
    the user canceled. The resume re-runs the whole stream pipeline with the
    fresh token, so each resume gets one full token lifetime of download time;
    a site whose player re-admits every N seconds keeps the download alive for
    as long as it keeps re-admitting (up to the budget). */
function handleTokenRefresh(msg, sender) {
	if (!JWT || typeof JWT.findTokenInUrl !== 'function') return;
	const url = String(msg.url == null ? '' : msg.url);
	if (!url) return;
	const found = JWT.findTokenInUrl(url);
	if (!found) return;
	// Record the freshest token per admission identity FIRST — even an
	// observation that matches no tracked family is worth keeping: a later
	// download for the same admission starts with it (the fresh-token start
	// swap) and an in-flight walk rides it (the mid-walk 403 swap).
	const rec = noteAdmissionToken(url);
	const identity = rec && typeof JWT.admissionIdentity === 'function' ? JWT.admissionIdentity(url) : null;
	let key = tokenFamilyKey(url);
	let entry = tokenFamilyRegistry.get(key);
	// The manifest URL a resume would use: the observed one when its shape
	// matches the family, else the family's OWN manifest rebuilt with the
	// observed fresh token (a rendition segment URL is not a manifest — it
	// cannot seed a plan).
	let manifestUrl = url;
	let matchedBy = null;
	if (!entry && identity) {
		// CROSS-SHAPE family matching: the family registry is keyed per URL
		// SHAPE (tokenFamilyKey keeps the path), so observations made on the
		// site's RENDITION urls (`.../segmentN.m4s`) never matched the
		// registered MANIFEST family (`.../master.m3u8`) — yet they carry the
		// same fresh admission (the field report: the player rotated tokens
		// continuously for 20+ minutes while the family sat un-re-armed, and
		// the download hung). Match on the admission identity instead.
		for (const [k, e] of tokenFamilyRegistry) {
			if (e && e.admissionId && e.admissionId === identity) {
				entry = e;
				key = k;
				matchedBy = 'admission identity';
				manifestUrl = (typeof JWT.swapTokenInUrl === 'function' && e.manifestUrl)
					? JWT.swapTokenInUrl(String(e.manifestUrl), found.token)
					: String(e.manifestUrl || url);
				break;
			}
		}
	}
	// Log dedupe: the hook relays one observation per distinct URL shape, so a
	// rendition-heavy site reports EVERY segment (the field log was 700 lines
	// of these drowning its 8 signal lines). Log once per identity+exp — the
	// rotation rate, not the request rate.
	const sig = (identity || key) + ':' + String(found.exp);
	const firstForSig = noteRefreshLogSig(sig);
	const timing = JWT.tokenTiming(url);
	const timingNote = timing && typeof timing.lifetimeSec === 'number' ? ` lifetime=${timing.lifetimeSec}s` : '';
	if (firstForSig) {
		if (entry) {
			console.log(`[video-dl bg] token refresh observed: ${key}${matchedBy ? ` (matched via ${matchedBy}; observed on ${tokenFamilyKey(url)})` : ''} — exp=${msg.exp}${msg.isFirst ? ' (first sighting)' : ''}${timingNote}`);
		} else {
			console.log(`[video-dl bg] token refresh observed (no tracked family${identity ? ' for this admission' : ''} — recorded in the admission ledger): ${key} — exp=${msg.exp}${timingNote}`);
		}
	}
	if (!entry) return; // nothing was downloaded for this family — nothing to resume
	if (entry.completed) {
		if (firstForSig) console.log(`[video-dl bg] token refresh for ${key}: the download already finished — nothing to resume`);
		return;
	}
	if (entry.cancelled) {
		if (firstForSig) console.log(`[video-dl bg] token refresh for ${key}: the download was canceled — a deliberate stop is final`);
		return;
	}
	if ((entry.resumeAttempts || 0) >= TOKEN_RESUME_MAX_ATTEMPTS) {
		if (firstForSig) console.log(`[video-dl bg] token refresh resume skipped: ${key} reached the attempt budget (${TOKEN_RESUME_MAX_ATTEMPTS})`);
		return;
	}
	// A refresh that arrives WHILE the downloadStream handler's page-context
	// attempt is still in flight is DEFERRED, never dispatched: the worker
	// restart path would race the active walk (two walks, two saves — the
	// field's double partial save), and a resume against the still-active
	// accumulation answers 'walking' and loses the fresh token. Store the
	// freshest manifest URL on the entry (a superseded one is dropped) and
	// consume it in the paused branch, where pageContext is marked and the
	// hold is armed.
	if (entry.walking) {
		// A walk is in flight (the page-context walk OR a worker resume walk —
		// both mark it): DEFER, never dispatch a second concurrent walk. The
		// freshest manifest URL is parked on the entry and consumed when the
		// walk settles (the paused branch for the page-context walk, the
		// finally of resumeTokenFamilyDownload for the worker one).
		entry.pendingRefresh = manifestUrl;
		if (firstForSig) {
			console.log(`[video-dl bg] token refresh DEFERRED for ${key} (a walk is in flight) — the freshest token rides the settling walk's resume`);
		}
		return;
	}
	entry.resumeAttempts = (entry.resumeAttempts || 0) + 1;
	entry.lastFailedAt = Date.now();
	console.log(`[video-dl bg] token refresh resume: retrying "${entry.filename}" for ${key} with a fresh token (attempt ${entry.resumeAttempts}/${TOKEN_RESUME_MAX_ATTEMPTS})`);
	// A page-context family resumes through the CONTENT SCRIPT's OPFS
	// accumulation: the worker rebuilds the segment plan with the fresh token
	// and tells the content script to CONTINUE from its recorded segment count
	// — forward progress across token lifetimes, so the download lands as ONE
	// file. Any other family resumes through the worker path (re-run from
	// segment 0 — the rare case, no page to re-admit from).
	if (entry.pageContext) {
		resumeTokenFamilyAccum(key, entry, manifestUrl).catch((e) => {
			console.warn(`[video-dl bg] token refresh resume (accumulation) failed for ${key}:`, (e && e.message) || e);
		});
		return;
	}
	// Resume in the background: re-run the stream pipeline with the fresh
	// manifest URL. The save funnel (folder, conflict, save-as, audio,
	// history, notification, sound) is the background's, unchanged. The
	// popup's row is settled by the normal state push (pushDownloadState)
	// when the resume finishes — a closed popup reads the pushed state on
	// its next open.
	resumeTokenFamilyDownload(key, entry, manifestUrl).catch((e) => {
		console.warn(`[video-dl bg] token refresh resume failed for ${key}:`, (e && e.message) || e);
	});
}

/** Dedupe gate for the token-refresh logs: true the FIRST time a signature is
    seen (the signature is identity-or-key + the token's exp — the rotation
    rate, not the request rate). Bounded like the other registries. */
const refreshLogSigs = new Set();
function noteRefreshLogSig(sig) {
	if (refreshLogSigs.has(sig)) return false;
	refreshLogSigs.add(sig);
	while (refreshLogSigs.size > 256) {
		refreshLogSigs.delete(refreshLogSigs.values().next().value);
	}
	return true;
}

/** Resume a tokenized page-context accumulation with a fresh admission token.
    The worker rebuilds the segment plan from the fresh manifest URL (its text
    fetched through the PAGE's context, so a hotlink gate passes), then tells the
    content script to CONTINUE its OPFS accumulation from the recorded segment
    count. This is the forward-progress path: each resume adds the segments the
    previous token lifetime could not fetch, so a download that outlives its
    token lands as ONE complete file.

    When the accumulation completes, the content script seals + saves it (through
    the background's save funnel) and the family is marked completed; the
    downloadStream handler's held await is resolved so the popup's row settles. */
async function resumeTokenFamilyAccum(key, entry, freshManifestUrl) {
	const manifestUrl = String(freshManifestUrl || entry.manifestUrl || '');
	const tabId = entry.tabId != null ? entry.tabId : null;
	const frameId = (typeof entry.frameId === 'number') ? entry.frameId : 0;
	if (!pageReachable(tabId)) {
		// The page is gone: the accumulation cannot continue here. Fall back to
		// the worker path (restart from segment 0) so the download still has a
		// chance — the rare case, but never lose the download.
		console.warn(`[video-dl bg] token refresh resume: page unreachable for ${key} — falling back to the worker path`);
		return resumeTokenFamilyDownload(key, entry, manifestUrl);
	}
	const cancelFlag = makeCancelFlag();
	if (entry.videoId != null) bgFetchByVideo.set(entry.videoId, cancelFlag);
	try {
		// Rebuild the segment plan with the fresh token. The manifest text is
		// fetched through the PAGE's context (its identity passes a hotlink
		// gate); the plan's segment URLs inherit the fresh token from the path.
		const fetchText = async (u) => {
			if (cancelFlag.cancelled) throw new Error(ERR_CANCELED);
			const r = await fetchManifestTextViaPage(tabId, frameId, u);
			if (!r || !r.ok || typeof r.text !== 'string') {
				throw new Error((r && r.error) || 'The page could not fetch the manifest');
			}
			return r.text;
		};
		const { segments, total } = await buildStreamPlan({
			manifestUrl,
			variantWanted: entry.variant,
			fetchText,
		});
		console.log(`[video-dl bg] token refresh resume (accumulation): "${manifestUrl}" -> ${segments.length} segment(s) -> "${entry.filename}"`);
		// Tell the content script to continue its accumulation. It appends from
		// the recorded segment count and saves when complete.
		const result = await new Promise((resolve) => {
			let done = false;
			const finish = (r) => { if (!done) { done = true; resolve(r || { ok: false, error: 'no response' }); } };
			const timer = setTimeout(() => finish({ ok: false, error: 'timeout waiting for the page' }), 60000);
			try {
				chrome.tabs.sendMessage(tabId, {
					type: 'resumeStreamAccum',
					familyKey: key,
					segments,
					total,
					mime: /\.(ts)(\?|#|$)/i.test(String((segments[0] && segments[0].url) || '')) ? 'video/mp2t' : 'video/mp4',
					filename: entry.filename,
					videoId: entry.videoId != null ? entry.videoId : null,
					audioOnly: !!entry.audioOnly,
					alsoAudio: !!entry.alsoAudio,
				}, { frameId })
					.then((resp) => { clearTimeout(timer); finish(resp); })
					.catch((e) => { clearTimeout(timer); finish({ ok: false, error: (e && e.message) || String(e) }); });
			} catch (e) {
				clearTimeout(timer);
				finish({ ok: false, error: (e && e.message) || String(e) });
			}
		});
		const e2 = tokenFamilyRegistry.get(key);
		if (result && result.ok && result.status === 'complete') {
			// The accumulation completed and was saved: mark the family
			// completed and settle the held downloadStream await.
			if (e2) { e2.completed = true; e2.paused = false; }
			pushDownloadState(frameId, entry.videoId != null ? entry.videoId : null, { state: 'done', filename: (result && result.filename) || entry.filename });
			resolveTokenFamilyCompletion(key);
			return result;
		}
		if (result && result.status === 'paused') {
			// Paused again (the fresh token expired): keep the accumulation,
			// wait for the next refresh. The held await stays pending.
			if (e2) e2.paused = true;
			console.log(`[video-dl bg] token refresh resume (accumulation): paused again for ${key} at ${result.segmentsDone} segment(s) — awaiting the next refresh`);
			// A refresh that landed while THIS walk was running is parked as
			// pendingRefresh (the 'walking' branch below) — its token is
			// fresher than this walk's: resume with it now instead of
			// waiting for a third re-admit.
			if (e2 && e2.pendingRefresh && !e2.cancelled && !e2.completed) {
				const pending = e2.pendingRefresh;
				e2.pendingRefresh = null;
				console.log(`[video-dl bg] token refresh resume (accumulation): applying a refresh parked mid-walk for ${key}`);
				resumeTokenFamilyAccum(key, e2, pending).catch((e) => {
					console.warn(`[video-dl bg] parked token-refresh resume (accumulation) failed for ${key}:`, (e && e.message) || e);
				});
			}
			return result;
		}
		if (result && result.status === 'walking') {
			// Two cases answer 'walking':
			// (a) started === true — the content script JUST started this
			//     resume's walk (the normal case: a production walk runs for
			//     MINUTES, far beyond any message-reply window). Keep the
			//     family armed; the walk's end arrives as accumWalkSettled
			//     and its save settles the family. Do NOT park this resume's
			//     own URL — consuming it after the walk pauses would retry
			//     with the very token that just failed (a fast 403/pause
			//     loop).
			// (b) otherwise — the content script is ALREADY walking (an
			//     earlier resume's walk outlived this wait). Do NOT start a
			//     second walk against the same OPFS record — it would
			//     duplicate bytes. Park this refresh's fresh URL (the
			//     accumWalkSettled 'paused' handler consumes it when the
			//     walk stops, so the token is never lost) and keep waiting.
			if (result.started !== true && e2 && !e2.cancelled && !e2.completed) {
				e2.pendingRefresh = manifestUrl;
				console.log(`[video-dl bg] token refresh resume (accumulation): content script already walking ${key} — refresh parked, no second walk`);
			} else {
				console.log(`[video-dl bg] token refresh resume (accumulation): walk started for ${key} — the family stays armed; the walk's save settles it`);
			}
			return result;
		}
		// A hard failure: leave the family incomplete so the next refresh can
		// try again (within the budget) — but SETTLE any held downloadStream
		// await first: the resume is this family's settling attempt, so the
		// held handler must not leak on it (a resume that never resolves the
		// completion leaves the row hanging on "Cancel" and pins the
		// keep-alive). A cancel/completion takes precedence (the hold block
		// settles those itself).
		const e3 = tokenFamilyRegistry.get(key);
		if (e3 && !e3.cancelled && !e3.completed) {
			e3.lastFailedAt = Date.now();
			e3.completed = false;
			console.warn(`[video-dl bg] token refresh resume (accumulation) failed for ${key}: ${(result && result.error) || 'unknown'} — settling the held downloadStream await`);
			resolveTokenFamilyCompletion(key);
		}
		return result;
	} finally {
		if (entry.videoId != null) deleteIfCurrent(bgFetchByVideo, entry.videoId, cancelFlag);
	}
}

/** Re-run a stream download with a fresh manifest URL (a token refresh). The
    fresh URL replaces the expired one in the segment plan; everything else
    (variant choice, filename, audio flags) is preserved from the original
    request. */
async function resumeTokenFamilyDownload(key, entry, freshManifestUrl) {
	const manifestUrl = String(freshManifestUrl || entry.manifestUrl || '');
	const filename = String(entry.filename || 'video');
	const audioOnly = !!entry.audioOnly;
	const alsoAudio = !!entry.alsoAudio;
	const videoId = entry.videoId != null ? entry.videoId : null;
	const frameId = (typeof entry.frameId === 'number') ? entry.frameId : 0;
	const ctx = {
		videoId,
		frameId,
		tabId: entry.tabId != null ? entry.tabId : null,
		kind: audioOnly ? 'audio' : 'video',
	};
	const report = makeProgressReporter(frameId, videoId);
	const cancelFlag = makeCancelFlag();
	if (videoId != null) bgFetchByVideo.set(videoId, cancelFlag);
	// This resume IS a walk: flag the family so a token refresh arriving mid-walk
	// is DEFERRED (parked on the entry) instead of dispatching a second
	// concurrent walk. The finally below consumes the parked refresh.
	markTokenFamilyWalking(entry.manifestUrl || manifestUrl, true);
	// The same referer-gate cure as the original download (the family
	// entry carries the page origin the downloadStream handler captured):
	// a token-refresh resume re-walks the SAME gated URLs.
	const refererGate = makeRefererGate(entry.pageRef || null);
	try {
		const { segments, total } = await buildStreamPlan({
			manifestUrl,
			variantWanted: entry.variant,
			fetchText: (u) => fetchManifestText(u, cancelFlag, refererGate),
		});
		console.log(`[video-dl bg] token-refresh resume: "${manifestUrl}" -> ${segments.length} segment(s) -> "${filename}"`);
		// The walk rides the page's token rotations: on a mid-walk 401/403 the
		// freshest observed admission token is swapped in (the field report:
		// a 919-segment plan outlives a 300 s token, and the first expired
		// segment used to kill the whole walk).
		const out = await downloadSegmentList(segments, total, report, cancelFlag,
			() => latestAdmissionToken(manifestUrl), refererGate);
		let fname = filename;
		const firstSeg = String((segments[0] && segments[0].url) || '');
		if (out.mime === 'video/mp2t' || /\.ts(\?|#|$)/i.test(firstSeg)) {
			if (!/\.ts$/i.test(fname)) fname = NAMING.swapExtension(fname, 'ts');
		}
		const tags = { title: entry.title || null, artist: entry.host || null };
		// The save slot: this family may save at most ONCE (the field's
		// double partial save — two worker re-walks each saving a truncated
		// blob). A slot already claimed (a re-dispatch, or a fallback that
		// got there first) means the family is settling elsewhere: do NOT
		// save a second file.
		if (!claimTokenFamilySave(key)) {
			console.warn(`[video-dl bg] token refresh resume (worker path): the family for "${key}" already claimed its save — not saving a second file`);
			return { ok: false, error: 'the family is already being saved by another path' };
		}
		let result;
		try {
			result = await saveMediaBlob(out.blob, fname, audioOnly, videoId, tags, alsoAudio, ctx);
		} catch (e) {
			// The save itself failed: nothing landed — give the claim back so
			// a later refresh can still try.
			claimTokenFamilySaveRelease(key);
			throw e;
		}
		pushDownloadState(frameId, videoId,
			result && result.ok
				? { state: 'done', filename: (result && result.filename) || fname }
				: { state: 'error', error: (result && result.error) || T('popDownloadFailed', 'Download failed') });
		// A successful resume marks the family completed (a later refresh
		// must not resume a finished download); a failed one leaves it
		// incomplete (and unclaimed) so the next refresh can try again
		// within the budget. EITHER way the held downloadStream await is
		// settled: the resume is this family's settling attempt, so the
		// held handler must not leak on it.
		const e2 = tokenFamilyRegistry.get(key);
		if (e2) {
			e2.completed = !!(result && result.ok);
			if (!e2.completed) {
				claimTokenFamilySaveRelease(key);
				e2.lastFailedAt = Date.now();
			}
		}
		resolveTokenFamilyCompletion(key);
		return result;
	} finally {
		if (refererGate) refererGate.dispose().catch(() => { });
		if (videoId != null) deleteIfCurrent(bgFetchByVideo, videoId, cancelFlag);
		markTokenFamilyWalking(entry.manifestUrl || manifestUrl, false);
		// Consume a refresh parked while this walk ran: its token is fresher
		// than this walk's. Re-dispatch counted as an attempt (the same budget
		// handleTokenRefresh enforces — a permanently broken stream must not
		// loop forever). Without this, a parked refresh could sit unconsumed
		// after a worker walk settled (the accumulation path consumes its own
		// in the paused branch; the worker path had no consumer at all).
		const e = tokenFamilyRegistry.get(key);
		const pending = e && e.pendingRefresh;
		if (pending && e && !e.cancelled && !e.completed
				&& (e.resumeAttempts || 0) < TOKEN_RESUME_MAX_ATTEMPTS) {
			e.pendingRefresh = null;
			e.resumeAttempts = (e.resumeAttempts || 0) + 1;
			e.lastFailedAt = Date.now();
			console.log(`[video-dl bg] token refresh resume (worker path): applying a refresh parked mid-walk for ${key} (attempt ${e.resumeAttempts}/${TOKEN_RESUME_MAX_ATTEMPTS})`);
			if (e.pageContext) {
				resumeTokenFamilyAccum(key, e, pending).catch((err) => {
					console.warn(`[video-dl bg] parked token-refresh resume (accumulation) failed for ${key}:`, (err && err.message) || err);
				});
			} else {
				resumeTokenFamilyDownload(key, e, pending).catch((err) => {
					console.warn(`[video-dl bg] parked token-refresh resume (worker path) failed for ${key}:`, (err && err.message) || err);
				});
			}
		}
	}
}
