/* Popup part 2 of 3 — rendering, manifests, filenames, thumbnails, sizes.

   Loaded SECOND by popup.html. Row rendering, the HLS/DASH quality picker,
   filename rules (shared/naming.js is the truth — this only calls it), the row-value
   session cache, late thumbnail painting and late size badges.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

'use strict';

/* ---------------- rendering ---------------- */

/** Per-row, popup-lifetime choices — never persisted (they die with the
    view, like the per-video audio toggle): the user's rename of the
    derived filename, and the video object the row was rendered from
    (Download-all works on rows, not on a video list). */
const filenameOverride = new WeakMap(); // row (li) -> name the user typed
const rowVideo = new WeakMap();         // row (li) -> video object

function renderList(videos, filteredCount = 0) {
	const list = $('#list');
	// Snapshot the in-flight rows' download state BEFORE the DOM is
	// rebuilt: row state lives in the DOM (dataset.state + the button's
	// classes/title) and a render only reconstructs it from video.status —
	// which the content script never updates for worker-driven downloads
	// (the stream/manifest paths). A re-render during an active download
	// (the videosMetaChanged push, a manual refresh click) would otherwise
	// silently reset the row to idle mid-flight and orphan its state.
	// Restored per row below, keyed by frameId:vidId.
	const prevStates = new Map();
	for (const old of list.querySelectorAll('.row')) {
		if (!old.dataset) continue;
		const btn = old.querySelector('.download');
		prevStates.set(`${old.dataset.frameId}:${old.dataset.vidId}`, {
			state: old.dataset.state || '',
			initiated: !!old.dataset.initiated,
			title: (btn && btn.title) || '',
			// The challenge markers ride the row's dataset (applyStatusToButton
			// sets them): the button title carries the TRANSLATED text, which
			// would lose the raw code — without this a re-rendered challenge row
			// would wrongly offer Retry again.
			cf: old.dataset.cf === '1',
			shield: old.dataset.shield === '1'
		});
	}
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
		// Restore the row's in-flight/settled download state across the
		// re-render (see the snapshot above). The "initiated" mark rides
		// along: it is what tells applyPushedState a late terminal push is
		// a duplicate for a row THIS popup is driving.
		// Restore the row's SETTLED state across the re-render (see the
		// snapshot above). Only terminal-ish states are restored: an
		// in-flight row is never re-rendered in the first place (the
		// videosMetaChanged handler defers its re-scan while any row is
		// downloading — restoring 'downloading' here would resurrect the
		// initiated mark on a fresh row, and the terminal-push dedup in
		// applyPushedState would then skip the real settle forever).
		const snap = prevStates.get(`${video.frameId}:${video.id}`);
		if (snap && snap.state && snap.state !== 'downloading') {
			const btn = row.querySelector('.download');
			if (btn) {
				// The settled title (filename / error text) lived on the old
				// button — carry it so a done/error row keeps its tooltip.
				// A challenge row restores the RAW code (from the dataset
				// marker), not the translated title — otherwise the restored
				// button would offer a Retry that can never succeed.
				applyStatusToButton(btn, {
					state: snap.state,
					filename: snap.title,
					error: snap.cf ? ERR_CLOUDFLARE_CHALLENGE : (snap.shield ? ERR_SHIELD_CHALLENGE : snap.title),
				});
			}
		}
	}
	syncRowSelects();
}

/** Re-scan for row-metadata changes (the videosMetaChanged push), deferred
    while any row is mid-download. A re-render during an active download
    detaches the row from its settle path — downloadRow's response applies
    to the row element captured at click time, and restoring an in-flight
    snapshot would resurrect the initiated mark so the terminal-push dedup
    skips the real settle — so the re-scan waits for the transfer to end
    (retrying every 3 s, capped at ~2 min; a longer download simply picks
    the fresh metadata up on its next scan/open). */
function rescanForMeta(attempt = 0) {
	const list = $('#list');
	if (list && list.querySelector('.row[data-state="downloading"]')) {
		if (attempt < 40) setTimeout(() => rescanForMeta(attempt + 1), 3000);
		return;
	}
	main().catch(() => { });
}

