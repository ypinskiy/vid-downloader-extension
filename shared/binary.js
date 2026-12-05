/* Shared binary plumbing — pure functions, no chrome APIs.
   Loaded by EVERY realm that moves bytes: the service worker (importScripts),
   the content script (manifest content_scripts), the popup page and the
   offscreen document (<script>). It attaches PageVideoDlBinary to globalThis.

   Why base64 at all: Chrome's extension messaging serializes Blob /
   ArrayBuffer / typed arrays to plain objects ({} — verified; a lost audio
   channel silently encodes as silence), so every binary hop in this
   extension ships bytes as a base64 string. One implementation, no drift
   between the four realms that used to each carry their own copy. */
(() => {
	'use strict';

	/** Bytes (Uint8Array or anything with .length/.subarray) -> base64.
	    Chunked: one String.fromCharCode.apply call with more args than the
	    engine allows would throw, so the conversion goes in 0x8000-byte
	    slices. */
	function bytesToBase64(bytes) {
		let bin = '';
		const CHUNK = 0x8000; // keep fromCharCode.apply under the arg-count limit
		for (let i = 0; i < bytes.length; i += CHUNK) {
			bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
		}
		return btoa(bin);
	}

	/** base64 string -> Uint8Array. */
	function base64ToBytes(b64) {
		const bin = atob(String(b64 || ''));
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}

	(globalThis || self).PageVideoDlBinary = { bytesToBase64, base64ToBytes };
})();