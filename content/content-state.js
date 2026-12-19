/* Content script (isolated world) — runs in every frame of http(s) pages. */
/* Content script part 1 of 3 — capture store, video state, shadow-DOM watching.

   Loaded FIRST by manifest.json (after shared/naming.js and shared/fmp4.js), in every
   frame at document_idle. The MSE capture bucket (disk-backed via navigator.storage),
   the video-state map + snapshot machinery, and the shadow-root traversal/mutation
   watching. Ends right before the "video enumeration" banner.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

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
/* Stream accumulation (tokenized page-context streams): familyKey -> record.
   A record has the SAME shape as an MSE-capture record ({ mimeType, mimeTypes,
   chunks, bytes, cap, capOpening }) so the disk machinery (ensureCapture /
   sealCapture / dropCapture) manages its OPFS file, PLUS the stream-specific
   fields below. The content script OWNS this accumulation: segment bytes are
   appended to the OPFS file as they arrive, and a token expiry mid-transfer
   PAUSES the transfer (the file keeps every byte) instead of sealing a partial.
   A resume continues from the recorded segment count — forward progress across
   token lifetimes, so a download that outlives its token lands as ONE file. */
const streamAccum = new Map(); // familyKey -> stream accumulation record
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
				rec.cap.tail = rec.cap.tail.then(() => writer.write(b)).catch((e) => noteWriteError(rec, e));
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

/** Surface an OPFS write error instead of swallowing it. A writer that
    fails silently (quota, a closed handle) makes rec.bytes count bytes that
    never reached the file — the seal then reports 0 and the download dies
    with the MISLEADING "capture is empty" message. Log the FIRST error per
    record so a future field report can tell "never appended" apart from
    "appended but the disk write failed". */