/** The per-row select checkbox rides the LIST's multiplicity, not the
    advanced-option setting: visible when the popup lists more than one
    video (Download-all's "some rows" selection only means anything from
    two rows on), hidden on a single-video list in BOTH modes. Runs after
    every render and after every live add (a live push that grows the list
    1 → 2 reveals the checkboxes without a re-render). */
function syncRowSelects() {
	const list = $('#list');
	if (!list) return;
	const rows = list.querySelectorAll('.row');
	const multi = rows.length > 1;
	for (const row of rows) {
		const cb = row.querySelector('.row-select');
		if (cb) cb.hidden = !multi;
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
	/* Simple rows carry no size badge (and skip the probe entirely). A
	   MANIFEST url (src is the .m3u8/.mpd itself) is never probed either:
	   its Content-Length is the PLAYLIST's bytes — a few KB shown as the
	   video's size is the field's "incorrect filesize" report — so a wrong
	   size is worse than no size. No probe, no cache read. */
	if (!video.size && badges && showAdvanced && !MANIFEST_URL_RE.test(String(video.src || ''))) {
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

	/* The row's badges. With "Show advanced options" OFF (the default) the
	   row stays minimal: only the LENGTH is shown (the one detail the
	   Download button cannot say), and every other badge — kind,
	   resolution, audio/no-audio, codecs, DRM, size, filename — is not
	   rendered at all. With it ON, the full metadata line: kind / duration
	   / size plus the decoded resolution, whether the video has an audio
	   track (so an audio-only save can be ruled out UP FRONT instead of
	   failing mid-download), the codecs detected in an MSE stream, and a
	   DRM flag when the page uses EME (a captured stream of such a player
	   would be encrypted garbage). All of it is reported by the content
	   script; unknown values simply show no badge. The filename badge
	   always exists in advanced mode (a rename can un-hide it later) but
	   is only shown when it differs from the title — otherwise it just
	   repeats the title. */
	const badges = document.createElement('div');
	badges.className = 'badges';
	let filenameBadgeEl = null;
	if (showAdvanced) {
		const filename = displayedFilename(li, video);
		filenameBadgeEl = badge(filename, 'filename');
		filenameBadgeEl.hidden = filenameIsTitle(filename, video.title);
		if (filenameBadgeEl.hidden) {
			log(`filename badge hidden: "${filename}" repeats the title`);
		}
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
		appendMultiTrackBadge(badges, video);
		badges.append(
			...(video.size ? [badge(formatBytes(video.size), 'size')] : []),
			filenameBadgeEl
		);
	} else {
		if (video.duration) badges.append(badge(formatDuration(video.duration)));
		appendMultiTrackBadge(badges, video);
	}

	/** Re-point the badge at whatever the row's name is now (a rename
	    committed in the inline editor wins over the derived one). No-op
	    in simple mode (there is no filename badge to re-point). */
	function refreshFilenameBadge() {
		if (!filenameBadgeEl) return;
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
	if (showAdvanced && video.hasAudio !== false) {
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
	if (showAdvanced && video.kind === 'blob') {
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
	if (showAdvanced && Array.isArray(video.sources) && video.sources.length > 1) {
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
	const manifestUrl = showAdvanced ? manifestUrlFor(video) : null;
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
	let extra = null;
	if (showAdvanced) {
		extra = document.createElement('div');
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
	}

	// Per-row select checkbox so Download-all is not all-or-nothing. When
	// any row is checked, Download-all takes only the checked rows; when
	// none are, it keeps the old "all idle rows" behavior. NOT part of the
	// advanced-option gating: it rides the LIST's multiplicity instead —
	// visible whenever the popup lists more than one video, hidden on a
	// single-video list (see syncRowSelects()).
	const selCb = document.createElement('input');
	selCb.type = 'checkbox';
	selCb.className = 'row-select';
	selCb.title = L('popInclude', 'Include this row in Download all');
	selCb.hidden = true; // revealed by syncRowSelects() once the list is built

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

	let renameBtn = null;
	if (showAdvanced) {
		renameBtn = document.createElement('button');
		renameBtn.className = 'rename-open';
		renameBtn.textContent = '✎';
		renameBtn.title = L('popRename', 'Rename before downloading');
		renameBtn.addEventListener('click', () => {
			renameInput.value = displayedFilename(li, video);
			renameWrap.hidden = false;
			if (renameInput.focus) renameInput.focus();
		});
	}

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
	if (extra) controls.appendChild(extra);
	if (renameBtn) controls.appendChild(renameBtn);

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

	// The row's error line (see applyStatusToButton): a failed download
	// shows its reason HERE, visibly — a button tooltip alone stayed hidden
	// until hovered. Hidden in every non-error state.
	const rowError = document.createElement('div');
	rowError.className = 'row-error';
	rowError.hidden = true;

	// Simple mode (showAdvanced off): no select checkbox and no rename
	// editor — the row is thumbnail, title (+ length badge), the
	// download/pause/cancel line and the progress bar.
	const children = [selCb, thumb, main, rowError, renameWrap, progressMeta, progress].filter(Boolean);
	li.append(...children);
	applyStatusToButton(btn, video.status);
	if (video.status && video.status.state === 'downloading') {
		startProgressBar(li);
	}
	// The background is the truth for what is in flight, so EVERY row
	// probes it once at render time (getPauseState answers { active,
	// paused } from all three worker registries — browser downloads, chunk
	// jobs, worker fetch / manifest streams). Two things it fixes:
	//
	// 1. A download paused BEFORE this popup opened must start its button
	//    in the "resume" state — the background is the truth for that.
	//    (A popup that initiated the download knows its own button already.)
	// 2. The content script's snapshot status only covers the paths that go
	//    THROUGH the content script. A manifest (HLS/DASH) download runs
	//    popup→worker directly (downloadStream) and never touches it, so a
	//    popup REOPENED mid such a download rendered the row "idle" —
	//    Download button back, no pause/cancel — while the worker's
	//    progress pushes still painted the bar (the reported bug). The
	//    probe restores the in-flight controls on those rows.
	//
	// Guards: the probe NEVER demotes (a content-driven in-page fetch
	// registers in no worker registry — an inactive answer only means "not
	// mine", the snapshot keeps its say); and if the row SETTLED between
	// the probe send and its answer, the terminal state wins.
	// Guarded: no receiver (sandbox, worker asleep) just leaves the row
	// as the snapshot rendered it.
	try {
		const p = chrome.runtime.sendMessage({ type: 'getPauseState', videoId: video.id });
		if (p && typeof p.then === 'function') {
			p.then((st) => {
				if (!st || !st.active) return;
				log(`in-flight probe: video ${video.id} (frame ${video.frameId}) has a transfer in flight in the worker (paused=${!!st.paused})`);
				const cur = li.dataset ? li.dataset.state : null;
				if (cur === 'downloading') {
					// Already in flight (content-driven path): correct a
					// pre-open pause only — the state itself stands.
					if (st.paused) applyPausedButton(li);
					return;
				}
				if (cur && cur !== 'idle') {
					// Settled (done/error) while the probe was in the air:
					// the terminal state is the newer truth — do not
					// resurrect the row as downloading.
					return;
				}
				// The snapshot said idle but the worker HAS this video in
				// flight (e.g. a manifest download): re-render the row as
				// in-flight — the button becomes Cancel, the pause handle
				// appears, the bar shows (indeterminate until the next
				// progress tick lands).
				applyStatusToButton(btn, { state: 'downloading' });
				startProgressBar(li);
				if (st.paused) applyPausedButton(li);
			}).catch(() => { });
		}
	} catch { /* no runtime at all: nothing to probe */ }
	return li;
}

/** The save mode a click on this button would use: 'audio' (audio only),
    'both' (video + a separate audio file), or 'video' (the video alone).
    The row's per-video toggles win over the global audio-only setting; the
    "also audio" toggle is always off by default. The two toggles are
    mutually exclusive, so at most one of audio/both is ever active. A row
    WITHOUT a per-row toggle the GLOBAL audio-only setting is the only
    voice (simple mode renders no toggles at all): a row whose video is
    KNOWN to have no audio track still always saves the video (an audio
    save of it would fail), but every other toggle-less row follows the
    global setting. */
function saveModeFor(btn) {
	const row = btn.closest && btn.closest('.row');
	const audioCb = row && row.querySelector('.audio-toggle input');
	if (!audioCb) {
		const v = row && rowVideo.get(row);
		if (v && v.hasAudio === false) return 'video'; // known silent: audio would fail
		return audioOnly ? 'audio' : 'video'; // no toggle on this row: the global setting rules
	}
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

/** The error text a user should SEE (the row's error line and the button's
    title): most errors are already prose in the user's language (thrown
    through t()/L()), but a few are machine codes that never are — translate
    those here (the same ERR_CANCELED/'no-host-permission' principle: the
    code crosses realms as plain text; the UI layer turns it into prose). */
function errorDisplayText(err) {
	const raw = String(err || '');
	if (raw === ERR_CLOUDFLARE_CHALLENGE) {
		return L('errCloudflareChallenge', 'This site is protected by Cloudflare\'s browser check, which the extension can\'t complete automatically, so this video can\'t be downloaded.');
	}
	if (raw === ERR_SHIELD_CHALLENGE) {
		return L('errShieldChallenge', 'This site is protected by an anti-bot browser check (a challenge page that must be solved in the browser), which the extension can\'t complete automatically, so this video can\'t be downloaded.');
	}
	return raw;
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
	// The row's error line (below the content): EVERY failure shows its
	// reason visibly — a tooltip alone hid it until hovered. Filled in the
	// error branch, hidden in every other state (a retry clears it).
	const errEl = row && row.querySelector ? row.querySelector('.row-error') : null;
	if (errEl) {
		errEl.hidden = true;
		errEl.textContent = '';
	}
	btn.classList.remove('done', 'error', 'cancel');
	btn.disabled = false;
	btn.title = '';
	// The challenge markers are re-evaluated in the error branch below; clear
	// them on every other transition so a stale marker cannot resurrect one.
	if (row && row.dataset) { row.dataset.cf = ''; row.dataset.shield = ''; }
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
		btn.classList.add('error');
		// The error text is shown in TWO places: the row's error line (visible
		// without hovering) and the button's title. Machine codes (a
		// Cloudflare challenge) are translated here — never shown raw.
		const msg = errorDisplayText(st.error);
		btn.title = msg;
		if (errEl && msg) {
			errEl.textContent = msg;
			errEl.hidden = false;
		}
		if (st.error === ERR_CLOUDFLARE_CHALLENGE || st.error === ERR_SHIELD_CHALLENGE) {
			// An INTERACTIVE browser check (Cloudflare or Bunny Shield): no
			// retry can EVER pass it (a fetch() cannot execute the
			// challenge's JavaScript), so an enabled Retry button would be a
			// promise the product cannot keep — the button becomes a
			// disabled "Failed" label instead.
			btn.textContent = L('popFailed', 'Failed');
			btn.disabled = true;
			// The marker survives a list re-render (renderList's snapshot
			// restores the raw code from it — the title alone is translated).
			if (row && row.dataset) {
				if (st.error === ERR_CLOUDFLARE_CHALLENGE) row.dataset.cf = '1';
				else row.dataset.shield = '1';
			}
		} else {
			if (row && row.dataset) { row.dataset.cf = ''; row.dataset.shield = ''; }
			btn.textContent = L('popRetry', 'Retry');
		}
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

/** Put a row's pause button in the "resume" state: the worker answered
    that this video's in-flight transfer is PAUSED (it was paused before
    this popup opened, or paused from another view). Shared by the
    in-flight probe in makeRow. A button mid-click ('busy') keeps its own
    pending state — the click's own settle corrects it. */
function applyPausedButton(li) {
	const b = li.querySelector && li.querySelector('.pause-toggle');
	if (b && !b.classList.contains('busy')) {
		b.textContent = '▶';
		b.title = L('popResume', 'Resume');
		b.classList.add('paused');
	}
}

function badge(text, cls = '') {
	const b = document.createElement('span');
	b.className = `badge ${cls}`.trim();
	b.textContent = text;
	b.title = text;
	return b;
}

/** True when an MSE capture's MediaSource had MORE THAN ONE SourceBuffer —
    i.e. the player appended video and audio as SEPARATE tracks (the common
    separate-buffer MSE shape) rather than one muxed track. The capture records
    every SourceBuffer's appends into a single byte stream, so such a capture
    concatenates two fMP4 tracks and the saved file can be malformed (a wrong
    duration, playback that stops early). More than one distinct SourceBuffer
    type = separate tracks; exactly one = a muxed single track (badge stays off).
    Only MSE-capture rows carry mimeTypes, so URL/manifest rows never match. */
function isMultiTrackCapture(video) {
	return Array.isArray(video.mimeTypes) && video.mimeTypes.length > 1;
}

/** Append the multi-track warning badge. Shared by BOTH row modes: it is an
    actionable data-integrity warning, so it shows even in minimal mode. The
    save is MERGED into one valid multi-track MP4 at download time (see the
    merge protocol); the badge warns about the SEPARATE-TRACK SOURCE and the
    raw-concatenated fallback a failed merge would save — the field report's
    user was in default mode and got a broken file with no warning. */
function appendMultiTrackBadge(badges, video) {
	if (!isMultiTrackCapture(video)) return;
	const mt = badge(L('popMultiTrackBadge', 'multi-track'), 'warn');
	mt.title = L('popMultiTrackTip', 'This player appends video and audio as separate tracks. The extension merges them into one valid MP4 on save; if the merge is unavailable, the raw concatenated capture is saved and may be malformed.');
	badges.appendChild(mt);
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

/** The audio-only output format the settings page chose. The mapping
    lives in shared/naming.js (audioExtensionFor) — the one source of
    truth (Opus is encoded in a WebM container, so it is .webm, not
    .opus) — so the popup, the content script and the worker never drift. */
function audioExt() {
	return __sharedNaming.audioExtensionFor(audioFormat);
}

/** Swap the filename's extension for the audio-only format (delegated to
    the shared rules — NAMING.swapExtension, the one implementation). */
function swapExtension(filename, ext) { return __sharedNaming.swapExtension(filename, ext); }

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
	if (audio) name = swapExtension(name, audioExt());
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
	} else if (msg.type === 'videosMetaChanged') {
		// Row metadata changed after this popup rendered (a late SourceBuffer
		// type, a sealed capture, a swapped src): re-scan — the same path the
		// refresh button and the extractor findings take. The rows are
		// snapshots; without this a wrong early value (the field's false
		// "no audio" badge on .m3u8 rows) never corrected itself. Deferred
		// while a row is mid-download — re-rendering mid-flight detaches the
		// row from its settle path (rescanForMeta).
		rescanForMeta();
	} else if (msg.type === 'extractorFindings') {
		// Site-specific extractor findings (YouTube, Vimeo, …) arrived in
		// the content script AFTER this popup rendered: the rows carry the
		// DOM title, not the platform's own, and lack the extractor's
		// direct sources. Re-scan (the same path the refresh button takes)
		// — findings posts are rare (the extractor dedupes by signature),
		// so a re-render is cheap. `main` is a part-1 (popup-core.js)
		// function declaration — an EARLIER file, so the bare reference is
		// safe (the named-access trap only bites forward references).
		main().catch(() => { });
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
	syncRowSelects(); // this add may have grown the list 1 → 2: reveal the checkboxes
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

/* The base64 pair lives in shared/binary.js (popup.html loads it): one
   implementation for every realm that moves bytes. */
const BINARY = globalThis.PageVideoDlBinary;
const base64ToBytes = BINARY.base64ToBytes;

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

