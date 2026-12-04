/* Content script (isolated world) — runs in every frame of http(s) pages. */
(() => {
	'use strict';

	const HOOK_TAG = '__pageVideoGrabber';
	const CHUNK_SIZE = 1024 * 1024;              // 1 MiB per posted chunk
	const CAP_FILE_PREFIX = 'cap-';              // storage-bucket file prefix (one per capture)
	// In-memory fallback cap — used ONLY when the page has no storage
	// bucket (navigator.storage.getDirectory is missing, i.e. very old
	// engines). Real Chrome has the disk path and no cap at all.
	const MEM_CAP_BYTES = 1536 * 1024 ** 2;

	/* The host of this frame: the "artist" for ID3 tags (MP3 saves) and
	   the subject of the site-blocklist check. Guarded: some test
	   sandboxes have no location at all. */
	let pageHost = '';
	try {
		pageHost = (typeof location !== 'undefined' && location && location.hostname)
			? String(location.hostname).toLowerCase()
			: '';
	} catch { pageHost = ''; }

	/* ---------- MediaSource capture (filled by the MAIN-world hook) ----------
	   Captured segments are piped to a file in the page's storage bucket
	   (navigator.storage.getDirectory()) AS THEY ARRIVE: disk-backed, no
	   in-memory cap, no partial-capture failure mode. At save time the
	   finished file is sealed (writer closed) and either its object URL is
	   handed to the background (the chrome.downloads funnel) or its bytes
	   are streamed back for an audio decode. The bucket is per-origin and
	   survives page loads, so stale capture files are cleaned at startup. */
	const mseStore = new Map(); // blobUrl -> { mimeType, mimeTypes, chunks, bytes, cap, capOpening }
	// Page-level DRM flag: the MAIN-world hook sets it the moment the page
	// asks the browser for a media key system (EME). It cannot say WHICH
	// player — only that something on the page is DRM-protected, so every
	// row of the page carries the warning.
	let drmDetected = false;

	let capDir = null;        // FileSystemDirectoryHandle (the page's storage bucket)
	let capDirFailed = false; // bucket unavailable: the in-memory fallback
	let capSeq = 0;

	const capBucketOk = () =>
		typeof navigator !== 'undefined' && !!navigator.storage
		&& typeof navigator.storage.getDirectory === 'function';

	async function getCapDir() {
		if (capDir || !capBucketOk()) return capDir || null;
		try {
			capDir = await navigator.storage.getDirectory();
		} catch {
			capDirFailed = true; // do not retry on this page
			capDir = null;
		}
		return capDir;
	}

	/** Stale capture files left by a PREVIOUS page load of this origin
	    (the bucket persists across loads; that page's players are gone, so
	    their captures can never be saved again). Best-effort. */
	async function cleanStaleCaptures() {
		const dir = await getCapDir();
		if (!dir) return;
		try {
			for await (const entry of dir.values()) {
				if (entry.kind === 'file' && String(entry.name).startsWith(CAP_FILE_PREFIX)) {
					try { await dir.removeEntry(entry.name, { recursive: false }); } catch { }
				}
			}
		} catch { /* best-effort */ }
	}

	/** Open the capture file for `rec` (lazy, on first chunk). Until it is
	    open, chunks pile in `rec.chunks` and are flushed in order once the
	    writable is ready. When the bucket is unavailable the record simply
	    stays on the in-memory path. */
	function ensureCapture(rec) {
		if (rec.cap || rec.capOpening) return;
		rec.capOpening = true;
		(async () => {
			const dir = await getCapDir();
			if (!dir) return; // in-memory fallback for this record
			try {
				const name = `${CAP_FILE_PREFIX}${Date.now().toString(36)}-${(++capSeq).toString(36)}.bin`;
				const handle = await dir.getFileHandle(name, { create: true });
				const writer = await handle.createWritable();
				rec.cap = { dir, name, handle, writer, tail: Promise.resolve(), sealed: false };
				// Flush the chunks that arrived while the file opened
				// (in order — the tail chain serializes the writes).
				const pending = rec.chunks.splice(0);
				for (const b of pending) {
					rec.cap.tail = rec.cap.tail.then(() => writer.write(b)).catch(() => { });
				}
			} catch (e) {
				console.warn('[video-dl content] capture file could not be opened, using the in-memory fallback:', (e && e.name) + ': ' + (e && e.message));
			} finally {
				rec.capOpening = false;
			}
		})();
	}

	/** Finish the capture for saving: close the writer (flushing the disk
	    file) and return { file, size, onDisk }, or — in-memory fallback —
	    { blob, size, onDisk: false }. Safe to call twice (a re-download of
	    the same capture seals the same file). */
	async function sealCapture(rec) {
		if (rec.cap) {
			if (!rec.cap.sealed) {
				try { await rec.cap.tail; } catch { }
				try { await rec.cap.writer.close(); } catch { }
				rec.cap.sealed = true;
			}
			const file = await rec.cap.handle.getFile();
			return { file, size: file.size, onDisk: true };
		}
		const blob = new Blob(rec.chunks, { type: rec.mimeType || 'video/mp4' });
		rec.chunks = [];
		return { file: null, blob, size: blob.size, onDisk: false };
	}

	/** Drop the capture's bytes (a canceled/failed download, a blocked
	    site, a removed player). The disk file is removed from the bucket. */
	async function dropCapture(rec) {
		if (rec.cap) {
			try { await rec.cap.tail; } catch { }
			if (!rec.cap.sealed && rec.cap.writer && typeof rec.cap.writer.abort === 'function') {
				try { rec.cap.writer.abort().catch(() => { }); } catch { }
			}
			try { await rec.cap.dir.removeEntry(rec.cap.name, { recursive: false }); } catch { }
			rec.cap = null;
		}
		rec.chunks = [];
	}

	/** Shed every capture (site-blocklist shutdown): close the writers,
	    remove the files, clear the store — no captured data may outlive a
	    blocked page. */
	async function teardownAllCaptures() {
		for (const rec of mseStore.values()) {
			try { await dropCapture(rec); } catch { }
		}
		mseStore.clear();
	}

	// Named (not inline) so the site-blocklist shutdown can remove it:
	// on a blocked page captured segments must not reach the background.
	const onMseMessage = (event) => {
		if (event.source !== window) return;
		const d = event.data;
		if (!d || typeof d !== 'object' || d.__pv !== HOOK_TAG) return;

		// Page-level DRM flag — it carries no blobUrl, so it is handled
		// BEFORE the per-blob bookkeeping below.
		if (d.type === 'drm-detected') {
			drmDetected = true;
			return;
		}
		if (!d.blobUrl) return;

		let rec = mseStore.get(d.blobUrl);
		if (!rec) {
			rec = { mimeType: null, mimeTypes: [], chunks: [], bytes: 0, cap: null, capOpening: false };
			mseStore.set(d.blobUrl, rec);
		}
		if (d.type === 'mse-type') {
			if (d.mimeType) {
				rec.mimeType = d.mimeType; // the last one: the row's display MIME
				// Keep the full set (video + audio buffers): the popup's
				// codec badge and the "has audio" check read it.
				if (!rec.mimeTypes.includes(d.mimeType)) rec.mimeTypes.push(d.mimeType);
			}
			return;
		}
		if (d.type !== 'mse-chunk' || !d.data) return;
		ensureCapture(rec);
		// A SEALED capture is finished: a live stream that keeps appending
		// after the seal cannot reach the closed file, so those bytes do
		// not count toward rec.bytes either — rec.bytes is what the UI
		// and logs report, and a re-save re-uses the sealed file as-is.
		if (rec.cap && rec.cap.sealed) return;
		rec.bytes += d.data.byteLength;
		if (rec.cap) {
			// Disk path: append to the capture file (the tail chain
			// keeps the appends in order). No cap — the file is on disk.
			const b = d.data;
			rec.cap.tail = rec.cap.tail.then(() => rec.cap.writer.write(b)).catch(() => { });
			return;
		}
		// In-memory fallback (no storage bucket): keep the old soft cap,
		// so a missing API degrades to the old behavior instead of
		// unbounded memory.
		if (rec.bytes > MEM_CAP_BYTES) {
			console.warn('[video-dl content] MSE in-memory capture hit the fallback cap — this stream will be saved truncated');
			return;
		}
		rec.chunks.push(d.data);
	};

	window.addEventListener('message', onMseMessage);

	/* Announce readiness to the MAIN-world hook (mse-hook.js): its posts
	   made BEFORE this listener existed (the SourceBuffer type, the FIRST
	   appended segments — a CMAF stream's init among them) sit in its
	   queue instead of being delivered into the void — a fast player
	   appends well before document_idle (a heavy page delays this very
	   injection). The attribute is the synchronous half of the handshake
	   (a hook post that sees it goes direct and is therefore safe — this
	   listener is already registered); the message is what flushes the
	   queue. Order matters: listener first, then the announcement. */
	try {
		if (document.documentElement) document.documentElement.setAttribute('data-pv-ready', '1');
		window.postMessage({ __pv: HOOK_TAG, type: 'pv-ready' }, '*');
	} catch { /* no DOM in this sandbox: the hook's timeout flush still covers it */ }

	/* ---------- video state (kept fresh here, rendered by the popup) ----------
	   The list is built at page load and whenever the video set changes, so
	   the popup only has to render. Each <video> gets a stable ID on first
	   sighting (WeakMap: element -> id); entries for removed elements are
	   dropped on the next refresh. Every entry also carries the download
	   status, so a download that outlives the popup (the user closed it)
	   still shows as "Working…" / "✓ Saved" / "Retry" on the next open. */
	let vidSeq = 0;
	const idByVideo = new WeakMap(); // video element -> id
	const videoState = new Map();    // id -> entry

	const idleStatus = () => ({
		state: 'idle', filename: null, error: null, source: null,
	});

	function entryFor(video) {
		const existingId = idByVideo.get(video);
		if (existingId && videoState.has(existingId)) {
			const entry = videoState.get(existingId);
			if (entry.el === video) return entry;
		}
		const id = `v${++vidSeq}`;
		idByVideo.set(video, id);
		const entry = {
			id,
			el: video,
			src: null,
			sources: [],     // every selectable source (resolveSrc takes the first)
			subtitleCount: 0, // textTracks.length: subtitles offered in the popup
			kind: 'unknown',
			mime: null,
			mimeTypes: [],   // every SourceBuffer type seen (popup codec / audio badges)
			hasAudio: null,  // true / false / null (unknown until metadata or types arrive)
			size: null,
			duration: null,
			title: 'video',
			titleFromPage: false,
			titleCandidates: [],
			thumbnail: null,
			thumbAnnounced: false,
			thumbWait: null, // cancel handle of a pending "wait for a first frame"
			width: null,    // decoded video size ({resolution} token, popup)
			height: null,
			manifestUrl: null, // .m3u8/.mpd source: the popup offers a quality picker
			isHidden: false, // zero on-screen box: hidden by the "hide hidden" filter
			status: idleStatus(),
		};
		videoState.set(id, entry);
		return entry;
	}

	/* ---------- shadow-DOM traversal + mutation watching ----------
	   A <video> inside an OPEN shadow root is invisible to both the
	   document.querySelectorAll() list above and the document's
	   MutationObserver (mutations inside a shadow tree never cross the
	   boundary). Closed shadow roots are sealed away from scripts by
	   design — el.shadowRoot is null — so no extension, this one
	   included, can ever see a player hidden in a closed root; only open
	   roots are reachable.

	   The plan: the walk below finds every open shadow root and gives each
	   one its OWN MutationObserver (same rules as the document's), so a
	   player that appears, changes src, or leaves inside a shadow tree
	   refreshes the list exactly like one in the light DOM. The existence
	   of a shadow root itself cannot be observed from outside —
	   attachShadow() changes no light-DOM node or attribute — so a light
	   periodic re-walk discovers roots attached after the last walk and
	   adopts them; once adopted, their own observer drives the rest. */
	const shadowObservers = new Map(); // open shadow root -> MutationObserver

	const videoInNode = (n) =>
		n.nodeType === 1 && (
			(n.matches && n.matches('video')) ||
			(n.querySelector && n.querySelector('video')) ||
			(n.shadowRoot && n.shadowRoot.querySelector && n.shadowRoot.querySelector('video'))
		);

	const onMutations = (mutations) => {
		for (const m of mutations) {
			if (m.type === 'attributes') {
				// Only a <video>'s own src change matters here (the observer
				// sees every src= mutation on the page, incl. <script>).
				if (m.target && m.target.matches && m.target.matches('video')) notifyChange();
				return;
			}
			const touched = (nodes) => Array.from(nodes).some(videoInNode);
			if ((m.addedNodes && touched(m.addedNodes)) || (m.removedNodes && touched(m.removedNodes))) {
				notifyChange();
				return;
			}
		}
	};

	function observeShadowRoot(sr) {
		if (!sr || shadowObservers.has(sr) || typeof MutationObserver === 'undefined') return;
		const obs = new MutationObserver(onMutations);
		shadowObservers.set(sr, obs);
		try {
			obs.observe(sr, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ['src'],
			});
		} catch {
			shadowObservers.delete(sr);
		}
	}

	let docObserver = null;
	function observeDocument() {
		if (docObserver || typeof MutationObserver === 'undefined' || !document.documentElement) return;
		docObserver = new MutationObserver(onMutations);
		docObserver.observe(document.documentElement, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['src'],
		});
	}

	function disconnectObservers() {
		if (docObserver) {
			try { docObserver.disconnect(); } catch { }
			docObserver = null;
		}
		for (const obs of shadowObservers.values()) {
			try { obs.disconnect(); } catch { }
		}
		shadowObservers.clear();
	}

	/** Every <video> in this frame: the light DOM plus every reachable
	    open shadow root (nested ones included — the walk descends into
	    each root it finds). The walk adopts any shadow root it descends
	    into, so that tree's later mutations refresh the list too. */
	function allVideos() {
		const out = [];
		const collect = (root) => {
			if (!root || typeof root.querySelectorAll !== 'function') return;
			for (const v of root.querySelectorAll('video')) out.push(v);
			const els = root.querySelectorAll('*');
			for (let i = 0; i < els.length; i++) {
				const sr = els[i].shadowRoot;
				if (sr) {
					observeShadowRoot(sr);
					collect(sr);
				}
			}
		};
		collect(document);
		return out;
	}

	/** Shadow roots attached after the last walk are invisible to the
	    document observer (see above), so a light periodic re-walk is the
	    thing that finds them. It also prunes observers on shadow roots
	    whose host has left the tree (a dead root would observe forever). */
	const SHADOW_SCAN_MS = 2000;
	setInterval(() => {
		if (siteBlocked) return;
		let adopted = false;
		const collect = (root) => {
			if (!root || typeof root.querySelectorAll !== 'function') return;
			const els = root.querySelectorAll('*');
			for (let i = 0; i < els.length; i++) {
				const sr = els[i].shadowRoot;
				if (sr) {
					if (!shadowObservers.has(sr)) {
						observeShadowRoot(sr);
						adopted = true;
					}
					collect(sr);
				}
			}
		};
		collect(document);
		for (const [sr, obs] of [...shadowObservers]) {
			const host = sr.host;
			if (!host || !host.isConnected) {
				try { obs.disconnect(); } catch { }
				shadowObservers.delete(sr);
			}
		}
		if (adopted) {
			refreshVideoState();
			notifyChange();
		}
	}, SHADOW_SCAN_MS);

	/** Rebuild/refresh every entry from the live DOM. Called at page load,
	    when the video set changes, and before every list response. */
	function refreshVideoState() {
		let index = 0;
		const seen = new Set();
		for (const video of allVideos()) {
			index++;
			const entry = entryFor(video);
			seen.add(entry.id);

			const src = resolveSrc(video);
			const kind = classify(src);
			let size = null;
			let mime = null;
			let mimeTypes = [];
			if (kind === 'blob') {
				const rec = mseStore.get(src);
				if (rec) { size = rec.bytes || null; mime = rec.mimeType; mimeTypes = rec.mimeTypes || []; }
			}
			const cands = collectTitleCandidates(video);
			const poster = (video.getAttribute('data-poster') || '').trim() || video.poster || null;

			// Displayed size: a zero box means display:none, a hidden iframe,
			// or a 0×0 player (ads, preloaded backgrounds) — exactly what the
			// "hide hidden videos" filter targets. videoWidth/Height are the
			// decoded size (available once the first frame has metadata).
			const box = video.getBoundingClientRect();
			entry.width = video.videoWidth || null;
			entry.height = video.videoHeight || null;
			entry.isHidden = box.width < 1 || box.height < 1;

			if (entry.src !== src) {
				// New file: the old thumbnail and any pending capture belong to it.
				cancelThumbWait(entry);
				entry.thumbnail = poster;
				entry.thumbAnnounced = false;
			} else if (poster) {
				entry.thumbnail = poster;
			}

			entry.src = src;
			entry.kind = kind;
			entry.mime = mime;
			entry.mimeTypes = mimeTypes;
			entry.size = size;
			/* Does it carry an audio track? The popup offers no audio
			   options when the answer is "no". blob:/MSE: an audio/*
			   SourceBuffer type means yes; a video buffer whose codec
			   list carries an audio codec (muxed A/V, e.g.
			   codecs="avc1.4d001f,mp4a.40.2" — the single-buffer DASH
			   case) means yes too; types seen but none audio means no;
			   no types recorded yet means unknown (null).
			   Direct file: the audioTracks API — but only once the
			   metadata has loaded (readyState >= 1); before that it reads
			   0 even for a file that has audio, so that is "unknown", not
			   "no". A browser WITHOUT the API (Chrome) cannot answer at
			   all: that is "unknown" too — never a false "no audio". */
			const hasMuxedAudio = (m) => {
				const s = String(m || '').toLowerCase();
				return /(^|[\s;,])mp4a\./.test(s) || /(^|[\s;,])aac/.test(s) || /(^|[\s;,])opus/.test(s);
			};
			entry.hasAudio = kind === 'blob'
				? (mimeTypes.some((m) => String(m || '').toLowerCase().startsWith('audio/') || hasMuxedAudio(m))
					? true
					: (mimeTypes.length ? false : null))
				: (video.readyState >= 1
					? (video.audioTracks ? video.audioTracks.length > 0 : null)
					: null);
			entry.duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
			entry.title = cands.length ? cands[0].text : `Video ${index}`;
			entry.titleFromPage = cands.length > 0;
			entry.titleCandidates = cands;

			// Every selectable source for the row's picker (resolveSrc uses
			// the first; the popup can offer the rest). Guarded: the element
			// may be mid-removal.
			try { entry.sources = collectSources(video); } catch { entry.sources = []; }
			// The stream manifest (an .m3u8/.mpd source): the popup offers a
			// quality picker and routes the download through the background,
			// the only context that can fetch it cross-origin. Plain files
			// keep null and go through the content-script path.
			entry.manifestUrl = (entry.sources.find((u) => /\.(m3u8|mpd)(\?|#|$)/i.test(u))) || null;
			// Subtitles: the number of textTracks — the popup offers the
			// "save subtitles" button only when this is non-zero.
			let subCount = 0;
			try { subCount = (video.textTracks && video.textTracks.length) || 0; } catch { subCount = 0; }
			entry.subtitleCount = subCount;

			startThumbnailCapture(entry);
		}
		for (const id of [...videoState.keys()]) {
			if (!seen.has(id)) {
				const gone = videoState.get(id);
				cancelThumbWait(gone);
				// The player is gone: its capture can never be saved —
				// free the disk file (and any pending bytes).
				if (gone.src && gone.src.startsWith('blob:')) {
					const rec = mseStore.get(gone.src);
					if (rec) {
						dropCapture(rec).catch(() => { });
						mseStore.delete(gone.src);
					}
				}
				videoState.delete(id);
			}
		}
	}

	/** Plain (serializable) snapshot of ONE entry — the shape of a list
	    row and of a live-mode push (the popup renders both with makeRow). */
	function snapshotOne(entry) {
		return {
			id: entry.id,
			title: entry.title,
			titleFromPage: entry.titleFromPage,
			titleCandidates: entry.titleCandidates,
			src: entry.src,
			sources: entry.sources, // every selectable source (popup picker)
			manifestUrl: entry.manifestUrl, // .m3u8/.mpd source (popup quality picker)
			hasSubtitles: entry.subtitleCount > 0, // textTracks exist
			kind: entry.kind,
			mime: entry.mime,
			mimeTypes: entry.mimeTypes, // codec badge / audio detection (popup)
			hasAudio: entry.hasAudio,   // true / false / null (unknown)
			drm: drmDetected,           // page-level EME flag
			size: entry.size,
			duration: entry.duration,
			resolution: entry.width && entry.height ? `${entry.width}x${entry.height}` : null,
			thumbnail: entry.thumbnail,
			status: { ...entry.status },
		};
	}

	/** A player that has no usable source yet (no src, or an unclassifiable
	    one): it cannot be downloaded, so the "hide hidden" filter skips it
	    too. A source that appears on a later scan re-includes the row — the
	    predicate is re-evaluated on every refresh, so no extra bookkeeping. */
	function noSource(entry) {
		return !entry.src || entry.kind === 'unknown';
	}

	/** The one "hide hidden" decision, shared by the list, the badge count
	    and the live-mode pushes so all three always agree: skip a player
	    that is off-screen (zero box) or that has no source yet. */
	function hiddenByPrefs(entry) {
		return listPrefs.hideHidden && (entry.isHidden || noSource(entry));
	}

	/** Plain (serializable) snapshot of the current state — what
	    `listVideos` sends to the popup. `hiddenCount` is how many of the
	    page's videos the "hide hidden videos" filter excluded, so the popup
	    can explain an otherwise-empty list. */
	function snapshotList() {
		const out = [];
		let hiddenCount = 0;
		for (const entry of videoState.values()) {
			if (hiddenByPrefs(entry)) { hiddenCount++; continue; }
			out.push(snapshotOne(entry));
		}
		return { videos: out, hiddenCount };
	}

	/* ---------- video enumeration ---------- */

	function resolveSrc(video) {
		if (video.currentSrc) return video.currentSrc;
		if (video.src) return video.src;
		const s = video.querySelector('source[src]');
		return s ? s.src : '';
	}

	/** Every source a user could reasonably pick, in preference order:
	    the source the player is actually using (currentSrc), then the
	    element's own src, then each <source> child. Deduplicated. resolveSrc
	    takes the first of these silently; the popup offers the rest in a
	    picker so the user is never locked out of a quality/format they can
	    see. */
	function collectSources(video) {
		const out = [];
		const push = (u) => { if (u && !out.includes(u)) out.push(u); };
		try { push(video.currentSrc); } catch { }
		try { push(video.src); } catch { }
		try {
			for (const s of video.querySelectorAll('source[src]')) push(s.src);
		} catch { }
		return out;
	}

	function classify(src) {
		if (src.startsWith('blob:')) return 'blob';
		if (/^https?:/i.test(src) || src.startsWith('data:')) return 'url';
		return 'unknown';
	}

	/* ---------- title candidates ----------
	   The popup does the final pick — it also knows things this script does
	   not (tab title, source file name). So we only collect candidate names
	   here and rate each one by what the DOM itself tells us:
	     - heading level: h1 > h2 > h3 > h4 > h5 > h6
	     - an element whose id or class names a title ("video-title",
	       "playerTitle", ...) is scored exactly like an h1 heading — the
	       page itself labels it as the video's title (word-level match, so
	       "subtitle" does not count)
	     - position: above the video beats below it
	     - closeness: the closer a heading sits to the video (in the DOM tree
	       and on screen), the higher it is rated
	     - a label-like element directly tied to the <video> itself (caption,
	       aria-label, a same-container heading above it, ...) is rated extra
	       high; a heading BELOW the video is content that follows the player
	       (a section heading), not a name for the video — no association bonus
	     - a link pointing at the video's own file is the page's name for it
	       (extra high); other nearby link texts are weak candidates that
	       the popup's filename / tab-title bonuses can promote */

	const TITLE_WEIGHTS = {
		level: { 1: 100, 2: 90, 3: 80, 4: 70, 5: 60, 6: 50 },
		related: 120, // label tied to the <video>, or a link to its own file
		link: 40,     // other nearby link text: only wins via the bonuses
		above: 30,
		below: 10,
		treeCloseness: (dist) => Math.max(0, 30 - 2 * dist),
		rectCloseness: (gap) => Math.max(0, 50 - gap / 100),
	};
	// Tree hops; generous on purpose — the closeness weights already decay to
	// zero well before this, so this cap only excludes headings in a
	// different part of the page, never a plausible title heading.
	const MAX_HEADING_DIST = 24;

	/** Hops a -> nearest common ancestor -> b; Infinity when the elements
	    live in different document trees. */
	function treeDistance(a, b) {
		const depth = new Map();
		for (let p = a, d = 0; p; p = p.parentElement, d++) depth.set(p, d);
		for (let p = b, d = 0; p; p = p.parentElement, d++) {
			if (depth.has(p)) return depth.get(p) + d;
		}
		return Infinity;
	}

	/** 'above' / 'below' the video by vertical center; document order when
	    a box is not laid out (hidden element). */
	function sideOf(video, el) {
		const r = el.getBoundingClientRect();
		const v = video.getBoundingClientRect();
		if (r.width > 0 && r.height > 0 && v.width > 0 && v.height > 0) {
			return (r.top + r.height / 2) < (v.top + v.height / 2) ? 'above' : 'below';
		}
		return (el.compareDocumentPosition(video) & Node.DOCUMENT_POSITION_FOLLOWING)
			? 'above' : 'below';
	}

	/** True when `href` points at the same file as the video's source:
	    identical URL, or the same last path segment (a download link to the
	    video's file is the page's name for it). */
	function linkTargetsSameFile(href, src) {
		if (!href || !src) return false;
		if (href === src) return true;
		const lastSegment = (u) => {
			try {
				const parts = new URL(u).pathname.split('/').filter(Boolean);
				return parts.length ? decodeURIComponent(parts[parts.length - 1]).toLowerCase() : '';
			} catch {
				return '';
			}
		};
		const a = lastSegment(href), b = lastSegment(src);
		return a.length >= 8 && a === b;
	}

	/** Pixel gap between two boxes (0 when they touch or overlap). */
	function rectGap(a, b) {
		const dx = Math.max(0, Math.max(a.left - b.right, b.left - a.right));
		const dy = Math.max(0, Math.max(a.top - b.bottom, b.top - a.bottom));
		return Math.hypot(dx, dy);
	}

	/** Element inside the video's own container — a candidate label for it
	    (the caller only awards the bonus when it sits above the video). */
	function inVideoContainer(video, el) {
		const vp = video.parentElement;
		return !!vp && vp.contains(el);
	}

	const MEDIA_EXT = /\.(mp4|webm|ogv|mov|mkv|avi|m4v|flv|wmv|3gp|ts|mts)$/i;

	function cleanTitle(text) {
		let t = String(text || '').replace(/\s+/g, ' ').trim();
		t = t.replace(MEDIA_EXT, ''); // drop a trailing file extension ("name.mp4" -> "name")
		return t.length >= 2 ? t.slice(0, 200) : null;
	}

	/** True when the element's id or a class token NAMES a title: a title
	    word ("title" / "heading" / "headline") in the token, alone or joined
	    to other words — "title", "video-title", "playerTitle",
	    "media-heading". Word-level on purpose: "subtitle" and "titles" do
	    not count (a CSS substring prefilter would match both). */
	function titleLike(el) {
		const isTitleWord = (w) => w === 'title' || w === 'heading' || w === 'headline';
		const tokenOk = (token) =>
			String(token || '')
				.replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase -> words
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.filter(Boolean)
				.some(isTitleWord);
		if (tokenOk(el.id)) return true;
		const cls = el.className;
		return typeof cls === 'string' && cls.split(/\s+/).some(tokenOk);
	}

	/** The tree `node` lives in: its shadow root when it is inside one,
	    otherwise the document. treeDistance can only measure WITHIN one
	    tree, so the candidate searches below run per tree. */
	function treeRootOf(node) {
		let root = null;
		try { root = node.getRootNode ? node.getRootNode() : null; } catch { root = null; }
		return (root && root !== document && typeof root.querySelectorAll === 'function') ? root : document;
	}

	/** The light-DOM anchor of `video`: itself when it is in the document,
	    otherwise the topmost shadow host. A light-DOM heading or link is
	    measured against that host — a "Now playing" heading above a player
	    component is still a plausible name for the video inside it. */
	function lightAnchorOf(video) {
		let anchor = video;
		let root = treeRootOf(video);
		let guard = 0;
		while (root !== document && root && root.host && guard++ < 64) {
			anchor = root.host;
			root = treeRootOf(anchor);
		}
		return anchor;
	}

	function collectTitleCandidates(video) {
		const W = TITLE_WEIGHTS;
		const cands = [];
		const push = (text, weight) => {
			const t = cleanTitle(text);
			if (t) cands.push({ text: t, domWeight: Math.round(weight) });
		};

		// 1. Labels tied to the <video> element itself -> extra high.
		const attr = video.getAttribute('data-title') || video.getAttribute('aria-label');
		if (attr) push(attr, W.related + W.above + W.treeCloseness(0));

		const fig = video.closest('figure');
		if (fig) {
			const cap = fig.querySelector('figcaption');
			if (cap) {
				const dist = treeDistance(video, cap);
				if (Number.isFinite(dist)) {
					const above = sideOf(video, cap) === 'above';
					push(cap.textContent, W.related + (above ? W.above : W.below) + W.treeCloseness(dist));
				}
			}
		}

		if (video.id) {
			let label = null;
			// The label sits in the video's own tree (for a shadow-DOM
			// player that is its shadow root); the document is a fallback.
			const scope = treeRootOf(video);
			try { label = scope.querySelector(`label[for="${CSS.escape(video.id)}"]`); } catch { label = null; }
			if (!label) {
				try { label = document.querySelector(`label[for="${CSS.escape(video.id)}"]`); } catch { label = null; }
			}
			if (label) {
				const dist = treeDistance(video, label);
				if (Number.isFinite(dist)) {
					const above = sideOf(video, label) === 'above';
					push(label.textContent, W.related + (above ? W.above : W.below) + W.treeCloseness(dist));
				}
			}
		}

		const vRect = video.getBoundingClientRect();
		const rectBonus = (el) => {
			const r = el.getBoundingClientRect();
			return (r.width > 0 && r.height > 0 && vRect.width > 0 && vRect.height > 0)
				? W.rectCloseness(rectGap(r, vRect)) : 0;
		};

		// The search trees, in relevance order: the video's own tree FIRST
		// (for a shadow-DOM player that is its shadow root — its labels,
		// headings and links are its siblings there, and treeDistance can
		// only measure within one tree), then — when the video is in a
		// shadow tree — the document, measured from the topmost shadow
		// host (a light-DOM heading above the player component still names
		// the video). A light-DOM video has exactly one tree: the
		// document, so this is a single pass.
		const trees = [[treeRootOf(video), video]];
		const anchor = lightAnchorOf(video);
		if (anchor !== video) trees.push([document, anchor]);

		const src = resolveSrc(video);
		for (const [tree, origin] of trees) {
			// 2. Nearby links. A link pointing at the video's own file is
			//    the name the page gives the file -> extra high; other link
			//    texts are weak candidates the popup's similarity bonuses
			//    can promote.
			for (const a of tree.querySelectorAll('a[href]')) {
				const dist = treeDistance(origin, a);
				if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;
				const w = (linkTargetsSameFile(a.href, src) ? W.related : W.link)
					+ (sideOf(video, a) === 'above' ? W.above : W.below)
					+ W.treeCloseness(dist)
					+ rectBonus(a);
				push(a.textContent, w);
			}

			// 3. Nearby headings, wherever they sit relative to the player.
			for (const h of tree.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
				const level = Number(h.tagName[1]);
				const dist = treeDistance(origin, h);
				if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;

				const above = sideOf(video, h) === 'above';
				let w = (W.level[level] || 40)
					+ (above ? W.above : W.below)
					+ W.treeCloseness(dist)
					+ rectBonus(h);

				// A heading in the video's own container labels the video
				// only when it sits ABOVE it (a "Now playing" caption). A
				// heading below the video is content that follows the
				// player (a "More files in this album" section heading),
				// not a name for the video — so no association bonus.
				// Level + position therefore stay the hard ordering: an
				// above h1 always beats a below h2.
				if (inVideoContainer(video, h) && above) w += W.related;
				push(h.textContent, w);
			}

			// 4. Elements that name themselves as a title: an id or class
			//    token in the "video-title" / "player-title" family.
			//    Scored EXACTLY like an h1 heading — the page itself labels
			//    the element as the video's title, so it also earns the
			//    container association bonus when it sits above the video
			//    inside the video's own container; position / closeness
			//    decide the rest.
			for (const el of tree.querySelectorAll(
				'[id*="title" i], [class*="title" i], [id*="heading" i], [class*="heading" i], [id*="headline" i], [class*="headline" i]'
			)) {
				if (!titleLike(el)) continue; // word-level re-check: "subtitle" no
				const dist = treeDistance(origin, el);
				if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;
				const above = sideOf(video, el) === 'above';
				let w = W.level[1]
					+ (above ? W.above : W.below)
					+ W.treeCloseness(dist)
					+ rectBonus(el);
				if (inVideoContainer(video, el) && above) w += W.related;
				push(el.textContent, w);
			}
		}

		// The same name twice? Keep only the highest-rated occurrence.
		const byName = new Map();
		for (const c of cands) {
			const key = c.text.toLowerCase();
			const prev = byName.get(key);
			if (!prev || c.domWeight > prev.domWeight) byName.set(key, c);
		}
		const out = [...byName.values()];
		out.sort((a, b) => b.domWeight - a.domWeight);
		return out;
	}


	/* ---------- thumbnail (non-blocking) ----------
	   Nothing here blocks the list response:
	     - a page-provided poster (data-poster / poster attribute) is used
	       as-is — the popup renders it as a plain <img>;
	     - a video that already has a drawable frame is drawn to a canvas
	       right away (works for same-origin and blob:/MSE media);
	     - blob:/MSE videos that have no frame yet get a one-shot wait for
	       their first frame — blob: URLs are only readable in this page, so
	       nobody else can fetch them. The finished frame is pushed to the
	       open popup through the background;
	     - everything else stays a placeholder: the popup swaps in a
	       byte-prefix frame (fetched in the background) when it arrives. */

	const THUMB_WAIT_MS = 5 * 60 * 1000; // give up waiting for a first frame after 5 minutes

	function tryDrawFrame(video) {
		try {
			const w = video.videoWidth || 320;
			const h = video.videoHeight || 180;
			const scale = Math.min(1, 160 / w);
			const cw = Math.max(2, Math.round(w * scale));
			const ch = Math.max(2, Math.round(h * scale));
			const canvas = document.createElement('canvas');
			canvas.width = cw;
			canvas.height = ch;
			canvas.getContext('2d').drawImage(video, 0, 0, cw, ch);
			return canvas.toDataURL('image/jpeg', 0.72);
		} catch (e) {
			console.warn('[video-dl content] frame capture failed:', (e && e.name) + ':', (e && e.message));
			return null;
		}
	}

	function drawEntryThumbnail(entry) {
		const video = entry.el;
		// isConnected (not document.contains): a player inside an open
		// shadow root is connected even though it is not a child of the
		// document element.
		if (!video.isConnected || video.readyState < 2) return; // HAVE_CURRENT_DATA
		const dataUrl = tryDrawFrame(video);
		if (dataUrl && !entry.thumbnail) {
			entry.thumbnail = dataUrl;
			announceThumbnail(entry);
		}
	}

	/** Push a finished thumbnail to the open popup (via the background,
	    which tags it with our frame id so the popup can match the row).
	    The thumbnail is already stored in the entry, so the next popup
	    open gets it from the list even if no popup was open just now. */
	function announceThumbnail(entry) {
		if (entry.thumbAnnounced) return;
		entry.thumbAnnounced = true;
		chrome.runtime.sendMessage({
			type: 'videoThumbnailReady',
			id: entry.id,
			thumbnail: entry.thumbnail,
		}).catch(() => { });
	}

	/** Wait (event-driven, with a timeout) until the video has its first
	    frame, then draw it. `entry.thumbWait` holds the settle function so
	    a refresh can drop the wait when the source changes or the element
	    goes away — calling it gives up without drawing. */
	function startThumbWait(entry) {
		const video = entry.el;
		let settled = false;
		let timer = 0;
		const onEvent = () => settle(true);
		const settle = (draw) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			for (const ev of ['loadeddata', 'canplay', 'error', 'abort']) {
				video.removeEventListener(ev, onEvent);
			}
			if (entry.thumbWait === settle) entry.thumbWait = null;
			if (draw) drawEntryThumbnail(entry);
		};
		entry.thumbWait = settle;
		timer = setTimeout(() => settle(false), THUMB_WAIT_MS);
		for (const ev of ['loadeddata', 'canplay', 'error', 'abort']) {
			video.addEventListener(ev, onEvent);
		}
	}

	function cancelThumbWait(entry) {
		if (entry.thumbWait) {
			try { entry.thumbWait(); } catch { }
			entry.thumbWait = null;
		}
	}

	/** Kick off a non-blocking thumbnail for an entry that has none yet.
	    Safe to call repeatedly (refresh runs often). */
	function startThumbnailCapture(entry) {
		if (entry.thumbnail) return;
		const video = entry.el;
		if (video.readyState >= 2) {
			drawEntryThumbnail(entry);
			if (entry.thumbnail) { cancelThumbWait(entry); return; }
			if (!entry.src.startsWith('blob:')) return; // tainted canvas: the popup's byte-prefix path covers it
		} else if (!entry.src.startsWith('blob:')) {
			return; // not loaded yet and not a blob: the popup's byte-prefix path covers it
		}
		if (entry.thumbWait) return;
		startThumbWait(entry);
	}


	/* ---------- list filters (from the settings page) ----------
	   hideHidden — skip players with no on-screen box (display: none, a
	   hidden iframe, a 0×0 player): ads, preloaded background media — and
	   players that have no source yet (a source that appears on a later
	   scan re-includes the row; the predicate is re-evaluated every refresh).
	   Off by default. The content script applies it to its own list AND to
	   the badge count (hiddenByPrefs, so both agree with what the popup
	   shows); the popup additionally applies hideDuplicates (it is the only
	   place that sees several frames at once). The values are cached: the
	   list must not wait on a storage read, and a change from the options
	   page arrives through the onChanged listener below. */
	let listPrefs = { hideHidden: false, hideDuplicates: false };
	// The rest of the settings the content script needs: live mode (push
	// new videos to the open popup) and the naming / audio options the
	// right-click context-menu download applies (the popup is not
	// involved on that path, so it reads them here — same values, the
	// options page wrote them once).
	let pageSettings = {
		liveMode: false,
		fullCapture: false,
		audioOnly: false,
		audioFormat: 'wav',
		siteFolders: false,
		filenamePattern: '',
	};

	function setListPrefs(s) {
		s = s && typeof s === 'object' ? s : {};
		listPrefs = {
			hideHidden: !!s.hideHidden,
			hideDuplicates: !!s.hideDuplicates,
		};
		pageSettings = {
			liveMode: !!s.liveMode,
			fullCapture: !!s.fullCapture,
			audioOnly: !!s.audioOnly,
			audioFormat: s.audioFormat === 'mp3' ? 'mp3' : 'wav',
			siteFolders: !!s.siteFolders,
			filenamePattern: typeof s.filenamePattern === 'string' ? s.filenamePattern : '',
		};
	}

	if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
		try {
			chrome.storage.local.get('settings').then(({ settings }) => {
				setListPrefs(settings);
				refreshVideoState();
				notifyChange();
			}).catch(() => { });
		} catch { }
		if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
			try {
				chrome.storage.onChanged.addListener((changes, area) => {
					if (area !== 'local' || !changes.settings) return;
					const nv = changes.settings.newValue || {};
					setListPrefs(nv);
					// A blocklist change can turn this page on or off.
					if (typeof nv.blockedSites !== 'undefined') {
						setSiteBlocked(hostInBlocklist(nv.blockedSites));
					}
					// Refresh the list + badge unless the page is off —
					// setSiteBlocked(false) already re-armed it, and
					// notifyChange() debounces the double call.
					if (!siteBlocked) {
						refreshVideoState();
						notifyChange();
					}
				});
			} catch { }
		}
	}

	/** How many of the current videos pass the list filters — what the
	    badge counts, so it never advertises videos the popup won't show. */
	function countVisibleVideos() {
		let n = 0;
		for (const entry of videoState.values()) {
			if (hiddenByPrefs(entry)) continue;
			n++;
		}
		return n;
	}

	/* ---------- keep the toolbar icon up to date ---------- */

	let notifyTimer = 0;
	function notifyChange() {
		if (notifyTimer) return;
		notifyTimer = setTimeout(() => {
			notifyTimer = 0;
			if (siteBlocked) return; // off on this site: no badge
			refreshVideoState(); // keep the in-memory list in step with the DOM
			chrome.runtime.sendMessage({ type: 'videosChanged', count: countVisibleVideos() }).catch(() => { });
			pushLiveAdditions(); // live mode: new rows for the open popup
		}, 250);
	}

	/* ---------- live mode ----------
	   With live mode on, the list the popup sees keeps growing: an entry is
	   pushed (through the background, which tags it with this frame's id)
	   the first time it is VISIBLE and has not been pushed before, and the
	   popup appends a row for it without re-rendering. That is what lets a
	   source-less video join the list the moment a source appears — it is
	   visible now and has not been pushed — while an entry already in the
	   list the popup took is pushed at most once (the popup dedupes by video
	   id as a backstop), and a plain re-scan of an unchanged set pushes
	   nothing. The "hide hidden" filter applies to the pushes too — the
	   popup would drop such rows anyway. */
	let pushedLiveIds = new Set(); // ids already pushed (or in the taken list)

	function pushLiveAdditions() {
		if (!pageSettings.liveMode) return;
		for (const entry of videoState.values()) {
			if (hiddenByPrefs(entry)) continue; // hidden: the popup would not show it
			if (pushedLiveIds.has(entry.id)) continue; // already accounted for
			pushedLiveIds.add(entry.id); // claim it so it is never pushed twice
			try {
				chrome.runtime.sendMessage({ type: 'videoLiveAdded', video: snapshotOne(entry) }).catch(() => { });
			} catch { /* no background (tests) */ }
		}
	}

	observeDocument(); // light-DOM mutations refresh the list (shadow roots get their own)

	/* ---------- site blocklist (from the settings page) ----------
	   On a blocked site the extension is off: no list, no badge, no
	   downloads. The check needs the settings (an async storage read), so
	   the script starts up normally and shuts itself down as soon as the
	   answer arrives — on a blocked site that is a few milliseconds, and
	   the shutdown removes everything that could observe or leave the
	   page (the MSE capture listener, the mutation observer, the state).
	   The popup shows the same state from its own settings read, and the
	   background keeps the icon off for blocked tabs. */
	let siteBlocked = false;

	function hostInBlocklist(hosts) {
		if (!pageHost) return false;
		return (hosts || []).some((b) => {
			b = String(b).toLowerCase();
			if (!b) return false;
			return pageHost === b || pageHost.endsWith('.' + b);
		});
	}

	function setSiteBlocked(blocked) {
		if (siteBlocked === blocked) return;
		siteBlocked = blocked;
		if (blocked) {
			// Shed everything that could observe the page or feed data
			// to the extension, and clear what we have already collected
			// — including the disk capture files (no captured data may
			// outlive a blocked page).
			disconnectObservers();
			try { window.removeEventListener('message', onMseMessage); } catch { }
			teardownAllCaptures().catch(() => { });
			for (const entry of videoState.values()) cancelThumbWait(entry);
			videoState.clear();
			// Clear the badge in case the startup notification got there
			// before this answer did.
			try { chrome.runtime.sendMessage({ type: 'videosChanged', count: 0 }).catch(() => { }); } catch { }
		} else {
			// Re-arm (the site was unblocked while this page was open): the
			// document observer comes back, and the next refresh re-adopts
			// every shadow root that still exists.
			try {
				window.addEventListener('message', onMseMessage);
				observeDocument();
			} catch { }
			refreshVideoState();
			notifyChange();
		}
	}

	async function loadSiteBlock() {
		let hosts = null;
		try {
			if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
				&& typeof chrome.storage.local.get === 'function') {
				const { settings } = await chrome.storage.local.get('settings');
				hosts = (settings && Array.isArray(settings.blockedSites)) ? settings.blockedSites : null;
			}
		} catch { hosts = null; }
		if (hosts) setSiteBlocked(hostInBlocklist(hosts));
	}

	/* ---------- downloading ---------- */

	/** True when a failed transfer was CANCELED by the user. Unlike an
	    ordinary failure, a cancellation must stop the strategy chain —
	    falling through would just start another download of the same
	    video. All cancel paths (stream result, chrome.downloads.cancel,
	    the background fetch flag) surface with this message. */
	const isCanceledError = (e) => /cancel/i.test(String((e && e.message) || e || ''));

	/** True when a failed fetch looks like a TRANSIENT network problem
	    (a dropped connection, a timeout) — worth ONE immediate retry
	    before falling through to the next strategy. Cancellations and
	    hard errors (401/403/404/410, CORS) never match: a 403 is not
	    going to become a 200 on a second request. */
	const isTransientError = (e) => {
		const raw = String((e && e.message) || e || '');
		if (/cancel/i.test(raw)) return false; // a user stop is never retried
		if (/\b(401|403|404|410|413)\b/.test(raw)) return false;
		if (/failed to fetch|load failed|network error|timed? ?out|timeout|ECONN\w+|ETIMEDOUT|socket/i.test(raw)) return true;
		const m = raw.match(/HTTP\s+(\d{3})/i);
		if (m) return m[1] === '408' || m[1] === '429' || m[1][0] === '5';
		return false;
	};

	/** How long to wait before the one automatic retry. Overridable from
	    tests via a sandbox global (so they do not really wait). */
	const RETRY_DELAY_MS = (typeof __RETRY_DELAY_MS === 'number' && __RETRY_DELAY_MS >= 0)
		? __RETRY_DELAY_MS
		: 2000;

	/** Run `fn` once; on a TRANSIENT failure, wait a beat and retry ONE
	    time. A canceled or hard failure is rethrown at once, so the
	    strategy chain keeps its normal fall-through to the next path. */
	async function withTransientRetry(fn) {
		try {
			return await fn();
		} catch (e) {
			if (!isTransientError(e)) throw e;
			await sleep(RETRY_DELAY_MS + Math.floor(Math.random() * 250)); // jitter
			return await fn(); // the second failure is the final one
		}
	}

	/* ---------- full capture (opt-in, MSE streams) ----------
	   The MSE capture holds only the segments the player has buffered;
	   for a stream the user has not watched to the end, the rest is
	   missing. The fix is to make the player fetch it: mute the element
	   (autoplay policy), run it at high rate, and hop the playhead past
	   the buffered edge in steps — each hop forces the player to request
	   (and append) the next segments. Stop when the buffer covers the
	   whole timeline, the player stops making progress, or the timeout
	   elapses; the element's state (mute / rate / pause) is restored. */

	const FULL_CAPTURE_TIMEOUT_MS = 60 * 1000; // give up driving after a minute
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	function bufferedEnd(video) {
		try {
			const b = video.buffered;
			if (!b || !b.length) return null;
			const end = b.end(b.length - 1);
			return Number.isFinite(end) ? end : null;
		} catch { return null; }
	}

	function bufferedCovers(video, duration) {
		try {
			const b = video.buffered;
			if (!b || !b.length) return false;
			if (b.start(0) > 1) return false; // a gap at the start: not the whole file
			return b.end(b.length - 1) >= duration - 1;
		} catch { return false; }
	}

	/** Drive `entry`'s player through the remaining timeline. Resolves
	    true when the buffer covers the whole duration. `isCanceled()` is
	    polled each step (a cancel during the drive aborts the download).
	    `onTick` (optional) is called each loop pass — the download path
	    uses it to report the growing capture as progress. Live streams
	    (no finite duration) get a single nudge to the live edge — there is
	    no "rest" to capture. */
	async function driveFullCapture(entry, isCanceled, onTick) {
		const video = entry.el;
		if (!video) return false;
		const duration = Number.isFinite(video.duration) ? video.duration : null;
		if (!duration || duration <= 0) return false; // no timeline to drive against

		let wasPaused = true, origMuted = false, origRate = 1;
		try { wasPaused = video.paused; } catch { }
		try { origMuted = video.muted; } catch { }
		try { origRate = video.playbackRate; } catch { }
		video.muted = true; // muted autoplay is allowed without a gesture
		try {
			const maxRate = (Number.isFinite(video.maxPlaybackRate) && video.maxPlaybackRate > 1)
				? video.maxPlaybackRate : 16;
			video.playbackRate = Math.min(16, maxRate);
			const p = video.play();
			if (p && p.catch) p.catch(() => { });
		} catch { /* a player without play(): the seeks still fetch segments */ }

		const deadline = Date.now() + FULL_CAPTURE_TIMEOUT_MS;
		let stalled = 0;
		let lastEnd = -1;
		try {
			while (Date.now() < deadline) {
				if (isCanceled && isCanceled()) throw new Error('Download was canceled.');
				if (bufferedCovers(video, duration)) break;
				const end = bufferedEnd(video);
				const from = end == null ? 0 : Math.min(end, duration - 0.5);
				// Hop ahead: to show that point the player must fetch the
				// segments in between and append them to the MediaSource.
				const hop = Math.max(1, (duration - from) * 0.05);
				try { video.currentTime = Math.min(duration - 0.5, from + hop); } catch { }
				await sleep(600);
				const now = bufferedEnd(video);
				if (now == null || now - lastEnd < 0.5) {
					if (++stalled > 12) break; // the player is not fetching: stop driving
				} else {
					stalled = 0;
				}
				lastEnd = now == null ? lastEnd : now;
				if (onTick) { try { onTick(); } catch { } // progress reporting must never kill the drive
				}
			}
		} finally {
			try {
				video.playbackRate = origRate;
				video.muted = origMuted;
				if (wasPaused) video.pause();
			} catch { }
		}
		return bufferedCovers(video, duration);
	}

	const newJobId = () =>
		(typeof crypto !== 'undefined' && crypto.randomUUID)
			? crypto.randomUUID()
			: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

	/** Fetch `url` in the page context. When `report(received, total)` is
	    given, the body is read through its stream so each read can be
	    reported as download progress — res.blob() would buffer the whole
	    file with no progress in between. */
	async function fetchVideo(url, report) {
		let res;
		try {
			res = await fetch(url, { credentials: 'include', cache: 'no-store' });
		} catch {
			res = await fetch(url, { cache: 'no-store' });
		}
		if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);

		const canStream = !!(res.body && typeof res.body.getReader === 'function');
		if (!canStream) {
			const blob = await res.blob();
			if (!blob.size) throw new Error('The video returned an empty body.');
			return blob;
		}

		const total = Number((res.headers && res.headers.get('content-length')) || 0);
		const parts = [];
		let received = 0;
		const reader = res.body.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || !value.byteLength) continue;
			parts.push(value);
			received += value.byteLength;
			if (report) report(received, total);
		}
		const blob = new Blob(parts, { type: (res.headers && res.headers.get('content-type')) || '' });
		if (!blob.size) throw new Error('The video returned an empty body.');
		return blob;
	}

	function bytesToBase64(bytes) {
		let bin = '';
		const CHUNK = 0x8000; // keep fromCharCode.apply under the arg-count limit
		for (let i = 0; i < bytes.length; i += CHUNK) {
			bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
		}
		return btoa(bin);
	}

	/** Open the chunk-stream job (downloadStart + the long-lived port)
	    and ship the bytes of `nextChunk` (an async iterable of Uint8Array)
	    until it is exhausted, then `done`. The port's `result` message
	    settles the promise. Sources: an in-memory chunk list (the fallback
	    path and in-page fetches) or a capture file in the page's storage
	    bucket (the audio decode of a disk capture). videoId lets the
	    background attribute progress to the right row; audioOnly /
	    alsoAudio / title / host ride downloadStart as before (audio decode
	    at the end, ID3 tags for an MP3). */
	function shipViaPort(nextChunk, total, mime, filename, videoId, audioOnly, entry, alsoAudio) {
		const jobId = newJobId();
		// The chunk-stream job's full parameters — the background logs the
		// same set on receipt, so the two lines pair up per job id.
		console.log(`[video-dl content] download job ${jobId}: total=${total} byte(s), mime="${mime}", filename="${filename}", videoId=${videoId}, audioOnly=${!!audioOnly}, alsoAudio=${!!alsoAudio}, title=${JSON.stringify(entry ? entry.title || null : null)}, host=${JSON.stringify(pageHost)}`);
		return chrome.runtime
			.sendMessage({
				type: 'downloadStart', jobId, total, mime, filename, videoId,
				audioOnly: !!audioOnly,
				alsoAudio: !!alsoAudio,
				title: entry ? entry.title : null,
				host: pageHost,
			})
			.then(() => new Promise((resolve, reject) => {
				const port = chrome.runtime.connect({ name: 'videoStream' });
				let settled = false;
				// Correlate with the job: connectInfo accepts only `name`
				// (extra props are rejected), and props set on the port
				// object stay in this realm — so the id rides as the
				// first message, always before the first chunk.
				port.postMessage({ type: 'hello', jobId });

				port.onMessage.addListener((msg) => {
					if (!msg || msg.type !== 'result' || settled) return;
					settled = true;
					try { port.disconnect(); } catch { }
					if (msg.ok) resolve(msg);
					else reject(new Error(msg.error || 'Download failed'));
				});
				port.onDisconnect.addListener(() => {
					if (!settled) {
						settled = true;
						reject(new Error('Lost connection to the extension (did it reload?)'));
					}
				});

				// Some browsers mangle typed arrays in postMessage (they
				// arrive as plain objects), so each chunk also carries a
				// base64 copy that the background decodes if the raw bytes
				// are unusable.
				(async () => {
					try {
						for await (const chunk of nextChunk) {
							port.postMessage({ type: 'chunk', data: chunk, dataB64: bytesToBase64(chunk) });
						}
						port.postMessage({ type: 'done' });
					} catch (err) {
						if (!settled) {
							settled = true;
							// A ship failure (a refused segment fetch, a
							// dropped body) means the job can never
							// finish — tell the background to drop it
							// (its cancel handler frees the job and
							// disconnects) instead of leaking it, then
							// surface the error to the caller.
							try { port.postMessage({ type: 'cancel' }); } catch { }
							try { port.disconnect(); } catch { }
							reject(err);
						}
					}
				})();
			}));
	}

	/** Ship an in-memory chunk list (the previous behavior, unchanged). */
	function streamDownload(chunks, total, mime, filename, videoId, audioOnly, entry, alsoAudio) {
		return shipViaPort(
			(async function* () { for (const c of chunks) yield c; })(),
			total, mime, filename, videoId, audioOnly, entry, alsoAudio);
	}

	/** The bytes of `file` in CHUNK_SIZE slices (an async iterable). */
	async function* fileSlices(file, size) {
		for (let off = 0; off < size; off += CHUNK_SIZE) {
			const end = Math.min(off + CHUNK_SIZE, size);
			const buf = await file.slice(off, end).arrayBuffer();
			yield new Uint8Array(buf);
		}
	}

	/** Ship a capture file (the page's storage bucket) to the background
	    — used for an audio-only / also-audio decode of a disk capture,
	    where the background needs the bytes for its own decodeAudioData. */
	function streamFileDownload(file, size, mime, filename, videoId, audioOnly, entry, alsoAudio) {
		return shipViaPort(fileSlices(file, size), size, mime, filename, videoId, audioOnly, entry, alsoAudio);
	}

	/** Fetch `url` in the page context and ship the whole file to the
	    background in chunks. Used for blob:/data: URLs (only readable
	    there) and as a fallback for direct http(s) URLs (best Referer
	    fidelity). `report` (optional) is called with (received, total) as
	    the body is read, so the popup's progress bar tracks the fetch.
	    `audioOnly` / `alsoAudio` ride the downloadStart message (the
	    background decodes the audio track at the end). */
	async function fetchAndShip(url, filename, videoId, report, audioOnly, entry, alsoAudio) {
		const blob = await fetchVideo(url, report);
		const mime = blob.type || 'application/octet-stream';
		const buffer = await blob.arrayBuffer();
		const chunks = [];
		for (let i = 0; i < buffer.byteLength; i += CHUNK_SIZE) {
			chunks.push(new Uint8Array(buffer, i, Math.min(CHUNK_SIZE, buffer.byteLength - i)));
		}
		await streamDownload(chunks, buffer.byteLength, mime, filename, videoId, audioOnly, entry, alsoAudio);
	}

	/** Fetch a manifest's TEXT in the page context (the page's own
	    identity: its Referer, cookies and session ride the request — a
	    CDN that hotlink-checks them accepts this where the worker's
	    extension-context fetch is refused with a 403). The worker parses
	    the text (a string survives the messaging boundary; binary would
	    not). */
	async function fetchManifestText(url) {
		let res;
		try {
			res = await fetch(url, { credentials: 'include', cache: 'no-store' });
		} catch {
			res = await fetch(url, { cache: 'no-store' });
		}
		if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
		const text = await res.text();
		if (!String(text || '').trim()) throw new Error('The stream manifest is empty.');
		return text;
	}

	/** The plan's segments, in order, as an async iterable of byte
	    chunks: each segment is fetched IN THE PAGE CONTEXT (the same
	    identity as the player's own segment requests — the hotlink gate
	    the worker's fetch fails passes here), its body read streaming in
	    slices. A BYTERANGE init (an #EXT-X-MAP slice of a shared init
	    file) fetches only that slice, like the worker's path.

	    The FIRST segment is the init (ftyp+moov): a live muxer writes the
	    moov's durations as zero, so the save would play but show "no
	    length". It is buffered whole (it is small) and the stream's real
	    duration is written into it before the bytes ship — the same rule
	    the worker's path applies. */
	async function* segmentSlices(segments) {
		const totalSeconds = (segments || []).reduce((n, s) => n + (Number(s && s.duration) || 0), 0);
		let didInit = false;
		for (const seg of segments) {
			if (!seg || typeof seg.url !== 'string') continue;
			const rangeHeaders = seg.initRange
				? { Range: `bytes=${seg.initRange.start}-${seg.initRange.end}` }
				: undefined;
			let res;
			try {
				res = await fetch(seg.url, { credentials: 'include', cache: 'no-store', headers: rangeHeaders });
			} catch {
				res = await fetch(seg.url, { cache: 'no-store', headers: rangeHeaders });
			}
			if (!res.ok) throw new Error(`Segment fetch failed: HTTP ${res.status}`);
			if (!didInit) {
				didInit = true;
				const buf = await res.arrayBuffer();
				const u8 = new Uint8Array(buf);
				if (totalSeconds > 0) {
					try {
						const fmp4 = (typeof globalThis !== 'undefined' ? globalThis : window).PageVideoDlFmp4;
						if (fmp4 && typeof fmp4.patchDuration === 'function') fmp4.patchDuration(u8, totalSeconds);
					} catch { /* best-effort: the save still ships, just without a length */ }
				}
				if (u8.byteLength) yield u8;
				continue;
			}
			if (res.body && typeof res.body.getReader === 'function') {
				const reader = res.body.getReader();
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					if (value && value.byteLength) yield value;
				}
			} else {
				const buf = await res.arrayBuffer();
				if (buf.byteLength) yield new Uint8Array(buf);
			}
		}
	}

	/** Ship a worker-resolved segment plan: the segments are fetched in
	    the page context (option A — the identity a hotlink-gated CDN
	    accepts) and the bytes stream to the background over the usual
	    chunk job. The job's save funnel (folder, conflict, save-as, audio
	    decode, history, sound) is the background's, unchanged. */
	function shipSegments(plan, entry) {
		const segments = Array.isArray(plan && plan.segments) ? plan.segments : [];
		if (!segments.length) {
			return Promise.reject(new Error('The stream playlist has no segments.'));
		}
		console.log(`[video-dl content] page-context stream: ${segments.length} segment(s) -> "${plan.filename}"`);
		return shipViaPort(
			segmentSlices(segments),
			Number(plan.total) || 0,
			String(plan.mime || 'application/octet-stream'),
			String(plan.filename || 'video'),
			plan.videoId != null ? plan.videoId : null,
			!!plan.audioOnly, entry, !!plan.alsoAudio);
	}

	/** Progress callback for the in-page fetch path: the content script
	    is the only one that sees those bytes, so it reports them to the
	    background, which relays them to the open popup tagged with our
	    frame id (the popup matches rows by frame id + video id, and a
	    content script cannot address the popup directly). Throttled to
	    ~10 ticks/s; the final tick always goes out. */
	function makeProgressReporter(entry) {
		let lastSent = 0;
		return (received, total) => {
			const now = Date.now();
			const final = total > 0 && received >= total;
			if (!final && now - lastSent < 100) return;
			lastSent = now;
			chrome.runtime.sendMessage({
				type: 'videoProgressReport',
				videoId: entry.id,
				received, total,
			}).catch(() => { }); // no popup open: progress is a UI concern only
		};
	}

	/** Tell the popup (via the background relay, which tags it with our
	    frame id) that a download started / finished / failed. This keeps
	    the popup in step even when it did not initiate the download — e.g.
	    it was reopened mid-download: the button and progress bar still
	    reach their end state. The initiating popup applies the same state
	    from its own message response; applying it twice is harmless. */
	function announceDownloadState(entry) {
		chrome.runtime.sendMessage({
			type: 'videoDownloadState',
			id: entry.id,
			status: { ...entry.status },
		}).catch(() => { });
	}

	/* ---------- subtitles (textTracks -> WebVTT) ----------
	   The popup offers "save subtitles" only when a video has textTracks
	   (see hasSubtitles in the list). The actual .vtt is produced here, in
	   the page, because only this context can read the element's cues:
	     1) primary — serialize the track's cues (the textTracks content);
	     2) fallback — fetch the <track>'s src (the canonical .vtt file)
	        when the cues never populated (some players don't expose them).
	   A track that yields nothing is dropped, so the popup only gets real
	   content to save. */

	/** A WebVTT timestamp from seconds (h:mm:ss.mmm, hours only when > 0).
	    Rounding is done on the TOTAL milliseconds first: rounding the
	    fractional part in isolation can carry over (59.99996 s -> ms 1000),
	    which is not a valid WebVTT timestamp (the spec is h:mm:ss.mmm with
	    ms 000-999) and breaks strict parsers. */
	function vttTime(t) {
		t = Math.max(0, Number(t) || 0);
		const totalMs = Math.round(t * 1000);
		const ms = totalMs % 1000;
		const totalSec = Math.floor(totalMs / 1000);
		const s = totalSec % 60;
		const m = Math.floor(totalSec / 60) % 60;
		const h = Math.floor(totalSec / 3600);
		const p2 = (n) => String(n).padStart(2, '0');
		return `${h ? p2(h) + ':' : ''}${p2(m)}:${p2(s)}.${String(ms).padStart(3, '0')}`;
	}

	function serializeCuesToVTT(cues) {
		if (!cues || !cues.length) return '';
		const lines = ['WEBVTT', ''];
		for (let i = 0; i < cues.length; i++) {
			const c = cues[i];
			if (!c) continue;
			lines.push(`${vttTime(c.startTime)} --> ${vttTime(c.endTime)}`);
			lines.push(String(c.text || '').replace(/\r\n?/g, '\n'));
			lines.push('');
		}
		return lines.join('\n');
	}

	/** Resolve when the track's cues have loaded (readyState 1), errored
	    (2), or the timeout elapses — whichever comes first. */
	function waitTrackReady(track, timeoutMs) {
		return new Promise((resolve) => {
			if (track.readyState === 1) { resolve(true); return; }
			let done = false;
			const finish = (ok) => {
				if (done) return;
				done = true;
				try { clearTimeout(timer); } catch { }
				try { track.removeEventListener('load', onReady); } catch { }
				try { track.removeEventListener('addcuechange', onReady); } catch { }
				resolve(ok);
			};
			const onReady = () => {
				if (track.readyState === 1) finish(true);
				else if (track.readyState === 2) finish(false);
			};
			const timer = setTimeout(() => finish(track.readyState === 1), timeoutMs);
			try { track.addEventListener('load', onReady); } catch { }
			try { track.addEventListener('addcuechange', onReady); } catch { }
		});
	}

	/** The video's subtitle tracks, each as { label, lang, text } with a
	    non-empty .vtt body. Tracks without usable content are dropped. */
	async function getSubtitlesForVideo(entry) {
		const video = entry.el;
		let tracks = null;
		try { tracks = video.textTracks; } catch { tracks = null; }
		if (!tracks || !tracks.length) return [];
		let trackEls = [];
		try { trackEls = Array.from(video.querySelectorAll('track')); } catch { trackEls = []; }
		const out = [];
		for (let i = 0; i < tracks.length; i++) {
			const track = tracks[i];
			if (!track) continue;
			const label = track.label || '';
			const lang = track.language || (trackEls[i] && trackEls[i].srclang) || '';
			let text = '';
			// 1) Serialize the cues (the textTracks content).
			try {
				const prevMode = track.mode;
				if (track.mode === 'disabled') track.mode = 'hidden'; // force cue loading
				await waitTrackReady(track, 2000);
				if (track.cues && track.cues.length) text = serializeCuesToVTT(track.cues);
				track.mode = prevMode;
			} catch { }
			// 2) Fallback: fetch the <track>'s src (the canonical .vtt).
			if (!text.trim() && trackEls[i] && trackEls[i].src) {
				try {
					const res = await fetch(trackEls[i].src, { credentials: 'include', cache: 'no-store' });
					if (res.ok) {
						const t = await res.text();
						if (t.trim()) text = t;
					}
				} catch { }
			}
			if (text.trim()) out.push({ label: label || `Track ${i + 1}`, lang, text });
		}
		return out;
	}

	/** An "also save audio" save can succeed for the video yet fail to
	    decode the audio; the background reports that as `audioError`.
	    Carry it into the row's result so the popup can surface it. */
	function withAudioError(base, result) {
		return (result && result.audioError)
			? { ...base, audioError: result.audioError }
			: base;
	}

	/** Save a SEALED capture (see sealCapture). Disk path: the video goes
	    through the background's chrome.downloads funnel via the file's
	    object URL — a page-origin blob: URL that the downloads API
	    resolves in the browser process — and an audio-only / also-audio
	    save streams the file's bytes back through the chunk port for the
	    background's own decodeAudioData. In-memory fallback path (no
	    storage bucket in this environment): the old chunk stream, with the
	    audio flags riding downloadStart as before. */
	async function saveCaptured(rec, sealed, mime, filename, entry, audioOnly, alsoAudio) {
		if (sealed.onDisk) {
			const url = URL.createObjectURL(sealed.file.slice(0, sealed.size));
			try {
				if (audioOnly) {
					// Audio-only: the background decodes the track — it
					// needs the bytes, so they are streamed back.
					const r = await streamFileDownload(sealed.file, sealed.size, mime, filename, entry.id, true, entry, false);
					return withAudioError({ ok: true, source: 'media-source' }, r);
				}
				const vres = await chrome.runtime.sendMessage({
					type: 'saveCapture',
					url,
					size: sealed.size,
					mime,
					filename,
					videoId: entry.id,
					title: entry.title,
					host: pageHost,
				});
				if (!vres || !vres.ok) {
					throw new Error((vres && vres.error) || 'The capture save failed.');
				}
				if (alsoAudio) {
					// The video is saved; now the separate audio file (its
					// bytes are streamed back for the decode). A decode
					// failure must not hide the video save — the same
					// audioError contract as the background's path.
					try {
						const r = await streamFileDownload(sealed.file, sealed.size, mime, filename, entry.id, true, entry, false);
						return withAudioError({ ok: true, source: 'media-source' }, r);
					} catch (e) {
						return { ok: true, source: 'media-source', audioError: (e && e.message) || String(e) };
					}
				}
				return { ok: true, source: 'media-source' };
			} finally {
				try { URL.revokeObjectURL(url); } catch { }
			}
		}
		// In-memory fallback (no storage bucket in this environment):
		// the previous chunk-stream behavior, unchanged.
		const buffer = await sealed.blob.arrayBuffer();
		const chunks = [];
		for (let i = 0; i < buffer.byteLength; i += CHUNK_SIZE) {
			chunks.push(new Uint8Array(buffer, i, Math.min(CHUNK_SIZE, buffer.byteLength - i)));
		}
		const result = await streamDownload(chunks, buffer.byteLength, mime, filename, entry.id, audioOnly, entry, alsoAudio);
		return withAudioError({ ok: true, source: 'media-source' }, result);
	}

	/** Update the download status in the state, then do the transfer.
	    The status outlives the popup: a download that is still running
	    (or finished / failed) while the popup was closed is shown correctly
	    on the next open. */
	async function downloadVideo(id, opts) {
		// The request exactly as it arrived (a popup row or the right-click
		// menu) — the filename here is the name that must land on disk, so
		// it is the first thing to check when a saved file is misnamed.
		console.log(`[video-dl content] download requested: id=${id} filename="${(opts && opts.filename) || 'video'}" audioOnly=${!!(opts && opts.audioOnly)} alsoAudio=${!!(opts && opts.alsoAudio)} fullCapture=${!!(opts && opts.fullCapture)}${opts && opts.srcOverride ? ` srcOverride=${opts.srcOverride}` : ''}`);
		const entry = videoState.get(id);
		if (!entry) throw new Error('That video element is no longer on the page.');
		if (entry.status.state === 'downloading') {
			if (!entry.cancelRequested) {
				throw new Error('A download for this video is already running.');
			}
			// A cancel is in flight: the in-flight attempt (e.g. a
			// full-capture drive) is still stopping — it settles within a
			// second or two. Wait for it, then start fresh: a "retry" right
			// after "cancel" is the normal flow, not an error.
			const waitDeadline = Date.now() + 5000;
			while (entry.status.state === 'downloading' && Date.now() < waitDeadline) {
				await new Promise((r) => setTimeout(r, 100));
			}
			if (entry.status.state === 'downloading') {
				throw new Error('A download for this video is already running.');
			}
		}
		// Fresh start: a cancel from a previous attempt does not count.
		entry.cancelRequested = false;

		entry.status = {
			state: 'downloading',
			filename: (opts && opts.filename) || 'video',
			error: null, source: null,
		};
		announceDownloadState(entry);
		try {
			const extra = await performDownload(entry, opts);
			entry.status.state = 'done';
			entry.status.source = (extra && extra.source) || null;
			console.log(`[video-dl content] download finished: "${entry.status.filename}" via ${entry.status.source}`);
			announceDownloadState(entry);
			return extra;
		} catch (e) {
			entry.status.state = 'error';
			entry.status.error = (e && e.message) || String(e);
			console.warn(`[video-dl content] download failed: "${entry.status.filename}" — ${entry.status.error}`);
			announceDownloadState(entry);
			// Backstop notification: this catch is the single place where a
			// download's FINAL failure is known (every strategy has been
			// exhausted), so a failed download must reach the user even when
			// the background never completed a save to notify about (a
			// blob:/data: fetch that failed, a dropped chunk stream). The
			// background dedups against its own notice for the same video,
			// and a canceled download (a deliberate stop) stays quiet.
			if (!isCanceledError(e)) {
				try {
					chrome.runtime.sendMessage({
						type: 'downloadFailedNotify',
						videoId: entry.id,
						filename: entry.status.filename,
						error: entry.status.error,
					}).catch(() => { });
				} catch { /* no background to notify */ }
			}
			throw e;
		}
	}

	async function performDownload(entry, opts) {
		const video = entry.el;

		// The row's source picker may have chosen a specific source; it
		// wins over resolveSrc (which silently takes the first).
		const src = (opts && opts.srcOverride)
			? String(opts.srcOverride)
			: resolveSrc(video);
		if (!src) throw new Error('This video has no source yet. If it is streaming, play it briefly and try again.');
		const filename = opts.filename || 'video';
		const audioOnly = !!(opts && opts.audioOnly);
		const alsoAudio = !!(opts && opts.alsoAudio);
		const report = makeProgressReporter(entry);

		// 1) MediaSource blob: use the segments captured from appendBuffer.
		//    They live in a file in the page's storage bucket (disk-backed,
		//    no cap, no partial capture): seal the file, hand its object
		//    URL to the background for the video save (the
		//    chrome.downloads funnel — folder, conflicts, save-as, history
		//    and sound all apply), and stream the bytes back for an
		//    audio-only / also-audio decode.
		const rec = src.startsWith('blob:') ? mseStore.get(src) : undefined;
		if (rec && rec.bytes > 0) {
			console.log(`[video-dl content] strategy 1 (MediaSource capture, ${rec.bytes} bytes) for "${filename}"`);
			// Full capture (opt-in per video / settings): drive the player
			// through the remaining timeline first, so the MediaSource ends
			// up with the whole stream, not just what was buffered. A cancel
			// during the drive aborts the download; a player that resists
			// just means we ship what we already have. Each pass reports
			// the growing capture (the bar runs indeterminate — the total
			// is unknown until the save starts).
			if (opts && opts.fullCapture) {
				const tick = () => {
					const r = mseStore.get(src) || rec;
					report(r.bytes, 0);
				};
				try {
					await driveFullCapture(entry, () => entry.cancelRequested, tick);
				} catch (e) {
					if (isCanceledError(e)) throw e;
					console.warn('[video-dl content] full capture drive failed, using what was captured:', (e && e.message) || e);
				}
			}
			const fresh = mseStore.get(src) || rec; // the drive may have appended more
			const mime = (fresh.mimeType || 'video/mp4').split(';')[0].trim();
			const sealed = await sealCapture(fresh);
			if (!sealed.size) {
				throw new Error('The capture is empty — play the video briefly so the stream has data, then try again.');
			}
			// The capture file is KEPT no matter what: a "download again"
			// re-saves it without re-driving the player (a cancel or a
			// failed save must not throw the captured bytes away). The
			// file is freed when the player is removed, the site is
			// blocked, or the next page load cleans the stale bucket.
			return await saveCaptured(fresh, sealed, mime, filename, entry, audioOnly, alsoAudio);
		}

		// 2) Direct http(s) file: let the browser download the URL itself —
		//    initiation is instant (the file appears and grows in the
		//    download UI right away) and the bytes stream straight to disk
		//    instead of being buffered in memory first. The background
		//    enforces our filename (best-effort) and reports the final
		//    state; a failed/interrupted download falls through to the
		//    slower fallbacks below. videoId rides along so the background
		//    can push this download's progress to the popup.
		if (/^https?:/i.test(src)) {
			// An audio-only OR also-audio save cannot use the browser-driven
			// direct download (it would save the video file as-is with nowhere
			// to decode the audio track): fetch the bytes here and let the
			// background decode the audio track at the end.
			if (audioOnly || alsoAudio) {
				console.log(`[video-dl content] strategy 2a (page fetch + audio decode; audioOnly=${audioOnly}, alsoAudio=${alsoAudio}) for "${filename}"`);
				try {
					// A transient hiccup gets ONE retry before we fall
					// back to the background fetch (cancels / hard errors
					// throw straight through).
					const result = await withTransientRetry(() => fetchAndShip(src, filename, entry.id, report, audioOnly, entry, alsoAudio));
					return withAudioError({ ok: true, source: 'fetch' }, result);
				} catch (e) {
					if (isCanceledError(e)) throw e; // canceled: no fallbacks
					console.warn(`[video-dl content] page fetch for audio save failed (${(e && e.message) || e}) — falling back to background fetch`);
					// Cross-origin fetch blocked (CORS) -> the background
					// fetches the URL in the extension context and decodes
					// the audio track there. title / host ride along for the
					// ID3 tags of an MP3 save.
					try {
						const resp = await chrome.runtime.sendMessage({
							type: 'downloadViaBackground',
							url: src,
							filename,
							videoId: entry.id,
							audioOnly,
							alsoAudio,
							title: entry.title,
							host: pageHost,
						});
						if (resp && resp.ok) return withAudioError({ ok: true, source: 'background' }, resp);
						throw new Error((resp && resp.error) || 'Background download failed');
					} catch (bgErr) {
						throw new Error(`Could not save the video + audio: ${bgErr.message || bgErr}`);
					}
				}
			}

			console.log(`[video-dl content] strategy 2 (browser direct download) for "${filename}"`);
			let directErr = null;
			try {
				const resp = await chrome.runtime.sendMessage({
					type: 'downloadDirect', url: src, filename, videoId: entry.id,
				});
				if (resp && resp.ok) return { ok: true, source: 'direct' };
				directErr = (resp && resp.error) || 'Direct download failed';
			} catch (e) {
				directErr = (e && e.message) || String(e);
			}
			// A canceled direct download is final: the user does not want
			// the file, so the fallbacks must not start downloading it.
			if (directErr && isCanceledError(directErr)) throw new Error(directErr);
			console.warn(`[video-dl content] direct download failed (${directErr}) — falling back to page fetch`);

			// 3) Fallback: fetch from the page context (best Referer
			//    fidelity, keeps cookies) and ship the bytes to the
			//    background in chunks. A transient hiccup gets ONE retry
			//    before we fall back to the background fetch.
			try {
				await withTransientRetry(() => fetchAndShip(src, filename, entry.id, report, null, entry));
				return { ok: true, source: 'fetch' };
			} catch (e) {
				if (isCanceledError(e)) throw e; // canceled: no fallbacks
				console.warn(`[video-dl content] page fetch failed (${(e && e.message) || e}) — falling back to background fetch`);
				// 4) Cross-origin fetch blocked (CORS) -> let the background
				//    fetch the URL in the extension context. Saving via an
				//    object URL there guarantees our filename. title / host
				//    ride along for the ID3 tags of an MP3 save.
				try {
					const resp = await chrome.runtime.sendMessage({
						type: 'downloadViaBackground',
						url: src,
						filename,
						videoId: entry.id,
						title: entry.title,
						host: pageHost,
					});
					if (resp && resp.ok) return { ok: true, source: 'background' };
					throw new Error((resp && resp.error) || 'Background download failed');
				} catch (bgErr) {
					throw new Error(`Direct download failed (${directErr}) and the fallbacks failed too: ${bgErr.message || bgErr}`);
				}
			}
		}

		// 5) blob: (non-MSE) and data: URLs are only readable from the page
		//    context; ship their bytes to the background in chunks (the
		//    audioOnly / alsoAudio flags ride downloadStart, as on the
		//    other paths).
		if (src.startsWith('blob:') || src.startsWith('data:')) {
			console.log(`[video-dl content] strategy 5 (page fetch of ${src.slice(0, 5)}: URL) for "${filename}"`);
			const result = await fetchAndShip(src, filename, entry.id, report, audioOnly, entry, alsoAudio);
			return withAudioError({ ok: true, source: src.startsWith('blob:') ? 'blob' : 'fetch' }, result);
		}

		throw new Error('This video has no source the extension can fetch.');
	}

	/* ---------- message API used by the popup ---------- */

	/* ---------- right-click context menu ----------
	   The background creates the menu items ("Download video",
	   "Save as audio only") and, when one is clicked, broadcasts a
	   contextMenuDownload message to the tab's frames (it cannot tell
	   which frame the user right-clicked in). The frame that DID get the
	   right-click marks the <video> under the cursor first — a
	   capture-phase contextmenu listener — and only a frame with a fresh
	   mark acts on the message; the others ignore it. The download then
	   runs through the SAME downloadVideo() path a popup row uses (same
	   strategies, same progress), with the filename from the shared
	   naming rules (shared/naming.js is loaded before this script) so a
	   right-click save is named exactly like a row save. */
	let contextMark = null; // { entry, t } — the entry under the last right-click
	const CONTEXT_MARK_TTL = 10000; // a click older than this is a different action

	try {
		document.addEventListener('contextmenu', (event) => {
			// Walk up from the exact target: players wrap the <video> in
			// overlays, and the right-click can land on any of them.
			// composedPath() reaches through the shadow boundary — for a
			// video inside a shadow root, event.target is retargeted to the
			// shadow host as seen from the document, but the path still
			// carries the real element — and it also gives the whole
			// ancestor chain in one go.
			let target = event && event.target;
			if (event && typeof event.composedPath === 'function') {
				const path = event.composedPath();
				for (const el of path) {
					if (el && el.nodeType === 1 && el.tagName === 'VIDEO') {
						target = el;
						break;
					}
				}
			}
			let el = target;
			while (el && el.nodeType === 1) {
				if (el.tagName === 'VIDEO') {
					contextMark = { entry: entryFor(el), t: Date.now() };
					return;
				}
				el = el.parentElement;
			}
			// The right-click was not on a video (the menu items only show
			// on videos anyway) — drop a stale mark so a click racing an
			// old right-click cannot hit the wrong element.
			contextMark = null;
		}, true);
	} catch { /* no document.addEventListener (test sandboxes) */ }

	/** The tab's title + hostname — the {title}/{host} context for the
	    shared naming rules (a row download gets the same values from the
	    popup). A content script in a cross-origin iframe still sees the
	    TOP tab's values, which is what the popup would use too. */
	async function tabContext() {
		try {
			if (typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.query === 'function') {
				const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
				const tab = tabs && tabs[0];
				if (tab) {
					let host = '';
					try { host = new URL(tab.url || '').hostname; } catch { }
					return { tabTitle: tab.title || '', tabHostname: host || pageHost };
				}
			}
		} catch { /* fall through */ }
		return { tabTitle: '', tabHostname: pageHost };
	}

	/** The name a right-click download asks for: the shared rules (the
	    configured pattern when set, else the built-in preference order),
	    with the audio format's extension swapped in for "audio only" and
	    the site subfolder prefixed when site folders are on — the same
	    pieces finalFilename() applies in the popup. */
	async function contextFilename(entry, audioOnly) {
		const NAMING = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlNaming;
		if (!NAMING) return 'video.mp4'; // shared script missing: a plain, safe name
		const video = snapshotOne(entry);
		video.index = '01';
		const ext = NAMING.extensionFor(video.mime) || 'mp4';
		const ctx = await tabContext();
		let name;
		if (pageSettings.filenamePattern.trim()) {
			name = NAMING.expandFilenamePattern(video, ext, pageSettings.filenamePattern, ctx);
		} else {
			name = NAMING.buildFilename(video, ctx);
		}
		if (audioOnly) name = NAMING.ensureAudioName(name, pageSettings.audioFormat);
		if (pageSettings.siteFolders && ctx.tabHostname) name = `${ctx.tabHostname}/${name}`;
		return name;
	}

	chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
		if (!msg || typeof msg.type !== 'string') return;

		// The popup also tells the content script (it may still be driving
		// a full capture — the background cannot stop that, only the
		// driver can).
		if (msg.type === 'cancelDownload') {
			const entry = msg.videoId != null ? videoState.get(msg.videoId) : null;
			if (entry) entry.cancelRequested = true;
			sendResponse({ ok: true });
			return;
		}

		if (msg.type === 'listVideos') {
			// Blocked site: the extension is off — an empty list, not an
			// error (the popup shows its own notice from the settings).
			if (siteBlocked) {
				sendResponse({ ok: true, videos: [], hiddenCount: 0 });
				return;
			}
			// The list is kept fresh in the state (page load + mutations), so
			// this is a cheap refresh + snapshot — no thumbnail waits, no
			// network. The popup only has to render. hiddenCount tells it
			// how many of the page's videos the "hide hidden videos" filter
			// excluded (so an otherwise-empty list can explain itself).
			refreshVideoState();
			const { videos, hiddenCount } = snapshotList();
			sendResponse({ ok: true, videos, hiddenCount });
			return;
		}


		if (msg.type === 'downloadVideo') {
			if (siteBlocked) {
				sendResponse({ ok: false, error: 'The extension is disabled on this site.' });
				return;
			}
			downloadVideo(msg.id, msg)
				.then((extra) => sendResponse({ ok: true, ...(extra || {}) }))
				.catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
			return true; // async response
		}

		if (msg.type === 'streamFetchText') {
			// The worker's manifest path, run in THIS page's context: the
			// request carries the page's Referer / cookies / session, so
			// a server that hotlink-checks them (HTTP 403 to the worker's
			// extension-context fetch) still serves the manifest text.
			if (siteBlocked) {
				sendResponse({ ok: false, error: 'The extension is disabled on this site.' });
				return;
			}
			fetchManifestText(String(msg.url || ''))
				.then((text) => sendResponse({ ok: true, text }))
				.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
			return true; // async response
		}

		if (msg.type === 'streamSegments') {
			// The worker resolved the manifest to a segment plan; the
			// bytes are fetched HERE (the page's identity — a hotlink
			// gate the worker's fetch fails passes) and shipped over the
			// usual chunk job (the worker's save funnel is unchanged).
			if (siteBlocked) {
				sendResponse({ ok: false, error: 'The extension is disabled on this site.' });
				return;
			}
			const entry = (msg.videoId != null) ? videoState.get(msg.videoId) : undefined;
			shipSegments(msg, entry)
				.then((result) => sendResponse({ ok: true, ...(result || {}) }))
				.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
			return true; // async response
		}

		if (msg.type === 'contextMenuDownload') {
			// Right-click > Download video / Save as audio only. The
			// background broadcasts to every frame of the tab — only this
			// frame, the one the user right-clicked in, carries a fresh
			// context menu mark; the others answer "no-mark" and the
			// background reports the first success.
			if (siteBlocked) {
				sendResponse({ ok: false, error: 'The extension is disabled on this site.' });
				return;
			}
			if (!contextMark || Date.now() - contextMark.t > CONTEXT_MARK_TTL) {
				sendResponse({ ok: false, error: 'no-mark' });
				return;
			}
			const entry = contextMark.entry;
			contextMark = null; // consumed — a second click cannot replay it
			// The failure-notice path below needs the notifications
			// permission; ask now, while this is still a user gesture.
			// Fire-and-forget: the download does not depend on it.
			try {
				if (chrome.permissions && typeof chrome.permissions.request === 'function') {
					chrome.permissions.request({ permissions: ['notifications'] }).catch(() => { });
				}
			} catch { }
			contextFilename(entry, !!msg.audioOnly)
				.then((filename) =>
					downloadVideo(entry.id, {
						filename,
						audioOnly: !!msg.audioOnly,
						alsoAudio: false,
						fullCapture: pageSettings.fullCapture,
					}))
				.then((extra) => sendResponse({ ok: true, ...(extra || {}) }))
				.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
			return true; // async response
		}

		if (msg.type === 'getSubtitles') {
			// The .vtt is produced in this page (only here can the element's
			// cues be read). The popup saves the returned text.
			if (siteBlocked) {
				sendResponse({ ok: false, error: 'The extension is disabled on this site.' });
				return;
			}
			const entry = videoState.get(msg.id);
			if (!entry) {
				sendResponse({ ok: false, error: 'That video element is no longer on the page.' });
				return;
			}
			getSubtitlesForVideo(entry)
				.then((subs) => sendResponse({ ok: true, subs }))
				.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
			return true; // async response
		}
	});

	refreshVideoState(); // build the list now, at page load — not when the popup opens
	notifyChange();
	// The storage bucket survives page loads; capture files left by a
	// previous load of this origin can never be saved again (their
	// players are gone) — clean them up. Best-effort, off the startup path.
	cleanStaleCaptures().catch(() => { });
	// Blocklist answer arrives from storage; on a blocked site this shuts
	// the extension down (see setSiteBlocked).
	loadSiteBlock().catch(() => { });
})();
