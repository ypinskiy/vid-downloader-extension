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
	// 32 MiB of raw bytes (the osGetBlobPart pull of a remuxed MP4);
	// as base64 that is 42.7 MiB — the same budget, same safety.
	const PULL_PART_BYTES = 32 * 1024 * 1024;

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

		// One 32 MiB base64 part of a registered blob's bytes (the MP4
		// pull-back after a TS remux — the audio modes need the bytes in
		// the worker to decode; see bg-io.js's remux section). The worker
		// knows the size from the osRemux answer and loops parts until it
		// has them all, then revokes the document's copy.
		if (msg.type === 'osGetBlobPart') {
			const rec = blobs.get(msg.blobId);
			if (!rec || !rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
			const p = Math.max(0, Math.floor(Number(msg.part) || 0));
			const start = p * PULL_PART_BYTES;
			if (start >= rec.blob.size) { sendResponse({ ok: true, b64: '' }); return; }
			const end = Math.min(rec.blob.size, start + PULL_PART_BYTES);
			// slice().arrayBuffer() is async — respond from the promise.
			rec.blob.slice(start, end).arrayBuffer().then((buf) => {
				sendResponse({ ok: true, b64: bytesToBase64(new Uint8Array(buf)) });
			}).catch((e) => {
				sendResponse({ ok: false, error: String((e && e.message) || e) });
			});
			return true; // async response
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

		// TS -> MP4 remux (Mediabunny). The worker ships an assembled
		// MPEG-TS blob here (osBeginBlob/osBlobChunk/osFinishBlob) and asks
		// for an MP4. Mediabunny's Conversion COPIES the H.264/HEVC/AAC/MP3
		// packets losslessly when they map into MP4, and TRANSCODES via
		// WebCodecs when they do not (e.g. MPEG-2 video) — the hybrid the
		// feature is built on. The MP4 is kept here as a registered blob with
		// an object URL the worker hands to chrome.downloads; the worker
		// revokes it (osRevoke) once the save settles. The TS blob is freed
		// either way (its work is done).
		if (msg.type === 'osRemux') {
			(async () => {
				const rec = blobs.get(msg.blobId);
				if (!rec || !rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
				const MB = globalThis.Mediabunny;
				if (!MB || typeof MB.Conversion !== 'function' || typeof MB.MPEG_TS === 'undefined') {
					sendResponse({ ok: false, error: L('errNoMediaToolkit', 'The media toolkit is not available in this browser build.') });
					return;
				}
				try {
					const input = new MB.Input({ formats: [MB.MPEG_TS], source: new MB.BlobSource(rec.blob) });
					const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target: new MB.BufferTarget() });
					const conv = await MB.Conversion.init({ input, output });
					await conv.execute();
					const buf = output.target.buffer;
					if (!buf || !buf.byteLength) throw new Error(L('errRemuxEmpty', 'The remux produced no data.'));
					const id = newId();
					const mp4Blob = new Blob([buf], { type: 'video/mp4' });
					const url = URL.createObjectURL(mp4Blob);
					blobs.set(id, { parts: [], blob: mp4Blob, url, type: 'video/mp4', size: mp4Blob.size });
					blobs.delete(msg.blobId); // the TS blob's work is done
					console.log(`[video-dl offscreen] remuxed TS -> MP4: ${mp4Blob.size} bytes -> ${url}`);
					sendResponse({ ok: true, blobId: id, url, size: mp4Blob.size });
				} catch (e) {
					blobs.delete(msg.blobId);
					sendResponse({ ok: false, error: String((e && e.message) || e) });
				}
			})();
			return true; // async response
		}

		// MULTI-TRACK MERGE: the worker ships N track blobs here (each a
		// clean single-track fMP4 — the content script reconstructed them
		// from a multi-SourceBuffer capture's slice log) and asks for ONE
		// valid multi-track MP4. A capture of separate video+audio
		// SourceBuffers is two fMP4 tracks interleaved into one byte stream
		// — malformed (a wrong duration, playback that stops early — the
		// "13-hour file" report). Each track is demuxed here (Mediabunny
		// Input; no WebCodecs is needed to demux) and its ENCODED packets
		// are fed into a single Mp4OutputFormat via addVideoTrack +
		// addAudioTrack — a lossless packet copy, the same principle as the
		// TS remux. The merged MP4 is kept as a registered blob with an
		// object URL (the worker pulls the bytes back / uses the URL); the
		// source track blobs are freed either way.
		if (msg.type === 'osMergeTracks') {
			(async () => {
				const ids = Array.isArray(msg.blobIds) ? msg.blobIds : [];
				const recs = [];
				for (const id of ids) { const r = blobs.get(id); if (r && r.blob) recs.push(r); }
				const MB = globalThis.Mediabunny;
				if (!MB || typeof MB.Input !== 'function' || typeof MB.EncodedVideoPacketSource !== 'function' || typeof MB.EncodedAudioPacketSource !== 'function' || typeof MB.Mp4OutputFormat !== 'function') {
					sendResponse({ ok: false, error: L('errNoMediaToolkit', 'The media toolkit is not available in this browser build.') });
					return;
				}
				if (recs.length < 2) {
					sendResponse({ ok: false, error: L('errMergeNeedsTracks', 'A merge needs at least two tracks.') });
					return;
				}
				let inputs = [];
				try {
					const videoTracks = [];
					const audioTracks = [];
					for (const rec of recs) {
						// REPAIR before demuxing: a seek-driven capture appends
						// fragments out of order, re-appends windows, and may
						// even mix rendition generations (verified in the field:
						// 720p -> 480p -> 360p all in one capture). The raw byte
						// stream's baseMediaDecodeTime jumps back and forth, which
						// the MP4 muxer rejects ("Timestamps cannot be smaller than
						// the largest timestamp of the previous GOP") — and a naive
						// packet-level PTS sort would instead scramble each GOP's
						// decode order (B-frames). repairFragmentOrder dedupes the
						// re-appends, keeps the rendition group with the widest
						// timeline coverage, and stable-sorts the fragments by tfdt —
						// fragment-internal decode order untouched (shared/fmp4.js).
						let trackBytes = new Uint8Array(await rec.blob.arrayBuffer());
						const FMP4 = globalThis.PageVideoDlFmp4;
						if (FMP4 && typeof FMP4.repairFragmentOrder === 'function') {
							try { trackBytes = FMP4.repairFragmentOrder(trackBytes).bytes; } catch (e) {
								console.warn('[video-dl offscreen] fragment-order repair failed, merging as-is:', e);
							}
						}
						const input = new MB.Input({ formats: [MB.MP4], source: new MB.BufferSource(trackBytes) });
						inputs.push(input);
						for (const t of await input.getVideoTracks()) videoTracks.push(t);
						for (const t of await input.getAudioTracks()) audioTracks.push(t);
					}
					if (!videoTracks.length && !audioTracks.length) {
						throw new Error(L('errMergeNoTracks', 'The capture contained no decodable media tracks.'));
					}
					const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target: new MB.BufferTarget() });
					// The packet-source constructors take the CODEC STRING
					// directly (not an options object), and the MP4 muxer
					// needs each track's decoderConfig (the avcC description)
					// as the per-packet meta — see FINDINGS / the merge spec.
					const vSources = videoTracks.map((t) => new MB.EncodedVideoPacketSource(t.codec));
					const aSources = audioTracks.map((t) => new MB.EncodedAudioPacketSource(t.codec));
					for (const s of vSources) output.addVideoTrack(s);
					for (const s of aSources) output.addAudioTrack(s);
					await output.start();
					const pump = async (track, source) => {
						const sink = new MB.EncodedPacketSink(track);
						const dc = await track.getDecoderConfig();
						let pkt = await sink.getFirstPacket();
						while (pkt) {
							if (!pkt.isMetadataOnly) await source.add(pkt, { decoderConfig: dc });
							pkt = await sink.getNextPacket(pkt);
						}
						await source.close();
					};
					const pumps = [];
					videoTracks.forEach((t, i) => pumps.push(pump(t, vSources[i])));
					audioTracks.forEach((t, i) => pumps.push(pump(t, aSources[i])));
					await Promise.all(pumps);
					await output.finalize();
					const buf = output.target.buffer;
					if (!buf || !buf.byteLength) throw new Error(L('errMergeEmpty', 'The merge produced no data.'));
					const id = newId();
					const mp4Blob = new Blob([buf], { type: 'video/mp4' });
					const url = URL.createObjectURL(mp4Blob);
					blobs.set(id, { parts: [], blob: mp4Blob, url, type: 'video/mp4', size: mp4Blob.size });
					console.log(`[video-dl offscreen] merged ${recs.length} track(s) (${videoTracks.length}v+${audioTracks.length}a) -> MP4: ${mp4Blob.size} bytes -> ${url}`);
					sendResponse({ ok: true, blobId: id, url, size: mp4Blob.size });
				} catch (e) {
					sendResponse({ ok: false, error: String((e && e.message) || e) });
				} finally {
					for (const input of inputs) { try { await input.dispose(); } catch { } }
					for (const bid of ids) blobs.delete(bid); // the source track blobs' work is done
				}
			})();
			return true; // async response
		}

		// Opus (WebM) audio encode. The worker ships the SOURCE media blob
		// here (osBeginBlob/osBlobChunk/osFinishBlob) and asks for its audio
		// track encoded as Opus in a WebM container. The Opus encoder is
		// WebCodecs AudioEncoder — document-scoped, so it lives HERE (the
		// worker has no WebCodecs): decodeAudioData the source's track, feed
		// the AudioBuffer to Mediabunny's AudioBufferSource (codec 'opus'),
		// mux to WebMOutputFormat. The WebM is kept as a registered blob with
		// an object URL (the worker pulls the bytes back and revokes it once
		// the save settles). The source blob is freed either way.
		if (msg.type === 'osEncodeOpus') {
			(async () => {
				const rec = blobs.get(msg.blobId);
				if (!rec || !rec.blob) { sendResponse({ ok: false, error: L('errUnknownBlob', 'Unknown blob') }); return; }
				const MB = globalThis.Mediabunny;
				if (!MB || typeof MB.AudioBufferSource !== 'function' || typeof MB.WebMOutputFormat !== 'function') {
					sendResponse({ ok: false, error: L('errNoMediaToolkit', 'The media toolkit is not available in this browser build.') });
					return;
				}
				const AC = (typeof OfflineAudioContext === 'function')
					? OfflineAudioContext
					: ((typeof AudioContext === 'function') ? AudioContext : null);
				if (!AC) { sendResponse({ ok: false, error: L('errNoAudioContext', 'No audio context in this browser.') }); return; }
				let ctx = null;
				try {
					ctx = (AC === OfflineAudioContext)
						? new OfflineAudioContext(2, 1, 44100)
						: new AudioContext();
					// Decode the source's audio track. A no-audio source throws
					// here — the same clean failure as the WAV/MP3 path.
					const audio = await ctx.decodeAudioData(await rec.blob.arrayBuffer());
					// Encode to WebM/Opus. The AudioBufferSource takes Web Audio
					// AudioBuffers; one add() per buffer, placed in order.
					const bitrate = Math.max(0, Number(msg.bitrate) || 0);
					const source = new MB.AudioBufferSource(bitrate > 0 ? { codec: 'opus', bitrate } : { codec: 'opus' });
					const output = new MB.Output({ format: new MB.WebMOutputFormat(), target: new MB.BufferTarget() });
					output.addAudioTrack(source);
					await output.start();
					await source.add(audio);
					await output.finalize();
					const buf = output.target.buffer;
					if (!buf || !buf.byteLength) throw new Error(L('errEncodeEmpty', 'The encode produced no data.'));
					const id = newId();
					const webmBlob = new Blob([buf], { type: 'audio/webm' });
					const url = URL.createObjectURL(webmBlob);
					blobs.set(id, { parts: [], blob: webmBlob, url, type: 'audio/webm', size: webmBlob.size });
					blobs.delete(msg.blobId); // the source blob's work is done
					console.log(`[video-dl offscreen] encoded Opus (WebM): ${webmBlob.size} bytes -> ${url}`);
					sendResponse({ ok: true, blobId: id, url, size: webmBlob.size });
				} catch (e) {
					blobs.delete(msg.blobId);
					sendResponse({ ok: false, error: String((e && e.message) || e) });
				} finally {
					if (ctx && typeof ctx.close === 'function') {
						try { ctx.close().catch(() => { }); } catch { }
					}
				}
			})();
			return true; // async response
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
