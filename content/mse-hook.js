/* MAIN-world hook, injected at document_start.
   Records MediaSource (HLS/DASH) segments as they are appended, and maps
   MediaSource objects to their blob: URLs, so blob:-sourced videos can be
   downloaded even when the data only ever existed as appended chunks. */
(() => {
	'use strict';
	const TAG = '__pageVideoGrabber';
	if (window[TAG] === 'installed') return;
	window[TAG] = 'installed';

	/* The content script (isolated world) registers its message listener
	   at document_idle — a fast real player appends the init segment and
	   the first chunks BEFORE that (hls.js on a CDN: milliseconds after
	   load). A post delivered before the listener exists is gone for
	   good (a lost SourceBuffer type = a row with no audio badge; a lost
	   init append = a capture with no moov that will not play). So: hold
	   posts in a bounded queue until the content script announces itself
	   (it sets the data-pv-ready attribute and posts `pv-ready`), then
	   flush in order. The cap and the timeout are the safety nets for a
	   content script that never comes (blocked injection, an early
	   script error): deliver what we have rather than hold it forever. */
	let csReady = false;
	const pending = [];
	let pendingBytes = 0;
	const PENDING_CAP_BYTES = 32 * 1024 * 1024;

	const csReadyNow = () => {
		try {
			return !!(document.documentElement && document.documentElement.getAttribute('data-pv-ready') === '1');
		} catch { return false; }
	};

	const postNow = (payload) => {
		try { window.postMessage({ __pv: TAG, ...payload }, '*'); } catch { }
	};

	const flushPending = () => {
		while (pending.length) postNow(pending.shift());
		pendingBytes = 0;
	};

	const post = (payload) => {
		if (csReady || csReadyNow()) {
			csReady = true;
			postNow(payload);
			return;
		}
		pending.push(payload);
		pendingBytes += (payload.data && payload.data.byteLength) || 0;
		if (pendingBytes > PENDING_CAP_BYTES) flushPending();
	};

	try {
		// The content script's ready announcement — the one message the
		// hook listens for (it travels the other way: isolated world to
		// main world, same window event dispatch).
		window.addEventListener('message', (event) => {
			if (event && event.source === window && event.data &&
				event.data.__pv === TAG && event.data.type === 'pv-ready') {
				csReady = true;
				flushPending();
			}
		});
		setTimeout(() => { if (pending.length) { csReady = true; flushPending(); } }, 20000);
	} catch { /* the direct post path still works; worst case is the old race */ }

	const urlByMediaSource = new Map();
	// SourceBuffer -> blob URL. Keyed by the SourceBuffer object itself
	// (method dispatch preserves the caller's identity): in some
	// Chromium builds the SourceBuffer.mediaSource getter returns a
	// different object wrapper than the MediaSource the page created,
	// which breaks a Map keyed on that read-back reference.
	const urlBySourceBuffer = new Map();
	// SourceBuffer -> its TRACK index within that MediaSource. A player may
	// append video and audio to SEPARATE SourceBuffers (the common
	// separate-buffer MSE shape — the eporner "13-hour file" case). Tagging
	// each appendBuffer with its SourceBuffer's track lets the content script
	// keep clean per-track byte ranges and merge them into one valid
	// multi-track MP4 at save time. A single muxed buffer stays track 0
	// (single-track behavior, byte-exact).
	const trackIndexBySourceBuffer = new Map();
	// blob URL -> the next track index (assigned per addSourceBuffer).
	const trackCountByUrl = new Map();

	/* Safety net for leaky pages: both maps are cleaned by the page's own
	   URL.revokeObjectURL (hooked below), but an SPA that swaps players
	   without revoking would retain every MediaSource / SourceBuffer — and
	   with them the appended samples — for the life of the document. Cap
	   each map generously (a real page has a handful of concurrent players;
	   64 is never reached in normal use) and evict the oldest insertion, so
	   memory stays bounded even on a pathological page. Eviction only drops
	   bookkeeping, never bytes: captured data lives in the content script's
	   disk-backed store, keyed by the blob URL string. */
	const HOOK_MAP_CAP = 64;
	function capHookMap(map) {
		while (map.size > HOOK_MAP_CAP) {
			const oldest = map.keys().next().value;
			map.delete(oldest);
		}
	}

	/* DRM (EME) detection: the moment the page asks the browser for a
	   media key system, something on the page is DRM-protected. The data
	   captured from such a player is encrypted and will not play, so the
	   content script flags the page's videos and the popup says so. (It
	   cannot tell WHICH player — EME is requested from the page's own JS.) */
	try {
		if (typeof navigator !== 'undefined' &&
			typeof navigator.requestMediaKeySystemAccess === 'function' &&
			!navigator['__pvDrmHooked']) {
			navigator['__pvDrmHooked'] = true;
			const originalRMKSA = navigator.requestMediaKeySystemAccess.bind(navigator);
			navigator.requestMediaKeySystemAccess = function (keySystem, ...rest) {
				post({ type: 'drm-detected', keySystem: String(keySystem || '') });
				return originalRMKSA(keySystem, ...rest);
			};
		}
	} catch { /* DRM flag is best-effort; the capture must never break */ }

	const originalCreate = URL.createObjectURL.bind(URL);
	URL.createObjectURL = function (object, ...rest) {
		const url = originalCreate(object, ...rest);
		if (typeof MediaSource !== 'undefined' && object instanceof MediaSource) {
			urlByMediaSource.set(object, url);
			capHookMap(urlByMediaSource);
			post({ type: 'mse-registered', blobUrl: url });
		}
		return url;
	};

	const originalRevoke = URL.revokeObjectURL.bind(URL);
	URL.revokeObjectURL = function (url, ...rest) {
		for (const [ms, u] of urlByMediaSource) {
			if (u === url) {
				urlByMediaSource.delete(ms);
				for (const [sb, su] of urlBySourceBuffer) {
					if (su === url) {
						urlBySourceBuffer.delete(sb);
						trackIndexBySourceBuffer.delete(sb);
					}
				}
				break;
			}
		}
		trackCountByUrl.delete(url);
		return originalRevoke(url, ...rest);
	};

	// Capture helper: extract the bytes from a BufferSource chunk and post
	// them to the content script. Shared by the prototype hook and the
	// instance-level hook (belt-and-suspenders — see below).
	// Diagnostics: an append for a SourceBuffer that was never registered
	// (created through a cached native addSourceBuffer reference, or after
	// our revoke cleanup) is dropped silently — log it ONCE per SourceBuffer
	// so a blind capture (the eporner "capture is empty" field case) leaves
	// evidence in the page console instead of vanishing.
	const dropLogged = new Set();
	const captureChunk = (sb, chunk, trackFallback) => {
		const url = urlBySourceBuffer.get(sb);
		if (!url) {
			if (!dropLogged.has(sb)) {
				dropLogged.add(sb);
				console.warn('[video-dl hook] appendBuffer for an UNREGISTERED SourceBuffer — the capture cannot attribute these bytes; the row will save empty');
			}
			return;
		}
		let data = null;
		try {
			if (chunk instanceof ArrayBuffer) data = new Uint8Array(chunk);
			else if (ArrayBuffer.isView(chunk)) {
				data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			}
		} catch (e) {
			console.warn('[video-dl hook] appendBuffer data extraction failed:', (e && e.message) || e);
		}
		if (data && data.byteLength > 0) {
			post({ type: 'mse-chunk', blobUrl: url, data, track: trackIndexBySourceBuffer.get(sb) || trackFallback || 0 });
		} else if (data) {
			// Zero-length chunk — log but do not post (rec.bytes would not grow).
			console.log('[video-dl hook] appendBuffer received a zero-length chunk (skipped)');
		} else {
			// Unrecognized chunk type — log for diagnostics (the eporner field
			// case: the prototype hook was replaced by the player library, so
			// the instance-level hook below is the safety net).
			console.log('[video-dl hook] appendBuffer received an unrecognized chunk type:',
				chunk && chunk.constructor ? chunk.constructor.name : typeof chunk);
		}
	};

	// Save a reference to the NATIVE appendBuffer BEFORE any hook replaces
	// it. The instance-level hook (in addSourceBuffer below) calls this
	// directly to avoid double-capture through the prototype hook.
	const nativeAppend = (typeof SourceBuffer !== 'undefined')
		? SourceBuffer.prototype.appendBuffer
		: null;

	// addSourceBuffer lives on MediaSource.prototype (it RETURNS a
	// SourceBuffer) — there is no SourceBuffer.prototype.addSourceBuffer.
	if (typeof MediaSource !== 'undefined' && MediaSource.prototype.addSourceBuffer) {
		const originalAdd = MediaSource.prototype.addSourceBuffer;
		MediaSource.prototype.addSourceBuffer = function (mimeType, ...rest) {
			const sb = originalAdd.call(this, mimeType, ...rest);
			// `this` is the MediaSource the page created — the same object
			// identity createObjectURL registered — so this lookup is
			// reliable. (Reading SourceBuffer.mediaSource instead is NOT:
			// some Chromium builds return a different object wrapper from
			// that getter, which breaks an identity Map.)
			const url = urlByMediaSource.get(this);
			if (url && sb) {
				urlBySourceBuffer.set(sb, url);
				capHookMap(urlBySourceBuffer);
				const track = trackCountByUrl.get(url) || 0;
				trackCountByUrl.set(url, track + 1);
				capHookMap(trackCountByUrl);
				trackIndexBySourceBuffer.set(sb, track);
				capHookMap(trackIndexBySourceBuffer);
				post({ type: 'mse-type', blobUrl: url, mimeType, track });

				// INSTANCE-LEVEL appendBuffer override (belt-and-suspenders).
				// The prototype hook (below) catches SourceBuffers created
				// through any path. But if the page's player library REPLACES
				// SourceBuffer.prototype.appendBuffer AFTER our hook runs (the
				// eporner field case — the library saves a reference to the
				// native implementation and overwrites the prototype), the
				// prototype hook is lost. An OWN property on the instance
				// SHADOWS any prototype-level replacement in JavaScript's
				// property lookup, so the capture survives.
				//
				// The instance hook calls the NATIVE appendBuffer directly
				// (not the prototype hook) to avoid double-capture. If the
				// page later replaces the prototype, the instance hook still
				// works (it doesn't depend on the prototype at all).
				const trackForSb = track;
				try {
					sb.appendBuffer = function (chunk, ...rest) {
						captureChunk(sb, chunk, trackForSb);
						// Call the native implementation directly. If the page
						// replaced the prototype, we still call native (the
						// page's replacement is on the prototype, which this
						// instance property shadows anyway).
						if (nativeAppend) return nativeAppend.call(sb, chunk, ...rest);
						// Fallback: try the current prototype (should not happen).
						const cur = SourceBuffer.prototype.appendBuffer;
						return cur ? cur.call(sb, chunk, ...rest) : undefined;
					};
				} catch { /* instance hook is best-effort; the prototype hook covers it */ }
			}
			return sb;
		};
	}

	// PROTOTYPE-LEVEL appendBuffer hook (the primary capture path for
	// SourceBuffers NOT created through our addSourceBuffer hook — e.g.
	// a page that caches the SourceBuffer reference before we hook it).
	if (typeof SourceBuffer !== 'undefined') {
		SourceBuffer.prototype.appendBuffer = function (chunk, ...rest) {
			captureChunk(this, chunk, 0);
			return nativeAppend.call(this, chunk, ...rest);
		};
	}

	/* ---------- short-lived-token observation ----------
	   Some video sites embed a short-lived admission token (a JWT) in the
	   STREAM URL — often in the PATH (/v1/g/current.<token>/play/master.m3u8).
	   When the token expires (minutes, not hours), every derived segment fetch
	   returns HTTP 403, and a download that outlives the token dies mid-stream.

	   The site's own PLAYER re-admits when its fetches 403: it requests a fresh
	   manifest URL carrying a fresh token. This hook watches the page's network
	   (fetch + XHR) for exactly that — any request URL carrying a JWT admission
	   token whose `exp` differs from the last one seen — and posts a
	   `token-refresh` message so the extension can swap the fresh token into an
	   in-flight download and finish it.

	   It is deliberately conservative: it only reacts to a token whose `exp`
	   CHANGED (a genuinely new admission), never to the first token (that is the
	   baseline, not a refresh), and it never modifies the page's requests — it
	   only observes, so a page that never re-admits is unaffected. */
	try {
		const JWT = (typeof globalThis !== 'undefined' && globalThis.PageVideoDlJwt) ||
			(typeof window !== 'undefined' && window.PageVideoDlJwt) || null;
		if (JWT && typeof JWT.findTokenInUrl === 'function') {
			// The last token seen per "token family" — keyed by the URL's
			// origin+shape minus the token, so a site that re-admits with a
			// fresh token is detected as a CHANGE, not a new unrelated token.
			// A Map keyed on the URL with the token stripped would be ideal,
			// but the simplest robust key is the origin + the path with the
			// token replaced by a placeholder.
			const lastExpByFamily = new Map();
			const FAMILY_CAP = 64;

			// The ONE family-key derivation (shared/jwt.js): origin + pathname
			// with the detected token blanked out, so admissions that differ
			// only in the token share a key — the same key the service worker's
			// registry and the content script's OPFS accumulation use.
			const familyKey = (url) => {
				if (typeof JWT.tokenFamilyKey === 'function') return JWT.tokenFamilyKey(url);
				return String(url);
			};

			const noteToken = (url) => {
				try {
					const found = JWT.findTokenInUrl(url);
					if (!found || typeof found.exp !== 'number') return;
					const key = familyKey(url);
					const prev = lastExpByFamily.get(key);
					if (prev === found.exp) return; // same token — not a refresh
					lastExpByFamily.set(key, found.exp);
					while (lastExpByFamily.size > FAMILY_CAP) {
						lastExpByFamily.delete(lastExpByFamily.keys().next().value);
					}
					// A CHANGE in exp = the page re-admitted with a fresh token.
					// Report it (the first sighting of a family is the baseline;
					// only a second, different exp is a refresh — but we report
					// every change and let the receiver dedupe/decide).
					post({
						type: 'token-refresh',
						url: String(url),
						exp: found.exp,
						iat: typeof found.iat === 'number' ? found.iat : null,
						isFirst: prev === undefined,
					});
				} catch { /* observation must never break the page */ }
			};

			// Hook fetch. The URL can be a string, a Request, or a URL object.
			if (typeof window.fetch === 'function') {
				const originalFetch = window.fetch;
				window.fetch = function (input, init) {
					try {
						let url = null;
						if (typeof input === 'string') url = input;
						else if (input && typeof input.url === 'string') url = input.url;
						if (url) noteToken(url);
					} catch { }
					return originalFetch.apply(this, arguments);
				};
			}

			// Hook XHR. open(method, url, ...) is where the URL is set.
			if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype.open) {
				const originalOpen = XMLHttpRequest.prototype.open;
				XMLHttpRequest.prototype.open = function (method, url) {
					try { if (typeof url === 'string') noteToken(url); } catch { }
					return originalOpen.apply(this, arguments);
				};
			}
		}
	} catch { /* token observation is best-effort; the capture must never break */ }
})();
