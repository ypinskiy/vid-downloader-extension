/* Shared filename rules — pure functions, no chrome APIs.
   Loaded by EVERY realm that names a file: the popup page (popup/popup.html),
   the content script (manifest content_scripts) and the service worker
   (background.js importScripts), so the right-click context-menu download
   names a file exactly like a row download in the popup does: one
   implementation of sanitize / reserved names / pattern expansion / extension
   swaps, no drift. It attaches its API to globalThis as PageVideoDlNaming.
   buildFilename() / expandFilenamePattern() take an explicit ctx
   ({ tabTitle, tabHostname }) because the popup and the content script
   know those values differently. */
(() => {
	'use strict';

	const MIME_EXT = {
		'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv',
		'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/mpeg': 'mpg',
	};

	/* The name "file" is never used. An extension is appended when missing.
	   Names Windows refuses to create (with or without an extension), e.g.
	   "con.txt" is just as invalid as "con". */
	const FORBIDDEN_BASES = new Set(['file']);
	const RESERVED_BASES = new Set([
		'con', 'prn', 'aux', 'nul',
		...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `com${n}`),
		...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `lpt${n}`),
	]);

	function sanitizeFilename(name) {
		return (name || '')
			// Invisible spoofing characters are DROPPED, not renamed to '_':
			// bidi overrides/isolates (U+202E can make "gpj.exe" display as
			// "exe.jpgp"), zero-width chars and the BOM would otherwise ride
			// into the name from a page title and confuse both the user and
			// the reserved-name check below.
			.replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
			.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 150)
			.replace(/[. ]+$/, ''); // Windows forbids trailing dots/spaces
	}

	/** Sanitized name, or null if empty / forbidden (rejects "file", "con.txt",
	    "LPT1", ...). Windows reserves the DOS device names REGARDLESS of the
	    extension — and rejects multi-extension forms too ("con.mp4.txt" is as
	    dead as "con") — so EVERY trailing extension is stripped before the
	    check, not just one. */
	function usableBase(name) {
		const s = sanitizeFilename(name);
		if (!s) return null;
		let base = s.toLowerCase();
		while (/\.[a-z0-9]{2,5}$/.test(base)) base = base.replace(/\.[a-z0-9]{2,5}$/, '');
		if (FORBIDDEN_BASES.has(base) || RESERVED_BASES.has(base)) return null;
		return s;
	}

	function extensionFor(mime) {
		return MIME_EXT[(mime || '').split(';')[0].trim().toLowerCase()] || null;
	}

	/** `name` sanitized and checked against the forbidden/reserved names,
	    with a file extension appended when it has none; null when the name
	    is unusable. */
	function nameWithExt(name, ext) {
		const base = usableBase(name);
		if (!base) return null;
		return /\.[a-z0-9]{2,5}$/i.test(base) ? base : base + '.' + ext;
	}

	/** Swap the filename's extension for `ext` (the stem is kept; `fallbackStem`
	    — 'audio' by default — when there is none). THE one implementation behind
	    every extension swap in the extension — audio-only .wav/.mp3 saves, HLS
	    .ts streams — so the name a control shows is the name that lands on disk. */
	function swapExtension(filename, ext, fallbackStem) {
		const stem = String(filename || '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
		return (stem || fallbackStem || 'audio') + '.' + ext;
	}

	/** The file extension the `audioFormat` setting produces. THE one mapping
	    behind every audio save's name (worker, content script, popup): WAV and
	    MP3 keep their own extension, but Opus is encoded in a WEBM container
	    (the standard Opus pairing) — so its extension is .webm, NOT .opus (that
	    is the separate Ogg-Opus container). Keeping this here means the three
	    realms can never drift on what an "opus" save is called. */
	function audioExtensionFor(audioFormat) {
		return audioFormat === 'opus' ? 'webm' : (audioFormat === 'mp3' ? 'mp3' : 'wav');
	}

	/* Windows' MAX_PATH is 260 characters for the FULL path; the OS download
	   directory itself (C:\Users\<name>\Downloads\…) takes an unknown share of
	   it, and Chrome appends a uniquifier (" (1)") on conflicts. Cap the
	   RELATIVE path the extension composes (subfolder/site-folder/filename) so
	   stacked prefixes cannot push a save past the limit: truncate the file-name
	   portion, keeping its extension. */
	const MAX_RELATIVE_PATH = 200;

	/** Fit a relative download path ("folder/site/name.ext") into the budget:
	    over-long names are truncated in their STEM (the extension survives);
	    folder segments are never touched (they are user-configured and already
	    sanitized). */
	function fitRelativePath(rel) {
		const s = String(rel || '');
		if (s.length <= MAX_RELATIVE_PATH) return s;
		const cut = s.lastIndexOf('/');
		const prefix = cut < 0 ? '' : s.slice(0, cut + 1);
		let last = cut < 0 ? s : s.slice(cut + 1);
		const budget = Math.max(8, MAX_RELATIVE_PATH - prefix.length);
		if (last.length > budget) {
			const m = last.match(/\.[a-z0-9]{2,5}$/i);
			const ext = m ? m[0] : '';
			let stem = last.slice(0, Math.max(1, budget - ext.length)).replace(/[. ]+$/, '');
			last = (stem || 'video') + ext;
		}
		return prefix + last;
	}

	function baseNameFromUrl(src) {
		try {
			const url = new URL(src);
			if (!/^https?:$/.test(url.protocol)) return null;
			const seg = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
			return seg && seg.length <= 120 && /\.[a-z0-9]{2,5}$/i.test(seg) ? seg : null;
		} catch {
			return null;
		}
	}

	function timestamp() {
		const d = new Date();
		const pad = (n) => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
			`-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
	}

	function formatDuration(sec) {
		sec = Math.round(sec);
		const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
		const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
		return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
	}

	function formatBytes(n) {
		const units = ['B', 'KB', 'MB', 'GB'];
		let i = 0;
		while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
		return `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
	}

	/* ---------------- built-in naming rules ----------------
	   Preference order:
	    1. Name of the video, from nearby page elements (label / heading /
	       title-like id or class / ...)
	    2. Name of the source file (only for directly linked files, not streams)
	    3. Tab title
	    4. Hostname + timestamp
	   The name "file" is never used. An extension is appended when missing.
	   ctx: { tabTitle, tabHostname } — known differently by the popup and
	   the content script, so it is passed in instead of read from globals. */
	function buildFilename(video, ctx) {
		const c = ctx || {};
		const ext = extensionFor(video.mime) || 'mp4';
		const hasExt = (s) => /\.[a-z0-9]{2,5}$/i.test(s);
		const finish = (s) => (hasExt(s) ? s : `${s}.${ext}`);

		// 1. Name of the video, from nearby page elements (real titles only)
		if (video.titleFromPage) {
			const s = usableBase(video.title);
			if (s) return finish(s);
		}

		// 2. Name of the source file (linked files only, not blob:/MSE streams)
		if (video.kind === 'url') {
			const s = usableBase(baseNameFromUrl(video.src));
			if (s) return finish(s);
		}

		// 3. Tab title
		const t = usableBase(c.tabTitle);
		if (t) return finish(t);

		// 4. Hostname + timestamp
		const host = usableBase(c.tabHostname) || 'video';
		return `${host}-${timestamp()}.${ext}`;
	}

	/** Expand the configured filename pattern for this video. Tokens:
	    {title} {host} {frame} {date} {time} {resolution} {duration} {size}
	    {index} {ext} — anything else is kept verbatim. {frame} is the host
	    of the frame the video lives in (= {host} for the top frame);
	    {resolution}, {duration} and {size} expand to an empty string when
	    unknown; {index} is the row's position in the list (01, 02, ...).
	    The result still goes through the same sanitization / reserved-name
	    checks as the built-in rules, and gets an extension when missing. */
	function expandFilenamePattern(video, ext, pattern, ctx) {
		const c = ctx || {};
		const d = new Date();
		const pad = (n) => String(n).padStart(2, '0');
		const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
		const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
		const title = usableBase(video.title) || usableBase(c.tabTitle) || 'video';
		const host = usableBase(c.tabHostname) || 'video';
		const frame = usableBase(video.frameHost) || host;
		const resolution = video.resolution ? String(video.resolution) : '';
		const duration = video.duration ? formatDuration(video.duration) : '';
		const size = video.size ? formatBytes(video.size) : '';
		const index = video.index ? String(video.index) : '';

		const raw = String(pattern)
			.replace(/\{title\}/gi, title)
			.replace(/\{host\}/gi, host)
			.replace(/\{frame\}/gi, frame)
			.replace(/\{date\}/gi, date)
			.replace(/\{time\}/gi, time)
			.replace(/\{resolution\}/gi, resolution)
			.replace(/\{duration\}/gi, duration)
			.replace(/\{size\}/gi, size)
			.replace(/\{index\}/gi, index)
			.replace(/\{ext\}/gi, ext);
		return nameWithExt(raw, ext) || 'video.' + ext;
	}

	(globalThis || self).PageVideoDlNaming = {
		MIME_EXT,
		sanitizeFilename,
		usableBase,
		extensionFor,
		nameWithExt,
		swapExtension,
		audioExtensionFor,
		fitRelativePath,
		MAX_RELATIVE_PATH,
		baseNameFromUrl,
		timestamp,
		formatDuration,
		formatBytes,
		buildFilename,
		expandFilenamePattern,
	};
})();