function noteWriteError(rec, e) {
	if (rec && rec.writeErrored) return;
	if (rec) rec.writeErrored = true;
	console.warn('[video-dl content] capture file WRITE FAILED — captured bytes are NOT on disk; a save of this capture will come up empty:',
		(e && e.name) + ': ' + ((e && e.message) || e));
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
	rec.slices = [];
	rec.fileBytes = 0;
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

/* ---------- stream accumulation (tokenized page-context streams) ----------
   The content script OWNS the accumulation for a tokenized stream download:
   segment bytes are appended to an OPFS file (the page's storage bucket) as
   they arrive, keyed by the URL's token-family. A short-lived admission token
   expiring mid-transfer PAUSES the transfer here — the OPFS file keeps every
   byte already received — instead of sealing a truncated partial. A resume
   (the background telling us the page re-admitted with a fresh token) continues
   from the recorded segment count, so forward progress is made across token
   lifetimes and the finished download lands as ONE file.

   The record reuses the MSE-capture shape ({ mimeType, mimeTypes, chunks,
   bytes, cap, capOpening }) so ensureCapture / sealCapture / dropCapture manage
   its disk file unchanged; the stream-specific fields ride alongside. */

/** Get (or create) the accumulation record for a token family. `meta` carries
    the download's identity (filename, videoId, audio flags, total segments) —
    it is stored on the record so a resume (a later message) can finish the
    save without the caller repeating it. */
function streamAccumFor(familyKey, meta) {
	let rec = streamAccum.get(familyKey);
	if (!rec) {
		rec = {
			// capture-record shape (managed by ensureCapture/sealCapture/dropCapture)
			mimeType: null, mimeTypes: [], chunks: [], bytes: 0, cap: null, capOpening: false,
			// stream-specific
			familyKey,
			segmentsDone: 0,
			totalSegments: 0,
			meta: meta || null,
			state: 'accumulating', // accumulating | paused | complete | canceled
			cancelled: false,      // a user cancel stops the fetch walk (checked per segment)
			walking: false,         // a fetch walk is in progress on this record (set synchronously
			                      // before accumulateStreamPlan's first await; a second resume
			                      // during a walk is answered 'walking' — never a second walk,
			                      // which would duplicate bytes into the same OPFS file)
		};
		streamAccum.set(familyKey, rec);
	}
	if (meta) rec.meta = meta;
	return rec;
}

/** Append one segment's bytes to the family's OPFS file (the tail chain keeps
    the appends in order). Returns once the bytes are queued; the write itself
    is serialized on the record's tail. Mirrors the MSE-chunk append path. */
function appendStreamBytes(rec, bytes) {
	if (!bytes || !bytes.byteLength) return;
	if (rec.cap && rec.cap.sealed) return; // sealed: nothing more may be written
	rec.bytes += bytes.byteLength;
	ensureCapture(rec); // lazily opens the OPFS file (flushes rec.chunks once ready)
	if (rec.cap) {
		const b = bytes;
		rec.cap.tail = rec.cap.tail.then(() => rec.cap.writer.write(b)).catch(() => { });
		return;
	}
	// In-memory fallback (no storage bucket): keep the soft cap so a missing
	// API degrades to the old behavior instead of unbounded memory.
	if (rec.bytes > MEM_CAP_BYTES) {
		console.warn('[video-dl content] stream accumulation hit the in-memory fallback cap — this download will be saved truncated');
		return;
	}
	rec.chunks.push(bytes);
}

/** Drop a family's accumulation (a cancel, a final failure, a blocked site):
    close the writer, remove the OPFS file, clear the record. */
async function dropStreamAccum(familyKey) {
	const rec = streamAccum.get(familyKey);
	if (!rec) return;
	streamAccum.delete(familyKey);
	try { await dropCapture(rec); } catch { }
}

/** Shed every stream accumulation (site-blocklist shutdown): same contract as
    teardownAllCaptures — no accumulated data may outlive a blocked page. */
async function teardownAllStreamAccum() {
	for (const familyKey of Array.from(streamAccum.keys())) {
		try { await dropStreamAccum(familyKey); } catch { }
	}
	streamAccum.clear();
}

/** A user cancel arrived for a video: flag every accumulation record that
    belongs to it so the in-flight fetch walk stops at its next segment
    boundary (a deliberate stop is final — no resume follows). The record is
    NOT dropped here: the walk that is mid-segment still appends, and it is the
    walk's own completion that drops the record (cancelStreamAccumForVideo only
    sets the flag; accumulateStreamPlan tears the record down once it observes
    the cancel). Returns how many records were flagged. */
function cancelStreamAccumForVideo(videoId) {
	if (videoId == null) return 0;
	let n = 0;
	for (const rec of streamAccum.values()) {
		if (rec.meta && rec.meta.videoId === videoId) {
			rec.cancelled = true;
			rec.state = 'canceled';
			n++;
		}
	}
	return n;
}

/* Site-specific extractor findings (YouTube, Vimeo, …): the MAIN-world
   extractor script (content/extractors.js) reads the page's player globals
   and posts the findings here. They are FRAME-level (not element-level):
   the extractor cannot see the DOM, so it cannot attribute findings to a
   specific <video>. The content script attaches them to ALL <video>
   elements in the same frame — this works for the common case (one player
   per frame) and degrades gracefully for the rare case (multiple players
   all get the same extractor sources, which is better than nothing). */
let extractorFindings = null; // { platform, videoId, title, sources, ... } | null

// Named (not inline) so the site-blocklist shutdown can remove it:
// on a blocked page captured segments must not reach the background.
const onMseMessage = (event) => {
	if (event.source !== window) return;
	const d = event.data;
	if (!d || typeof d !== 'object' || d.__pv !== HOOK_TAG) return;

	// Extractor findings (YouTube, Vimeo, …): frame-level, attached to all
	// <video> elements in this frame. Handled BEFORE the per-blob bookkeeping
	// (it carries no blobUrl).
	if (d.type === 'extractor-findings') {
		extractorFindings = d;
		// Trigger a refresh so the popup sees the new sources.
		refreshVideoState();
		notifyChange();
		// Push the update to an OPEN popup: findings typically arrive AFTER
		// it rendered (the extractor's first poll is ~2 s after load), so the
		// rows it painted carry the DOM title, not the platform's own. The
		// background relays this to the popup, which re-scans (same as its
		// refresh button). Findings posts are rare (the extractor dedupes by
		// signature), so a re-render is cheap.
		try {
			chrome.runtime.sendMessage({
				type: 'extractorFindings',
				platform: d.platform || null,
				videoId: d.videoId != null ? d.videoId : null,
			}).catch(() => { });
		} catch { }
		return;
	}

	// Page-level DRM flag — it carries no blobUrl, so it is handled
	// BEFORE the per-blob bookkeeping below.
	if (d.type === 'drm-detected') {
		drmDetected = true;
		return;
	}

	// A short-lived-token site re-admitted: the MAIN-world network hook
	// observed the page fetch a manifest URL carrying a FRESH admission
	// token (a JWT whose exp changed). Relay it to the background so an
	// in-flight (or recently failed) download for that token family can be
	// resumed with the fresh token. The content script does not act on the
	// token itself — the background owns the download state and decides
	// whether a resume is warranted.
	if (d.type === 'token-refresh') {
		try {
			chrome.runtime.sendMessage({
				type: 'tokenRefresh',
				url: d.url || null,
				exp: typeof d.exp === 'number' ? d.exp : null,
				iat: typeof d.iat === 'number' ? d.iat : null,
				isFirst: !!d.isFirst,
				host: pageHost,
			}).catch(() => { });
		} catch { }
		return;
	}

	if (!d.blobUrl) return;

	let rec = mseStore.get(d.blobUrl);
	if (!rec) {
		rec = { mimeType: null, mimeTypes: [], chunks: [], bytes: 0, cap: null, capOpening: false, slices: [], fileBytes: 0 };
		mseStore.set(d.blobUrl, rec);
	}
	if (d.type === 'mse-type') {
		if (d.mimeType) {
			rec.mimeType = d.mimeType; // the last one: the row's display MIME
			// Keep the full set (video + audio buffers): the popup's
			// codec badge and the "has audio" check read it.
			if (!rec.mimeTypes.includes(d.mimeType)) rec.mimeTypes.push(d.mimeType);
			// A new SourceBuffer type can flip the row's hasAudio answer —
			// the video buffer's type lands BEFORE the audio buffer's (the
			// field's false "no audio" badge that never corrected itself).
			// Types are not DOM mutations, so the mutation watcher never
			// fires for them: re-run the refresh pass NOW so its change
			// detection sees the flip and the debounced videosMetaChanged
			// push reaches an open popup. (Function declaration — hoisted.)
			refreshVideoState();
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
	// Track slicing: record each chunk's (track, offset, length) so a
	// multi-SourceBuffer capture can be reconstructed into clean per-track
	// fMP4 byte ranges at save time (the merge). Offsets are assigned in
	// arrival order — the file's write order (the tail chain and the
	// pre-open buffer both preserve it). The slice is logged in the SAME
	// branch that keeps the bytes (disk write / in-memory push), so
	// rec.slices stays parallel to rec.chunks on the fallback path (the
	// cap drops a chunk AND its slice together). A single-track capture
	// ignores the slices (byte-exact raw save, unchanged).
	const track = d.track || 0;
	if (!rec.slices) rec.slices = [];
	if (rec.cap) {
		// Disk path: append to the capture file (the tail chain
		// keeps the appends in order). No cap — the file is on disk.
		rec.slices.push({ track, offset: rec.fileBytes || 0, length: d.data.byteLength });
		rec.fileBytes = (rec.fileBytes || 0) + d.data.byteLength;
		const b = d.data;
		rec.cap.tail = rec.cap.tail.then(() => rec.cap.writer.write(b)).catch((e) => noteWriteError(rec, e));
		return;
	}
	// In-memory fallback (no storage bucket): keep the old soft cap,
	// so a missing API degrades to the old behavior instead of
	// unbounded memory.
	if (rec.bytes > MEM_CAP_BYTES) {
		console.warn('[video-dl content] MSE in-memory capture hit the fallback cap — this stream will be saved truncated');
		return;
	}
	rec.slices.push({ track, offset: rec.fileBytes || 0, length: d.data.byteLength });
	rec.fileBytes = (rec.fileBytes || 0) + d.data.byteLength;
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
		extractorTitle: null, // platform player-config title: the authoritative name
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
	noteShadowWalkActivity(); // any batch = page activity: the re-walk backoff resets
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
    whose host has left the tree (a dead root would observe forever).

    The re-walk backs off while the page is idle: every walk that found
    nothing new AND saw no mutation activity doubles the interval
    (2 s -> 4 s -> 8 s -> 16 s, capped), and any mutation activity snaps
    it back to the base — an active page may attach shadow roots at any
    time. On a blocked site the walk is CANCELLED entirely (setSiteBlocked
    re-arms it on unblock), so a blocked page pays nothing for it. */
const SHADOW_SCAN_MS = 2000;
const SHADOW_SCAN_MAX_MS = 16000;
let shadowWalkTimer = 0;
let shadowWalkDelay = SHADOW_SCAN_MS;
let shadowWalkMutations = 0; // mutation batches seen since the last walk

function cancelShadowWalk() {
	if (shadowWalkTimer) {
		clearTimeout(shadowWalkTimer);
		shadowWalkTimer = 0;
	}
}

function scheduleShadowWalk() {
	if (shadowWalkTimer) return;
	shadowWalkTimer = setTimeout(shadowWalkTick, shadowWalkDelay);
}

/** Page activity (a mutation batch): the re-walk goes back to its base
    interval — the backoff only grows on consecutive idle walks. */
function noteShadowWalkActivity() {
	shadowWalkMutations++;
}

function shadowWalkTick() {
	shadowWalkTimer = 0;
	if (siteBlocked) return; // cancelled while blocked; setSiteBlocked(false) re-arms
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
	// Idle backoff: grow only when the walk found nothing new and the page
	// stayed quiet; any activity (mutation or adoption) resets to the base.
	const idle = !adopted && shadowWalkMutations === 0;
	shadowWalkMutations = 0;
	shadowWalkDelay = idle ? Math.min(shadowWalkDelay * 2, SHADOW_SCAN_MAX_MS) : SHADOW_SCAN_MS;
	scheduleShadowWalk();
}
scheduleShadowWalk(); // arm at load (the tick's siteBlocked read is deferred — safe)

/** Rebuild/refresh every entry from the live DOM. Called at page load,
    when the video set changes, and before every list response. */
/* Row-metadata freshness: the popup's rows are snapshots, but row values
   keep arriving after the render — the audio SourceBuffer's type lands a
   beat after the video buffer's (the field's false "no audio" badge that
   never corrected itself), a capture seals mid-view, a player swaps its
   src. refreshVideoState compares each entry's meaningful fields across
   passes and flags any change; the debounced push below tells an open
   popup to re-scan (the same path the refresh button takes). */
let metaPushTimer = 0;
function scheduleMetaPush() {
	if (metaPushTimer) return; // a push is already scheduled: this change rides it
	metaPushTimer = setTimeout(() => {
		metaPushTimer = 0;
		try {
			const p = chrome.runtime.sendMessage({ type: 'videosMetaChanged' });
			if (p && typeof p.catch === 'function') p.catch(() => { });
		} catch { /* no runtime (sandbox): nothing to notify */ }
	}, 800);
}

function refreshVideoState() {
	let index = 0;
	let metaDirty = false;
	const seen = new Set();
	const vids = allVideos();
	/* Batch every video's geometry read into one loop BEFORE the scan:
	   the mutations that triggered this pass dirty the layout, so the
	   first getBoundingClientRect() forces one full layout — doing all
	   the reads up front means exactly ONE forced layout per pass, and
	   the rects stay consistent across every video's title scoring.
	   Nothing in the scan loop writes to the live DOM (the thumbnail
	   capture draws on a detached canvas), so the layout stays clean
	   for the rest of the pass. */
	const rects = new Map();
	for (const video of vids) {
		try { rects.set(video, video.getBoundingClientRect()); }
		catch { rects.set(video, null); }
	}
	// Per-pass memo of the title-candidate tree queries (see
	// collectTitleCandidates): one querySelectorAll per tree per pass,
	// not one per video.
	const queryCache = new Map();
	for (const video of vids) {
		index++;
		const entry = entryFor(video);
		seen.add(entry.id);
		// The entry's meaningful values BEFORE this pass's update — compared
		// after it to decide whether an open popup needs a re-scan.
		const prevMeta = {
			hasAudio: entry.hasAudio, size: entry.size, kind: entry.kind,
			src: entry.src, duration: entry.duration,
			subtitleCount: entry.subtitleCount, manifestUrl: entry.manifestUrl,
		};

		const src = resolveSrc(video);
		const kind = classify(src);
		let size = null;
		let mime = null;
		let mimeTypes = [];
		if (kind === 'blob') {
			const rec = mseStore.get(src);
			if (rec) {
				// The captured bytes are the file size ONLY once the capture is
				// SEALED (final). An in-progress capture is "bytes captured so
				// far" — showing that as the row's size under-reports the
				// download and goes stale (the .m3u8 row field report: a small
				// partial number that never grew). Unsealed → unknown (no badge).
				size = (rec.cap && rec.cap.sealed) ? (rec.bytes || null) : null;
				mime = rec.mimeType;
				mimeTypes = rec.mimeTypes || [];
			}
		}
		const cands = collectTitleCandidates(video, rects.get(video) || null, queryCache);
		const poster = (video.getAttribute('data-poster') || '').trim() || video.poster || null;

		// Displayed size: a zero box means display:none, a hidden iframe,
		// or a 0×0 player (ads, preloaded backgrounds) — exactly what the
		// "hide hidden videos" filter targets. videoWidth/Height are the
		// decoded size (available once the first frame has metadata).
		const box = rects.get(video) || video.getBoundingClientRect();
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
		   all: that is "unknown" too — never a false "no audio".
		   The "no" inference needs an INFORMATIVE type: a video/* type
		   with a declared codecs= list and no audio codec in it (the
		   list is that buffer's complete codec set), or a non-video
		   content type. A BARE container type (video/mp4, video/webm —
		   no codecs=) proves NOTHING: a muxed A/V stream can ride a
		   video-typed buffer whose type string cannot show the audio
		   (the field's false "no audio" on .m3u8 rows) — that stays
		   "unknown". */
		const hasMuxedAudio = (m) => {
			const s = String(m || '').toLowerCase();
			return /(^|[\s;,])mp4a\./.test(s) || /(^|[\s;,])aac/.test(s) || /(^|[\s;,])opus/.test(s);
		};
		const isInformativeType = (m) => {
			const s = String(m || '').toLowerCase();
			if (!s) return false;
			if (s.startsWith('audio/')) return true; // an audio buffer: audio proven
			if (hasMuxedAudio(s)) return true;       // muxed audio in the codec list
			// A video type WITH a codec list and no audio codec in it proves
			// the absence; a bare container type proves nothing.
			return s.startsWith('video/') && /codecs=/.test(s);
		};
		entry.hasAudio = kind === 'blob'
			? (mimeTypes.some((m) => String(m || '').toLowerCase().startsWith('audio/') || hasMuxedAudio(m))
				? true
				: (mimeTypes.some(isInformativeType) ? false : null))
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

		// Site-specific extractor findings (YouTube, Vimeo, …): merge the
		// extractor's sources into the entry. The extractor runs in the MAIN
		// world and reads the page's player globals; its findings are
		// frame-level (it cannot see the DOM), so they are attached to ALL
		// <video> elements in the frame. This works for the common case
		// (one player per frame) and degrades gracefully for the rare case
		// (multiple players all get the same extractor sources).
		if (extractorFindings && extractorFindings.sources && extractorFindings.sources.length) {
			for (const s of extractorFindings.sources) {
				if (s.url && !entry.sources.includes(s.url)) {
					entry.sources.push(s.url);
				}
			}
			// If the extractor found a manifest (HLS/DASH), prefer it over
			// any manifest the generic scan found — the extractor's manifest
			// is the platform's own, not a generic one.
			const extractorManifest = extractorFindings.sources.find((s) => s.isManifest);
			if (extractorManifest) {
				entry.manifestUrl = extractorManifest.url;
			}
			// The platform's own title (ytInitialPlayerResponse / Vimeo player
			// config) is the most authoritative name there is — the ground
			// truth of what the video IS, outranking any DOM-scraped heading.
			// Record it separately so the popup's title picker prefers it over
			// the DOM candidates (see popup-core.js pickBestTitle).
			if (extractorFindings.title) entry.extractorTitle = extractorFindings.title;
		}

		// The stream manifest (an .m3u8/.mpd source): the popup offers a
		// quality picker and routes the download through the background,
		// the only context that can fetch it cross-origin. Plain files
		// keep null and go through the content-script path. (The extractor
		// may have already set it — see above.)
		if (!entry.manifestUrl) {
			entry.manifestUrl = entry.sources.find((u) => /\.(m3u8|mpd)(\?|#|$)/i.test(u)) || null;
		}
		// Subtitles: the number of textTracks — the popup offers the
		// "save subtitles" button only when this is non-zero.
		let subCount = 0;
		try { subCount = (video.textTracks && video.textTracks.length) || 0; } catch { subCount = 0; }
		entry.subtitleCount = subCount;

		if (entry.hasAudio !== prevMeta.hasAudio || entry.size !== prevMeta.size
			|| entry.kind !== prevMeta.kind || entry.src !== prevMeta.src
			|| entry.duration !== prevMeta.duration
			|| entry.subtitleCount !== prevMeta.subtitleCount
			|| entry.manifestUrl !== prevMeta.manifestUrl) {
			metaDirty = true;
		}

		startThumbnailCapture(entry);
	}
	if (metaDirty) scheduleMetaPush();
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
			// Free the live-mode claim too: a removed player can never be
			// pushed again, and a returning one gets a fresh id (and a
			// fresh claim). Without this, a long-lived SPA that mounts and
			// unmounts many players grows pushedLiveIds unbounded.
			pushedLiveIds.delete(id);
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
		extractorTitle: entry.extractorTitle, // platform player-config title (authoritative)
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

