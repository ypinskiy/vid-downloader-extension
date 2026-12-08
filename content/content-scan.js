/* Content script part 2 of 3 — enumeration, titles, thumbnails, filters, live mode.

   Loaded SECOND by manifest.json. <video> enumeration across light DOM + open shadow
   roots, the title-candidate scorer, non-blocking thumbnail capture, the list filters,
   the toolbar-icon/badge push, live-mode additions, and the site blocklist.

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

'use strict';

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
    a box is not laid out (hidden element). `vRect` is the video's box,
    pre-read and batched by the caller (refreshVideoState reads every
    video's geometry in one pass — one layout flush, not one per video);
    it is read here only when not supplied. */
function sideOf(video, el, vRect) {
	const r = el.getBoundingClientRect();
	const v = vRect || video.getBoundingClientRect();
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

function collectTitleCandidates(video, vRectIn, queryCache) {
	const W = TITLE_WEIGHTS;
	// The video's box: pre-read and batched by the caller (refreshVideoState
	// reads every video's geometry in one pass — one layout flush, not one
	// per video / per candidate); read here only when not supplied.
	const vRect = vRectIn || video.getBoundingClientRect();
	/* The three tree queries below (links / headings / title-like elements)
	   return the SAME element list for every video that lives in one tree —
	   on an infinite-scroll feed that is O(videos × page size) of repeated
	   querySelectorAll work. The caller passes a per-pass cache (a Map keyed
	   by tree root) so each tree is queried once per refresh instead of once
	   per video; the lists stay valid for the whole synchronous pass because
	   nothing in it writes to the live DOM. */
	const treeQuery = (tree, selector) => {
		if (!queryCache) return tree.querySelectorAll(selector);
		let bySel = queryCache.get(tree);
		if (!bySel) { bySel = new Map(); queryCache.set(tree, bySel); }
		let els = bySel.get(selector);
		if (els === undefined) { els = tree.querySelectorAll(selector); bySel.set(selector, els); }
		return els;
	};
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
				const above = sideOf(video, cap, vRect) === 'above';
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
				const above = sideOf(video, label, vRect) === 'above';
				push(label.textContent, W.related + (above ? W.above : W.below) + W.treeCloseness(dist));
			}
		}
	}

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
		for (const a of treeQuery(tree, 'a[href]')) {
			const dist = treeDistance(origin, a);
			if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;
			const w = (linkTargetsSameFile(a.href, src) ? W.related : W.link)
				+ (sideOf(video, a, vRect) === 'above' ? W.above : W.below)
				+ W.treeCloseness(dist)
				+ rectBonus(a);
			push(a.textContent, w);
		}

		// 3. Nearby headings, wherever they sit relative to the player.
		for (const h of treeQuery(tree, 'h1, h2, h3, h4, h5, h6')) {
			const level = Number(h.tagName[1]);
			const dist = treeDistance(origin, h);
			if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;

			const above = sideOf(video, h, vRect) === 'above';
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
		for (const el of treeQuery(tree,
			'[id*="title" i], [class*="title" i], [id*="heading" i], [class*="heading" i], [id*="headline" i], [class*="headline" i]'
		)) {
			if (!titleLike(el)) continue; // word-level re-check: "subtitle" no
			const dist = treeDistance(origin, el);
			if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;
			const above = sideOf(video, el, vRect) === 'above';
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
		audioFormat: (s.audioFormat === 'mp3' || s.audioFormat === 'opus') ? s.audioFormat : 'wav',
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
		cancelShadowWalk(); // the periodic re-walk is cancelled outright on a blocked site
		try { window.removeEventListener('message', onMseMessage); } catch { }
		teardownAllCaptures().catch(() => { });
		teardownAllStreamAccum().catch(() => { });
		for (const entry of videoState.values()) cancelThumbWait(entry);
		videoState.clear();
		// Clear the badge in case the startup notification got there
		// before this answer did.
		try { chrome.runtime.sendMessage({ type: 'videosChanged', count: 0 }).catch(() => { }); } catch { }
	} else {
		// Re-arm (the site was unblocked while this page was open): the
		// document observer comes back, the shadow re-walk is scheduled
		// again at its base interval, and the next refresh re-adopts
		// every shadow root that still exists.
		try {
			window.addEventListener('message', onMseMessage);
			observeDocument();
		} catch { }
		shadowWalkDelay = SHADOW_SCAN_MS;
		scheduleShadowWalk();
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

