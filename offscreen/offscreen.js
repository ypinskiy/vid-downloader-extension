/* Offscreen document — the extension's document-scoped helper.
   A Chrome MV3 service worker has NO URL.createObjectURL and NO Web
   Audio API (both are document-scoped in Chromium — the worker throws
   on both, a page has both). So this tiny page, created on demand by
   background.js via chrome.offscreen, does the two things the worker
   cannot:
     1. create / revoke object URLs for blob saves — chrome.downloads
        then downloads the URL from the worker;
     2. decode an audio track (decodeAudioData). The worker then pulls
        the decoded channels back in base64 parts and encodes the WAV /
        MP3 itself (lamejs and the WAV writer are plain JS).

   BINARY DATA NEVER CROSSES THIS BOUNDARY AS A BLOB OR ArrayBuffer:
   Chrome's extension messaging serializes both to plain objects (they
   arrive as {} — verified, and a lost audio channel silently encodes
   as silence). Strings always survive, so bytes go as base64 both
   ways. Runtime messages are capped at 64 MiB, so the worker ships
   blob bytes in 1 MiB chunks (osBlobChunk) and pulls the decoded audio
   in 32 MiB parts (osDecodePart, 42.7 MiB base64) — a 30-minute stereo
   track is ~635 MiB of float32, far too big for one message in either
   direction. */
