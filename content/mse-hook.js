/* MAIN-world hook, injected at document_start.
   Records MediaSource (HLS/DASH) segments as they are appended, and maps
   MediaSource objects to their blob: URLs, so blob:-sourced videos can be
   downloaded even when the data only ever existed as appended chunks. */
(() => {
	'use strict';
	const TAG = '__pageVideoGrabber';
	if (window[TAG] === 'installed') return;
	window[TAG] = 'installed';

	const post = (payload) => {
		try { window.postMessage({ __pv: TAG, ...payload }, '*'); } catch { }
	};

	const urlByMediaSource = new Map();
	// SourceBuffer -> blob URL. Keyed by the SourceBuffer object itself
	// (method dispatch preserves the caller's identity): in some
	// Chromium builds the SourceBuffer.mediaSource getter returns a
	// different object wrapper than the MediaSource the page created,
	// which breaks a Map keyed on that read-back reference.
	const urlBySourceBuffer = new Map();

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
					if (su === url) urlBySourceBuffer.delete(sb);
				}
				break;
			}
		}
		return originalRevoke(url, ...rest);
	};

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
				post({ type: 'mse-type', blobUrl: url, mimeType });
			}
			return sb;
		};
	}

	if (typeof SourceBuffer !== 'undefined') {
		const originalAppend = SourceBuffer.prototype.appendBuffer;
		SourceBuffer.prototype.appendBuffer = function (chunk, ...rest) {
			const url = urlBySourceBuffer.get(this);
			if (url) {
				let data = null;
				try {
					if (chunk instanceof ArrayBuffer) data = new Uint8Array(chunk);
					else if (ArrayBuffer.isView(chunk)) {
						data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
					}
				} catch { }
				if (data) post({ type: 'mse-chunk', blobUrl: url, data });
			}
			return originalAppend.call(this, chunk, ...rest);
		};
	}
})();