(() => {
	'use strict';

	/* The shared base64 pair lives in shared/binary.js (offscreen.html loads
	   it first): one implementation for every realm that moves bytes. */
	const BINARY = globalThis.PageVideoDlBinary;
	const base64ToBytes = BINARY.base64ToBytes;
	const bytesToBase64 = BINARY.bytesToBase64;

	/* Translated error strings: shared/i18n.js (loaded before this file) gives
	   the offscreen document the same L(key, fallback) wrapper every other
	   surface uses. The dictionaries are fetched from _locales/ — an extension
	   page may read its own package's files, so no WAR declaration is needed
	   here (unlike the content-script realm). */
	const I18N = globalThis.PageVideoDlI18n;
	if (I18N && typeof I18N.init === 'function') {
		I18N.init().catch(() => { /* English fallbacks cover it */ });
	}

	// 32 MiB of float32 = 8M samples; as base64 that is 42.7 MiB, under
	// the 64 MiB runtime-message cap with room to spare.
	const PART_SAMPLES = 8 * 1024 * 1024;

	// Assembled blobs, kept alive while their object URL is in use.
	// id -> { parts: [Uint8Array], blob: Blob|null, url: string|null }
	const blobs = new Map();
	// Decoded audio waiting to be pulled by the worker.
	// id -> { sampleRate, channels, length, data: [Float32Array] }
	const decoded = new Map();
	let seq = 0;
	const newId = () => 'b' + (++seq);

	chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
		if (!msg || typeof msg.type !== 'string') return;

		// Liveness probe: background.js pings until this answers, so a
		// message never races the listener registration.
		if (msg.type === 'offscreenPing') {
			sendResponse({ ok: true });
			return;
		}

		// Begin a blob: the worker ships the type, then its bytes in
		// base64 chunks (osBlobChunk).
		if (msg.type === 'osBeginBlob') {
			const id = newId();
			blobs.set(id, { parts: [], blob: null, url: null, type: String(msg.mime || ''), size: Number(msg.size) || 0 });
			sendResponse({ ok: true, blobId: id });
			return;
		}

		// One base64 chunk of the blob's bytes.
		if (msg.type === 'osBlobChunk') {
			const rec = blobs.get(msg.blobId);
			if (!rec || rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob (already finished?)') }); return; }
			try {
				rec.parts.push(base64ToBytes(msg.b64));
				sendResponse({ ok: true });
			} catch (e) {
				sendResponse({ ok: false, error: String((e && e.message) || e) });
			}
			return;
		}

		// Drop a partially shipped blob (the worker gave up on it).
		if (msg.type === 'osAbort') {
			blobs.delete(msg.blobId);
			sendResponse({ ok: true });
			return;
		}

		// All chunks arrived: assemble the Blob.
		if (msg.type === 'osFinishBlob') {
			const rec = blobs.get(msg.blobId);
			if (!rec) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
			try {
				rec.blob = new Blob(rec.parts, { type: rec.type || '' });
				rec.parts = [];
				sendResponse({ ok: true, size: rec.blob.size });
			} catch (e) {
				blobs.delete(msg.blobId);
				sendResponse({ ok: false, error: String((e && e.message) || e) });
			}
			return;
		}

		// Create the object URL the worker passes to chrome.downloads.
		if (msg.type === 'osObjectUrl') {
			const rec = blobs.get(msg.blobId);
			if (!rec || !rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
			try {
				rec.url = URL.createObjectURL(rec.blob);
				// The object URL is the chrome.downloads target for this
				// save — if a file ever lands under a blob-UUID name, this
				// is the line that shows which save it was.
				console.log(`[video-dl offscreen] object URL for blob ${msg.blobId}: type="${rec.blob.type}" size=${rec.blob.size} -> ${rec.url}`);
				sendResponse({ ok: true, url: rec.url });
			} catch (e) {
				sendResponse({ ok: false, error: String((e && e.message) || e) });
			}
			return;
		}

		// Decode the assembled blob's audio track and keep the channels
		// here until the worker pulls them (osDecodePart) and revokes
		// (osRevoke). The response is metadata only — the sample data
		// never fits in one message for long videos.
		if (msg.type === 'osDecode') {
			const rec = blobs.get(msg.blobId);
			if (!rec || !rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
			(async () => {
				const AC = (typeof OfflineAudioContext === 'function')
					? OfflineAudioContext
					: ((typeof AudioContext === 'function') ? AudioContext : null);
				if (!AC) { sendResponse({ ok: false, error: L('errNoAudioContext', 'No audio context in this browser.') }); return; }
				let ctx = null;
				try {
					ctx = (AC === OfflineAudioContext)
						? new OfflineAudioContext(2, 1, 44100)
						: new AudioContext();
					const buf = await ctx.decodeAudioData(await rec.blob.arrayBuffer());
					const data = [];
					for (let i = 0; i < buf.numberOfChannels; i++) {
						// A copy: the AudioBuffer's storage may be freed
						// when the context closes.
						data.push(new Float32Array(buf.getChannelData(i)));
					}
					decoded.set(msg.blobId, {
						sampleRate: buf.sampleRate,
						channels: buf.numberOfChannels,
						length: buf.length,
						data,
					});
					const partCount = Math.max(1, Math.ceil(buf.length / PART_SAMPLES));
					sendResponse({
						ok: true,
						sampleRate: buf.sampleRate,
						channels: buf.numberOfChannels,
						length: buf.length,
						partCount,
					});
				} catch (e) {
					sendResponse({ ok: false, error: String((e && e.message) || e) });
				} finally {
					blobs.delete(msg.blobId); // the blob's work is done
					if (ctx && typeof ctx.close === 'function') {
						try { ctx.close().catch(() => { }); } catch { }
					}
				}
			})();
			return true; // async response
		}

		// One base64 part of one decoded channel (PART_SAMPLES samples).
		if (msg.type === 'osDecodePart') {
			const rec = decoded.get(msg.blobId);
			if (!rec) { sendResponse({ ok: false, error: L('errUnknownDecoded', 'Unknown decoded audio (revoked?)') }); return; }
			const c = Math.max(0, Math.min(rec.channels - 1, Number(msg.channel) || 0));
			const p = Math.max(0, Math.floor(Number(msg.part) || 0));
			const start = p * PART_SAMPLES;
			if (start >= rec.length) { sendResponse({ ok: true, b64: '' }); return; }
			const sub = rec.data[c].subarray(start, Math.min(rec.length, start + PART_SAMPLES));
			const bytes = new Uint8Array(sub.buffer, sub.byteOffset, sub.byteLength);
			sendResponse({ ok: true, b64: bytesToBase64(bytes) });
			return;
		}

		// Play the completion "ding" with real Web Audio. A Chrome MV3
		// service worker has NO AudioContext (document-scoped); this
		// extension page does (the AUDIO_PLAYBACK reason). Extension
		// pages are exempt from the autoplay policy, so it rings even
		// hidden. `window.__lastDing` is a test hook (the e2e suite
		// reads it to prove the ding was scheduled).
		if (msg.type === 'osPlayTone') {
			(async () => {
				if (typeof AudioContext !== 'function') { sendResponse({ ok: false, error: L('errNoAudioContext', 'No audio context in this browser.') }); return; }
				let ctx = null;
				try {
					ctx = new AudioContext();
					if (ctx.state === 'suspended') {
						try { await ctx.resume(); } catch { }
					}
					const t0 = ctx.currentTime;
					const vol = Math.max(0.001, Number(msg.volume) || 0.2);
					const tones = (msg.tones || []).map((t) => ({
						f: Number(t && t.f) || 880,
						at: Math.max(0, Number(t && t.at) || 0),
						dur: Math.max(0.05, Number(t && t.dur) || 0.25),
					}));
					for (const t of tones) {
						const osc = ctx.createOscillator();
						const gain = ctx.createGain();
						osc.type = 'sine';
						osc.frequency.value = t.f;
						gain.gain.setValueAtTime(0.0001, t0 + t.at);
						gain.gain.exponentialRampToValueAtTime(vol, t0 + t.at + 0.02);
						gain.gain.exponentialRampToValueAtTime(0.0001, t0 + t.at + t.dur);
						osc.connect(gain);
						gain.connect(ctx.destination);
						osc.start(t0 + t.at);
						osc.stop(t0 + t.at + t.dur + 0.05);
					}
					try {
						window.__lastDing = { at: Date.now(), tones };
					} catch { }
					sendResponse({ ok: true, played: tones.length });
					setTimeout(() => { try { ctx.close().catch(() => { }); } catch { } }, 900);
				} catch (e) {
					sendResponse({ ok: false, error: String((e && e.message) || e) });
					if (ctx) { try { ctx.close().catch(() => { }); } catch { } }
				}
			})();
			return true; // async response
		}

		// Free everything kept for this id: the object URL (if any), the
		// assembled blob, and any decoded channels.
		if (msg.type === 'osRevoke') {
			const rec = blobs.get(msg.blobId);
			if (rec) {
				if (rec.url) {
					try { URL.revokeObjectURL(rec.url); } catch { /* already gone */ }
				}
				blobs.delete(msg.blobId);
			}
			decoded.delete(msg.blobId);
			sendResponse({ ok: true });
			return;
		}
	});
})();
