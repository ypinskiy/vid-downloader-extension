/* Content script part 3 of 3 — downloads, full capture, subtitles, messaging.

   Loaded LAST by manifest.json. The download strategy chain (in-page fetch, chunk-port
   streaming), the full-capture player drive, WebVTT subtitle extraction, the message API
   the popup talks to, the right-click mark — and the file's boot calls at its end
   (refreshVideoState, notifyChange, cleanStaleCaptures, loadSiteBlock).

   Classic-script part: shares ONE global scope with the other parts of
   this surface, in load order. Top-level const/let are lexical (TDZ until
   their declaration runs); function declarations hoist WITHIN this file only.
   Keep the load order intact when editing. */

'use strict';

/* Translated error strings: shared/i18n.js is loaded before this script (the
   manifest's content_scripts js array), so the L(key, fallback) global exists
   here too. The dictionaries are fetched from _locales/ — that requires the
   web_accessible_resources declaration in manifest.json; when it cannot be
   read (a blocked WAR, a test sandbox) every lookup falls back to its English
   string and nothing breaks. init() runs WITHOUT a root: there is no markup of
   ours on the host page to translate — only the strings below need it. */
const I18N = globalThis.PageVideoDlI18n || null;
if (I18N && typeof I18N.init === 'function') {
	I18N.init().catch(() => { /* English fallbacks cover it */ });
}

/* ---------- downloading ---------- */

/** True when a failed transfer was CANCELED by the user. Unlike an
    ordinary failure, a cancellation must stop the strategy chain —
    falling through would just start another download of the same
    video. All cancel paths (stream result, chrome.downloads.cancel,
    the background fetch flag) surface with this message. */
const isCanceledError = (e) => /cancel/i.test(String((e && e.message) || e || ''));

/* PROTOCOL CODE — deliberately NOT translated: isCanceledError (above) and
   isCancelMessage (bg-downloads.js) detect a user cancel by matching /cancel/i
   against the error text, and that text crosses realms as plain strings (the
   background's chunk-job result arrives here as one). A translated "canceled"
   message would silently break cancel detection in every locale whose word for
   it does not contain "cancel" (fr, uk): a deliberate stop would fall through
   to the fallback strategies and fire failure notifications. Same category as
   'no-mark' / 'no-host-permission': machine-consumed strings stay English; the
   UI layer translates what it shows (the popup's own cancel settle displays
   L('errCanceled')). */
const ERR_CANCELED = 'Download was canceled.';

// Cloudflare's INTERACTIVE browser check (cf-mitigated: challenge) — raised by
// the worker when no header/cookie/Referer retry can ever pass it (a fetch()
// cannot execute the challenge's JavaScript). It is rethrown UN-aggregated by
// the strategy chain below so the popup shows the plain-language explanation
// instead of the cryptic "all strategies failed" string. Machine-consumed: it
// stays English as it crosses realms (same category as ERR_CANCELED).
const ERR_CLOUDFLARE_CHALLENGE = 'ERR_CLOUDFLARE_CHALLENGE';
const isCloudflareChallengeError = (e) => String((e && e.message) || e || '') === ERR_CLOUDFLARE_CHALLENGE;
const ERR_SHIELD_CHALLENGE = 'ERR_SHIELD_CHALLENGE';
const isShieldChallengeError = (e) => String((e && e.message) || e || '') === ERR_SHIELD_CHALLENGE;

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
   (autoplay policy), run it at high rate, and keep playback resumed AT
   the buffered edge (a backward seek nudge re-arms fetch-on-seek
   players without skipping anything). NEVER hop forward into unbuffered
   territory: a real site player fetches around its playhead and cancels
   in-flight fetches on seek, so every skipped region stays a hole — the
   field round-3 "does not play correctly" file. Stop when the buffer
   covers the whole timeline, the player stops making progress, or the
   timeout elapses; the element's state (mute / rate / pause) is restored. */

const FULL_CAPTURE_TIMEOUT_MS = 60 * 1000; // idle cap: give up after a minute WITHOUT buffer growth
const FULL_CAPTURE_HARD_CAP_MS = 15 * 60 * 1000; // absolute cap — a steadily appending player can run for minutes (a 74-minute video), but never forever
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Coverage vocabulary for the drive. A scrubbed player's buffer is a set of
// DISJOINT ranges with holes (the field round-4 file: [0,2] + [10,14] +
// [16,20] — everything a seek left unfetched). Gaps ≤ HOLE_MIN_S are NOT
// chased: MSE audio/video ranges stagger at segment boundaries, so small
// transient gaps can be unfillable range-alignment noise rather than missing
// content. It stays SMALL (a capture loses every byte it never appended —
// the 3.5 s timeline with a 1.5 s tail hole MUST still drive to fill it).
const HOLE_MIN_S = 0.75;
const RANGE_MERGE_TOL_S = 0.4;

function bufferedEnd(video) {
	try {
		const b = video.buffered;
		if (!b || !b.length) return null;
		const end = b.end(b.length - 1);
		return Number.isFinite(end) ? end : null;
	} catch { return null; }
}

/** video.buffered as sorted, merged ranges (overlaps and near-adjacent
    ranges — MSE segment staggering — count as one contiguous region). */
function mergedBufferRanges(video) {
	try {
		const b = video.buffered;
		if (!b || !b.length) return [];
		const out = [{ start: b.start(0), end: b.end(0) }];
		for (let i = 1; i < b.length; i++) {
			const s = b.start(i), e = b.end(i);
			const last = out[out.length - 1];
			if (s <= last.end + RANGE_MERGE_TOL_S) last.end = Math.max(last.end, e);
			else out.push({ start: s, end: e });
		}
		return out;
	} catch { return []; }
}

/** The timeline regions [0,duration] the buffer does NOT cover (>HOLE_MIN_S):
    in front of the first range, between ranges, and past the last one. */
function timelineHoles(video, duration) {
	const rs = mergedBufferRanges(video);
	if (!rs.length) return [{ start: 0, end: duration }];
	const holes = [];
	if (rs[0].start > HOLE_MIN_S) holes.push({ start: 0, end: rs[0].start });
	for (let i = 1; i < rs.length; i++) {
		if (rs[i].start - rs[i - 1].end > HOLE_MIN_S) holes.push({ start: rs[i - 1].end, end: rs[i].start });
	}
	const tail = duration - rs[rs.length - 1].end;
	if (tail > HOLE_MIN_S) holes.push({ start: rs[rs.length - 1].end, end: duration });
	return holes;
}

/** Seconds of [0,duration] the buffer covers — the drive's progress metric
    (bufferedEnd alone cannot see a hole behind the edge). */
function coveredArea(video, duration) {
	let a = 0;
	for (const r of mergedBufferRanges(video)) {
		a += Math.max(0, Math.min(r.end, duration) - Math.max(r.start, 0));
	}
	return a;
}

function bufferedCovers(video, duration) {
	// GAP-AWARE: start(0)=0 with end=timeline-end can still hide a MIDDLE hole
	// (the old check read that as "covered" — the field round-3 lesson), and a
	// scrubbed player's buffer often does not start at 0 either (round 4).
	const rs = mergedBufferRanges(video);
	if (!rs.length) return false;
	if (rs[0].start > 1) return false;
	if (rs[rs.length - 1].end < duration - 1) return false;
	for (let i = 1; i < rs.length; i++) {
		if (rs[i].start - rs[i - 1].end > HOLE_MIN_S) return false;
	}
	return true;
}

/** Drive `entry`'s player until its MediaSource buffer covers the WHOLE
    timeline — HOLE-DRIVEN: every pass finds the largest uncovered region of
    [0,duration] (a scrubbed player's buffer is disjoint ranges: holes in
    front of, between, and past them), seeks near that hole's start, and STAYS
    there until it fills or the fetch stalls. Aiming near the start works
    because fetches are segment-granular — a player fetching around its
    playhead backfills to the segment boundary just before — and the fast
    muted playback then moves FORWARD contiguously from there. The drive
    NEVER blind-hops forward into unbuffered territory with more content
    behind it (a real player cancels in-flight fetches on seek, so every
    skipped region stays a hole: field rounds 3 AND 4). Resolves true when
    the buffer covers the whole duration. `isCanceled()` is polled each step
    (a cancel aborts the download); `onTick` reports the growing capture.
    Live streams (no finite duration) are not driven. The idle cap restarts
    on covered-area growth; a dead player is abandoned after a bounded
    no-growth window. */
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

	// The idle cap RESTARTS on every buffer advance: a long video keeps the
	// player appending for minutes, and a fixed cap would cut the drive off
	// mid-stream (the field case: 74 minutes of video). The hard cap is the
	// absolute backstop. A dead player is abandoned after a bounded window
	// of consecutive no-growth (elapsed time, not pass count — see below).
	// Any advance restarts both windows.
	let deadline = Date.now() + FULL_CAPTURE_TIMEOUT_MS;
	const hardDeadline = Date.now() + FULL_CAPTURE_HARD_CAP_MS;
	// A DEAD player (a declared timeline nothing more can ever fill — the
	// mse-live fixture shape) is given a bounded window of consecutive
	// no-growth, measured in ELAPSED time: a pass-count limit multiplied by
	// the gated chase's per-pass stall guard and made a retry take minutes.
	// A slow-but-alive player keeps growing (any advance resets the window),
	// so long timelines are unaffected.
	const DEAD_PLAYER_MS = 8000;
	let stalled = 0;
	let stallSince = null;
	let lastArea = -1;
	try {
		while (Date.now() < deadline && Date.now() < hardDeadline) {
			if (isCanceled && isCanceled()) throw new Error(ERR_CANCELED);
			if (bufferedCovers(video, duration)) break;
			const holes = timelineHoles(video, duration);
			if (!holes.length) break; // not covered but no >tolerance gap: nothing left to aim at
			// Fill the LARGEST hole first — it is the biggest playhead jump in the
			// saved file. AIM: prefer resuming playback just INSIDE the buffer,
			// right before the hole (a range ending at/near h.start) — playback
			// then drives the fill around the playhead, the proven-fast shape.
			// Only jump inside an UNREACHABLE hole (no buffered neighbor behind it
			// — the [0,10) start-hole case) when there is no buffer to resume from.
			const h = holes.reduce((a, b) => ((b.end - b.start) > (a.end - a.start) ? b : a));
			let left = null;
			for (const r of mergedBufferRanges(video)) {
				if (r.end <= h.start + 0.2 && r.end >= h.start - 1.5 && (!left || r.end > left.end)) left = r;
			}
			const aim = left ? Math.max(0, left.end - 0.3)
				: Math.min(duration - 0.5, h.start + 0.5);
			console.log(`[video-dl content] drive pass: ${holes.length} hole(s), aiming ${aim.toFixed(1)} for hole ${h.start.toFixed(1)}-${h.end.toFixed(1)} (area ${coveredArea(video, duration).toFixed(1)}/${duration.toFixed(1)})`);
			try { if (Math.abs(video.currentTime - aim) > 0.2) video.currentTime = aim; else video.currentTime = aim + 0.35; } catch { }
			// HOLE WAIT — stay on this hole until it FILLS or the fetch STALLS.
			// Re-seeking every pass would cancel a real player's in-flight
			// fetches and the hole would never fill (the field round-3 thrash).
			const waitDeadline = Date.now() + 30000;
			let grewAt = Date.now();
			let lastWaitArea = coveredArea(video, duration);
			while (Date.now() < waitDeadline) {
				if (isCanceled && isCanceled()) throw new Error(ERR_CANCELED);
				const still = timelineHoles(video, duration)
					.some((x) => x.end > h.start + 0.5 && x.start < Math.min(h.end, duration) - 0.5);
				if (!still) break;
				const a2 = coveredArea(video, duration);
				if (a2 > lastWaitArea + 0.3) { lastWaitArea = a2; grewAt = Date.now(); }
				else if (Date.now() - grewAt > 6000) break; // the fetch stalled — the outer logic decides
				if (onTick) { try { onTick(); } catch { } }
				await sleep(250);
			}
			const nowArea = coveredArea(video, duration);
			if (nowArea - lastArea < 0.5) {
				stalled++;
				if (stallSince == null) stallSince = Date.now();
				if (Date.now() - stallSince > DEAD_PLAYER_MS) {
					console.log(`[video-dl content] full-capture drive: no growth for ${Math.round((Date.now() - stallSince) / 1000)}s — the player is not fetching, stopping at ${nowArea.toFixed(1)}s covered of ${duration.toFixed(1)}s`);
					break;
				}
			} else {
				stalled = 0;
				stallSince = null;
				deadline = Date.now() + FULL_CAPTURE_TIMEOUT_MS; // progress: restart the idle cap
			}
			lastArea = nowArea;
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

/* ---------- warm-up drive (empty-capture MSE saves) ----------
   A capture can be empty for the SIMPLEST reason: nobody has played the
   video yet — a player that never started buffering has appended NOTHING,
   and the row fails with "play the video briefly". The extension can do
   that itself: muted playback needs no user gesture, so when a MediaSource
   capture has zero bytes at download time, drive muted play() and WAIT for
   the appends instead of failing. This is also the discriminator for a
   BLIND capture (the eporner failure mode): if the element's BUFFERED end
   advances while rec.bytes stays 0, the appendBuffer capture went dark —
   the warm-up reports that fact so the field log can tell "player produced
   nothing" apart from "capture is blind" without content-console access. */

const WARMUP_TIMEOUT_MS = 15 * 1000; // a cold player's first segment must arrive well inside this
const WARMUP_POLL_MS = 500;

/** Warm an EMPTY capture up: muted play(), poll for appends. Resolves
    { ok, bytes, maxBuffered } — `bytes` is what the capture holds once the
    warm-up ends (0 on timeout), `maxBuffered` the furthest buffered end seen
    (the blind-capture discriminator). A cancel throws ERR_CANCELED. */
async function warmupCapture(entry, src, isCanceled, onTick) {
	const video = entry && entry.el;
	if (!video) return { ok: false, bytes: 0, maxBuffered: 0 };
	let origMuted = false, wasPaused = true;
	try { origMuted = !!video.muted; } catch { }
	try { wasPaused = !!video.paused; } catch { }
	console.log(`[video-dl content] warm-up starting: the capture has 0 bytes — driving muted play() and waiting for appends (up to ${WARMUP_TIMEOUT_MS}ms)`);
	try {
		video.muted = true; // muted autoplay is allowed without a gesture
		const p = video.play();
		if (p && p.catch) p.catch(() => { }); // a refusing element still gets its wait
	} catch { /* no play(): the waits below still watch for appends */ }
	let maxBuffered = 0;
	try {
		const deadline = Date.now() + WARMUP_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (isCanceled && isCanceled()) throw new Error(ERR_CANCELED);
			const r = mseStore.get(src);
			if (r && r.bytes > 0) {
				console.log(`[video-dl content] warm-up captured ${r.bytes} bytes — continuing with the normal capture save`);
				return { ok: true, bytes: r.bytes, maxBuffered };
			}
			const be = bufferedEnd(video);
			if (be != null && be > maxBuffered) maxBuffered = be;
			if (onTick) { try { onTick(); } catch { } /* progress must never kill the warm-up */ }
			await sleep(WARMUP_POLL_MS);
		}
		console.warn(`[video-dl content] warm-up timed out with 0 bytes appended (buffered end reached ${maxBuffered > 0 ? maxBuffered.toFixed(1) + 's' : 'nothing'})`);
	} catch (e) {
		if (isCanceledError(e)) throw e;
		console.warn('[video-dl content] warm-up failed:', (e && e.message) || e);
	} finally {
		try { video.muted = origMuted; if (wasPaused) video.pause(); } catch { }
	}
	const r = mseStore.get(src);
	return { ok: !!(r && r.bytes > 0), bytes: (r && r.bytes) || 0, maxBuffered };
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
	let credErr = null;
	try {
		res = await fetch(url, { credentials: 'include', cache: 'no-store' });
	} catch (e) {
		// Keep the credentialed attempt's error: when the fallback fetch
		// below also fails, the two reasons together tell CORS/cookie
		// problems apart from a plain server refusal.
		credErr = (e && e.message) || String(e);
		try {
			res = await fetch(url, { cache: 'no-store' });
		} catch (e2) {
			// DIAGNOSTIC: BOTH attempts threw — no HTTP response at all. For a
			// same-origin URL this is a CSP connect-src block (the <video>
			// element is governed by media-src, so the player still plays) or a
			// CORS block on a redirect target. Log both reasons so the field
			// report names the cause instead of a bare "Failed to fetch".
			console.warn(`[video-dl content] page fetch threw (no HTTP response): credentialed=[${credErr}] plain=[${(e2 && e2.message) || e2}] for ${url}`);
			// Ride the hint on the thrown message: this error IS the
			// popup's final aggregate (the content console is not part of
			// the user's copy). It keeps the "Failed to fetch" wording so
			// isTransientError still gives the one automatic retry.
			throw new Error('Failed to fetch (no HTTP response — the site\'s CSP connect-src or a redirect target may block fetch() while the < video> element still plays)');
		}
	}
	if (!res.ok) {
		// DIAGNOSTIC (the gated-CDN field case): a refusal here means the
		// server will not serve ANY fetch of this URL — log what it said
		// and whether it REDIRECTED (a 302 to a different URL/host is the
		// one case the worker's exact-URL DNR Referer rule cannot cover).
		console.warn(`[video-dl content] page fetch refused: HTTP ${res.status} ${res.statusText || ''} for ${url}${res.redirected ? ` (redirected to ${res.url})` : ''}${credErr ? ` — credentialed attempt failed: ${credErr}` : ''}`);
		throw new Error(`Fetch failed: HTTP ${res.status}`);
	}
	if (res.redirected) console.log(`[video-dl content] page fetch redirected: ${url} -> ${res.url}`);

	const canStream = !!(res.body && typeof res.body.getReader === 'function');
	if (!canStream) {
		const blob = await res.blob();
		if (!blob.size) throw new Error(L('errEmptyBody', 'The video returned an empty body.'));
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
	if (!blob.size) throw new Error(L('errEmptyBody', 'The video returned an empty body.'));
	return blob;
}

/* The base64 pair lives in shared/binary.js and the progress throttle gate in
   shared/progress.js (both loaded by the manifest's content_scripts js array):
   one implementation for every realm that moves bytes or pushes progress. */
const BINARY = globalThis.PageVideoDlBinary;
const PROGRESS = globalThis.PageVideoDlProgress;
const bytesToBase64 = BINARY.bytesToBase64;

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
					reject(new Error(L('errExtensionLost', 'Lost connection to the extension (did it reload?)')));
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
/** The page's own Referer (its origin + '/') — the identity a referer-
    gated CDN accepts where the extension's requests 403. The worker
    injects it into a refused background fetch via a temporary DNR rule
    (fetch itself cannot set the forbidden Referer header — Chromium
    strips it even in the extension context). An opaque origin ('null',
    e.g. a sandboxed iframe) yields ''. */
function pageReferer() {
	try {
		// The FULL page URL (not just the origin) — this is what the browser
		// actually sends as the Referer for same-origin requests. A CDN that
		// validates the Referer path (not just the origin) would refuse a
		// bare origin. (The erome case only checked the origin; cums.net and
		// other stricter CDNs check the full URL.)
		return /^https?:/i.test(location.href) ? location.href : '';
	} catch { return ''; }
}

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
	if (!res.ok) throw new Error(L('errFetchFailed', `Fetch failed: HTTP ${res.status}`, res.status));
	const text = await res.text();
	if (!String(text || '').trim()) throw new Error(L('errManifestEmpty', 'The stream manifest is empty.'));
	return text;
}

/* ---------- tokenized page-context stream accumulation ----------
   A short-lived admission token in the stream URL path (e.g.
   /v1/g/current.<jwt>/play/master.m3u8) expires after minutes; every
   derived segment fetch then 403s. The content script OWNS the
   accumulation for such a stream: segment bytes are appended to an OPFS
   file (the page's storage bucket) as they arrive, keyed by the URL's
   token family. A token expiry mid-transfer PAUSES the transfer here —
   the OPFS file keeps every byte — instead of sealing a truncated
   partial. A resume (the background telling us the page re-admitted
   with a fresh token) continues from the recorded segment count, so
   forward progress is made across token lifetimes and the finished
   download lands as ONE file.

   The fetch loop below is the single place that walks a segment plan.
   It appends to the family's OPFS record, tracks the fully-received
   segment count, and reports progress. On a refused segment it stops
   (the record stays, paused) unless nothing was received yet (then it
   throws so the fallback chain still gets a chance). */

/** Fetch one segment's bytes and append them to the family's OPFS
    record. Returns true when the segment's bytes were received, false
    when the fetch was REFUSED (HTTP error) — the caller decides whether
    that is a pause (bytes already accumulated) or a hard failure. */
async function fetchSegmentInto(rec, seg, rangeHeaders, totalSeconds, isInit) {
	let res;
	try {
		res = await fetch(seg.url, { credentials: 'include', cache: 'no-store', headers: rangeHeaders });
	} catch {
		res = await fetch(seg.url, { cache: 'no-store', headers: rangeHeaders });
	}
	if (!res.ok) return { ok: false, status: res.status };
	// The FIRST segment is the init (ftyp+moov): a live muxer writes the
	// moov's durations as zero, so the save would play but show "no
	// length". It is buffered whole (it is small) and the stream's real
	// duration is written into it before the bytes are appended — the same
	// rule the worker's path applies.
	if (isInit) {
		const buf = await res.arrayBuffer();
		const u8 = new Uint8Array(buf);
		if (totalSeconds > 0) {
			try {
				const fmp4 = (typeof globalThis !== 'undefined' ? globalThis : window).PageVideoDlFmp4;
				if (fmp4 && typeof fmp4.patchDuration === 'function') fmp4.patchDuration(u8, totalSeconds);
			} catch { /* best-effort: the save still ships, just without a length */ }
		}
		if (u8.byteLength) appendStreamBytes(rec, u8);
		return { ok: true, bytes: u8.byteLength };
	}
	if (res.body && typeof res.body.getReader === 'function') {
		// Buffer the WHOLE segment before appending it: a mid-body failure
		// (a dropped connection) must leave the record with that segment
		// ABSENT, not partial — a resume re-fetches the segment, and a
		// partial append would duplicate its bytes into the file. One
		// segment buffered at a time is small (manifest segments are
		// typically well under a few MB).
		const reader = res.body.getReader();
		const parts = [];
		let segBytes = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value && value.byteLength) { parts.push(value); segBytes += value.byteLength; }
		}
		if (segBytes) {
			const out = new Uint8Array(segBytes);
			let off = 0;
			for (const p of parts) { out.set(p, off); off += p.byteLength; }
			appendStreamBytes(rec, out);
		}
		return { ok: true, bytes: segBytes };
	}
	const buf = await res.arrayBuffer();
	if (buf.byteLength) appendStreamBytes(rec, new Uint8Array(buf));
	return { ok: true, bytes: buf.byteLength };
}

/** Walk a segment plan, appending each segment's bytes to the family's
    OPFS record. Resolves to { status, segmentsDone, bytes }:
      - 'complete'  — every segment received (the record is ready to seal);
      - 'paused'    — a segment was REFUSED after bytes were already
                      accumulated (a token expiry: the record keeps them,
                      the transfer stops, a resume continues from here);
      - 'failed'    — a segment was refused with NOTHING received yet
                      (the fallback chain still gets a chance).
    `startSegment` is the number of segments already in the record (a
    resume continues from there); `onProgress` reports (received, total). */
async function accumulateSegments(rec, segments, startSegment, totalBytes, onProgress) {
	const totalSeconds = (segments || []).reduce((n, s) => n + (Number(s && s.duration) || 0), 0);
	let receivedSegments = startSegment;
	let lastStatus = 0;
	for (let i = 0; i < segments.length; i++) {
		// A user cancel is FINAL: stop the walk at the next segment boundary
		// (the record is torn down by the caller). A deliberate stop is never
		// worked around — no resume follows a cancel.
		if (rec.cancelled) break;
		// A resume skips the segments already in the record.
		if (i < startSegment) continue;
		const seg = segments[i];
		if (!seg || typeof seg.url !== 'string') continue;
		const rangeHeaders = seg.initRange
			? { Range: `bytes=${seg.initRange.start}-${seg.initRange.end}` }
			: undefined;
		const isInit = (i === 0);
		const r = await fetchSegmentInto(rec, seg, rangeHeaders, totalSeconds, isInit);
		if (!r.ok) {
			lastStatus = r.status;
			// A refused segment (a short-lived-token site 403s once its
			// admission token expires mid-download). If we already have
			// bytes, PAUSE: the record keeps them and a resume continues
			// from here — forward progress across token lifetimes. Only a
			// refusal with NOTHING received throws (the fallback chain
			// still gets a chance).
			if (rec.bytes > 0) {
				console.warn(`[video-dl content] segment fetch refused (HTTP ${r.status}) after ${rec.bytes} byte(s) / ${receivedSegments} segment(s) — pausing the accumulation for a token refresh`);
				break;
			}
			throw new Error(L('errSegFetchFailed', `Segment fetch failed: HTTP ${r.status}`, r.status));
		}
		receivedSegments++;
		if (onProgress) onProgress(rec.bytes, totalBytes);
	}
	if (rec.cancelled) {
		// A user cancel stopped the walk: the record is torn down by the
		// caller. Report 'canceled' (NOT 'paused' — a cancel must never be
		// mistaken for a token expiry awaiting a resume).
		return { status: 'canceled', segmentsDone: receivedSegments, bytes: rec.bytes, lastStatus };
	}
	const complete = receivedSegments >= segments.length;
	return { status: complete ? 'complete' : 'paused', segmentsDone: receivedSegments, bytes: rec.bytes, lastStatus };
}

/** Tombstones for families whose accumulation ENDED (complete — the file is
    sealed and on its way to disk — or canceled — deliberately dropped). The
    OPFS record is deleted at both moments, and a resume arriving in that
    window would otherwise answer 'no-accumulation' — which the background
    reads as a hard failure and settles the held row as FAILED even though
    the save is succeeding. Bounded FIFO (a family key is short-lived). */
const streamAccumTombstones = new Map();
function tombstoneStreamAccum(familyKey, state) {
	streamAccumTombstones.set(String(familyKey || ''), state);
	while (streamAccumTombstones.size > 32) {
		streamAccumTombstones.delete(streamAccumTombstones.keys().next().value);
	}
}

/** Report how an accumulation walk ENDED to the background (fire-and-forget).
    The resumeStreamAccum reply already went out as 'walking' the moment the
    walk started (a production walk outlives any message-reply window), so the
    background learns the outcome here:
      - 'complete' — nothing to do: the walk's save (saveCapture / the
        re-ship fallback) settles the family through its own message;
      - 'paused'   — the token expired again: the background keeps the family
        armed and consumes any refresh parked mid-walk;
      - 'failed'   — settle the held downloadStream await (a genuine failure);
      - 'canceled' — settle the held await as the final stop. */
function notifyWalkSettled(familyKey, result) {
	try {
		chrome.runtime.sendMessage({
			type: 'accumWalkSettled',
			familyKey: String(familyKey || ''),
			ok: !!(result && result.ok),
			status: String((result && result.status) || 'failed'),
			error: (result && result.error) || null,
			segmentsDone: (result && typeof result.segmentsDone === 'number') ? result.segmentsDone : null,
		});
	} catch { /* a lost notice only delays the next refresh's resume */ }
}

/** Settle a token family after a save that did NOT ride the saveCapture
    message (the blob-URL-failed re-ship, the audio-only re-stream, the
    in-memory fallback): the background marks the family completed and
    resolves the held downloadStream await. Idempotent on the worker side —
    a family the saveCapture path already settled is untouched. */
function settleTokenFamily(familyKey) {
	if (!familyKey) return;
	try { chrome.runtime.sendMessage({ type: 'tokenFamilySettle', familyKey: String(familyKey) }); } catch { }
}

/** Drive a tokenized page-context stream download through the family's
    OPFS accumulation. The first call starts from segment 0; each resume
    continues from the recorded segment count with a fresh segment plan
    (the background rebuilt it with the fresh token). When the walk
    completes, the record is sealed and saved through the background's
    funnel; when it pauses (a token expiry), the record is kept and the
    caller is told 'paused' so the background can wait for a refresh.

    Returns { ok, status, segmentsDone, ... } — status is 'complete' when
    the file has been saved, 'paused' when a token expiry stopped the
    walk (the record keeps the bytes, awaiting a resume). */
async function accumulateStreamPlan(plan, entry, familyKey) {
	const segments = Array.isArray(plan && plan.segments) ? plan.segments : [];
	if (!segments.length) {
		return { ok: false, error: L('errNoSegments', 'The stream playlist has no segments.') };
	}
	const totalBytes = Number(plan.total) || 0;
	const rec = streamAccumFor(familyKey, {
		filename: String(plan.filename || 'video'),
		mime: String(plan.mime || 'application/octet-stream'),
		videoId: plan.videoId != null ? plan.videoId : null,
		audioOnly: !!plan.audioOnly,
		alsoAudio: !!plan.alsoAudio,
		totalBytes,
		entry,
	});
	rec.totalSegments = segments.length;
	// Claim the record SYNCHRONOUSLY (before the first await below): a
	// concurrent resumeStreamAccum that lands while this walk runs is answered
	// 'walking' instead of spawning a SECOND walk over the same OPFS file
	// (which would duplicate bytes). The finally below releases it on every
	// exit path — including a seal failure, which would otherwise wedge the
	// record 'walking' forever and deadlock later resumes.
	rec.walking = true;
	const report = entry ? makeProgressReporter(entry) : null;
	const onProgress = report ? (received, total) => report(received, total || totalBytes) : null;
	// A resume continues from the segments already in the record.
	const startSegment = rec.segmentsDone;
	console.log(`[video-dl content] stream accumulation [${familyKey}]: ${segments.length} segment(s), resuming from ${startSegment} -> "${plan.filename}"`);
	let walk;
	try {
		try {
			walk = await accumulateSegments(rec, segments, startSegment, totalBytes, onProgress);
		} catch (e) {
			// A hard failure with nothing received: the record is kept (so a
			// later resume can still finish it) but the caller falls through.
			console.warn(`[video-dl content] stream accumulation failed for [${familyKey}]: ${(e && e.message) || e}`);
			return { ok: false, error: (e && e.message) || String(e), status: 'failed', segmentsDone: rec.segmentsDone };
		}
		rec.segmentsDone = walk.segmentsDone;
		if (walk.status === 'canceled') {
			// A user cancel stopped the walk: tear the record down (the OPFS
			// file goes away — a deliberate stop keeps nothing) and report the
			// cancel so the caller settles the row as canceled (never a resume).
			console.log(`[video-dl content] stream accumulation [${familyKey}] canceled by the user at ${rec.segmentsDone} segment(s) — dropping the accumulation`);
			tombstoneStreamAccum(familyKey, 'canceled');
			await dropStreamAccum(familyKey);
			return { ok: false, status: 'canceled', error: ERR_CANCELED, segmentsDone: rec.segmentsDone };
		}
		if (walk.status === 'paused') {
			// A token expiry stopped the walk: the record keeps the bytes.
			// Tell the caller 'paused' (NOT a failure) so the background
			// waits for a token refresh instead of falling back / failing.
			rec.state = 'paused';
			return { ok: false, status: 'paused', segmentsDone: rec.segmentsDone, bytes: rec.bytes, error: L('errTokenPaused', 'The admission token expired mid-download — paused, awaiting a refresh.') };
		}
		// Complete: seal the record and save it through the background's funnel.
		// (The record is deleted BEFORE saveCaptured, so the walking flag —
		// released in the finally below — cannot let a resume start a second
		// walk over a record that is already on its way to disk.)
		rec.state = 'complete';
		const sealed = await sealCapture(rec);
		// The tombstone goes down BEFORE the record is deleted (the save can
		// still be in flight for seconds): a resume that lands in this window
		// must learn 'complete' — answering 'no-accumulation' would make the
		// background settle the held row as FAILED while the file is on its
		// way to disk (the observed error-after-success race).
		tombstoneStreamAccum(familyKey, 'complete');
		streamAccum.delete(familyKey);
		const result = await saveCaptured(rec, sealed, rec.meta.mime, rec.meta.filename, entry, rec.meta.audioOnly, rec.meta.alsoAudio);
		return { ok: true, status: 'complete', ...(result || {}) };
	} finally {
		// The walk (and, on the complete path, the seal/save) is over: a
		// concurrent resume may now start a fresh walk. On the complete path
		// the record is already deleted, so this only clears a kept record.
		rec.walking = false;
	}
}

/** Ship a worker-resolved segment plan: the segments are fetched in
    the page context (option A — the identity a hotlink-gated CDN
    accepts). A TOKENIZED plan (the background supplied a family key)
    goes through the OPFS accumulation (token expiry pauses, a resume
    continues — one final file); a plain plan streams straight to the
    background over the usual chunk job (the job's save funnel —
    folder, conflict, save-as, audio decode, history, sound — is the
    background's, unchanged). */
function shipSegments(plan, entry) {
	const segments = Array.isArray(plan && plan.segments) ? plan.segments : [];
	if (!segments.length) {
		return Promise.reject(new Error(L('errNoSegments', 'The stream playlist has no segments.')));
	}
	const familyKey = (typeof plan.familyKey === 'string' && plan.familyKey) ? plan.familyKey : '';
	if (familyKey) {
		// Tokenized: the content script owns the OPFS accumulation.
		console.log(`[video-dl content] page-context stream (tokenized): ${segments.length} segment(s) -> "${plan.filename}"`);
		return accumulateStreamPlan(plan, entry, familyKey);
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
    the worker's path applies.

    Used by the NON-tokenized page-context path (shipSegments above):
    the bytes stream straight to the background's chunk job. A refused
    segment after bytes were received stops the walk gracefully (the
    chunk job completes with the partial stream). */
async function* segmentSlices(segments) {
	const totalSeconds = (segments || []).reduce((n, s) => n + (Number(s && s.duration) || 0), 0);
	let didInit = false;
	let yieldedBytes = 0;
	let yieldedSegments = 0;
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
		if (!res.ok) {
			// A refused segment (a short-lived-token site 403s once its
			// admission token expires mid-download). If we already have
			// bytes, STOP GRACEFULLY: the chunk job completes with the
			// partial stream — a truncated-but-playable file beats a total
			// loss. Only a refusal with NOTHING received throws (the
			// fallback chain below still gets a chance).
			if (yieldedBytes > 0) {
				console.warn(`[video-dl content] segment fetch refused (HTTP ${res.status}) after ${yieldedBytes} byte(s) / ${yieldedSegments} segment(s) — saving the partial stream`);
				break;
			}
			throw new Error(L('errSegFetchFailed', `Segment fetch failed: HTTP ${res.status}`, res.status));
		}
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
			if (u8.byteLength) { yieldedBytes += u8.byteLength; yieldedSegments++; yield u8; }
			continue;
		}
		if (res.body && typeof res.body.getReader === 'function') {
			const reader = res.body.getReader();
			let segBytes = 0;
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (value && value.byteLength) { yieldedBytes += value.byteLength; segBytes += value.byteLength; yield value; }
			}
			if (segBytes) yieldedSegments++;
		} else {
			const buf = await res.arrayBuffer();
			if (buf.byteLength) { yieldedBytes += buf.byteLength; yieldedSegments++; yield new Uint8Array(buf); }
		}
	}
}

/** Progress callback for the in-page fetch path: the content script
    is the only one that sees those bytes, so it reports them to the
    background, which relays them to the open popup tagged with our
    frame id (the popup matches rows by frame id + video id, and a
    content script cannot address the popup directly). Throttled to
    ~10 ticks/s via the shared gate in shared/progress.js; the final
    tick always goes out. */
function makeProgressReporter(entry) {
	const push = PROGRESS.makeThrottledPush(
		PROGRESS.DEFAULT_INTERVAL_MS,
		(received, total) => {
			chrome.runtime.sendMessage({
				type: 'videoProgressReport',
				videoId: entry.id,
				received, total,
			}).catch(() => { }); // no popup open: progress is a UI concern only
		});
	return push;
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

/** Resolve when the track's cues have populated (the track has loaded) or
    the timeout elapses — whichever comes first. The observable "loaded"
    signal is the CUES themselves: TextTrack has NO readyState property in
    Chromium (and fires no 'load' event — its events are 'cuechange' and
    'change'), so a readyState check is dead code that would make every
    save pay the full timeout. A track that never populates falls through
    to the caller's src-fetch fallback. */
function waitTrackReady(track, timeoutMs) {
	return new Promise((resolve) => {
		const loaded = () => !!(track.cues && track.cues.length);
		if (loaded()) { resolve(true); return; }
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			try { clearTimeout(timer); } catch { }
			try { track.removeEventListener('cuechange', onReady); } catch { }
			try { track.removeEventListener('change', onReady); } catch { }
			resolve(ok);
		};
		const onReady = () => { if (loaded()) finish(true); };
		const timer = setTimeout(() => finish(false), timeoutMs);
		try { track.addEventListener('cuechange', onReady); } catch { }
		try { track.addEventListener('change', onReady); } catch { }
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

/** The number of distinct SourceBuffer tracks a capture recorded. 0 or 1 =
    a single (muxed) track — save raw, byte-exact, via the existing path;
    >= 2 = separate video/audio tracks that must be merged into one valid
    multi-track MP4 (the eporner "13-hour file" case). */
function distinctTrackCount(rec) {
	if (!rec || !rec.slices || !rec.slices.length) return 0;
	const seen = new Set();
	for (const s of rec.slices) seen.add(s.track);
	return seen.size;
}

/** Reconstruct the capture's clean per-track fMP4 blobs from the slice log
    (content-state.js `rec.slices`). Disk path: read each track's byte ranges
    out of the sealed file. In-memory fallback: the chunks are kept in
    arrival order, matched to their slice by index. Returns [] unless the
    capture has >= 2 tracks — a single-track capture saves raw, byte-exact,
    through the existing path (its slices are ignored). */
async function reconstructTracks(rec, sealed) {
	const slices = (rec && rec.slices) || [];
	if (!slices.length) return [];
	const byTrack = new Map(); // track -> slice indices (arrival order)
	for (let i = 0; i < slices.length; i++) {
		const t = slices[i].track;
		if (!byTrack.has(t)) byTrack.set(t, []);
		byTrack.get(t).push(i);
	}
	if (byTrack.size < 2) return [];
	const out = [];
	for (const [track, idxs] of byTrack) {
		const parts = [];
		let size = 0;
		if (sealed && sealed.onDisk && sealed.file) {
			for (const i of idxs) {
				const s = slices[i];
				const buf = await sealed.file.slice(s.offset, s.offset + s.length).arrayBuffer();
				parts.push(new Uint8Array(buf));
				size += s.length;
			}
		} else if (rec.chunks) {
			// In-memory fallback: slice i <-> chunk i (kept in parallel).
			for (const i of idxs) {
				const c = rec.chunks[i];
				if (c) { parts.push(c); size += c.byteLength; }
			}
		}
		if (size > 0) out.push({ track, blob: new Blob(parts), size });
	}
	out.sort((a, b) => a.track - b.track);
	return out;
}

/** Save a MULTI-track capture: reconstruct the clean per-track fMP4s, ship
    their bytes to the background, which merges them in the offscreen
    (Mediabunny — an encoded-packet copy, lossless) into ONE valid
    multi-track MP4 and saves it through the normal funnel. Returns the save
    result, or null when the merge is unavailable/fails — the caller then
    falls through to the EXISTING raw path (the interleaved capture, today's
    behavior: the download is never lost). A cancel is never worked around:
    it propagates. */
async function mergeCaptureTracks(rec, sealed, mime, filename, entry, audioOnly, alsoAudio) {
	const tracks = await reconstructTracks(rec, sealed);
	if (!tracks || tracks.length < 2) return null;
	const mergeId = newJobId();
	const total = tracks.reduce((a, t) => a + t.size, 0);
	console.log(`[video-dl content] multi-track capture merge ${mergeId}: ${tracks.length} track(s), ${total} byte(s), videoId=${entry.id}, audioOnly=${!!audioOnly}, alsoAudio=${!!alsoAudio}`);
	try {
		const start = await chrome.runtime.sendMessage({
			type: 'mergeStart', mergeId, total,
			tracks: tracks.map(t => ({ track: t.track, size: t.size })),
			mime, filename, videoId: entry.id,
			audioOnly: !!audioOnly, alsoAudio: !!alsoAudio,
			title: entry ? entry.title : null, host: pageHost,
		});
		if (!start || !start.ok) throw new Error((start && start.error) || 'The merge could not be started.');
		for (const t of tracks) {
			for await (const chunk of fileSlices(t.blob, t.size)) {
				if (entry.cancelRequested) {
					try { await chrome.runtime.sendMessage({ type: 'mergeCancel', mergeId }); } catch { }
					throw new Error(ERR_CANCELED);
				}
				await chrome.runtime.sendMessage({ type: 'mergeChunk', mergeId, track: t.track, dataB64: bytesToBase64(chunk) });
			}
			await chrome.runtime.sendMessage({ type: 'mergeTrackDone', mergeId, track: t.track });
		}
		const res = await chrome.runtime.sendMessage({ type: 'mergeDone', mergeId });
		if (res && res.ok) {
			settleTokenFamily(rec && rec.familyKey);
			return withAudioError({ ok: true, source: 'media-source-merge' }, res);
		}
		console.warn('[video-dl content] the multi-track merge did not succeed — falling back to the raw capture:', (res && res.error) || 'no result');
		return null;
	} catch (e) {
		if (isCanceledError(e)) throw e; // a deliberate stop is never worked around
		console.warn('[video-dl content] the multi-track merge threw — falling back to the raw capture:', (e && e.message) || e);
		try { await chrome.runtime.sendMessage({ type: 'mergeCancel', mergeId }); } catch { }
		return null;
	}
}

/** Save a SEALED capture (see sealCapture). Disk path: the video goes
    through the background's chrome.downloads funnel via the file's
    object URL — a page-origin blob: URL that the downloads API
    resolves in the browser process — and an audio-only / also-audio
    save streams the file's bytes back through the chunk port for the
    background's own decodeAudioData. In-memory fallback path (no
    storage bucket in this environment): the old chunk stream, with the
    audio flags riding downloadStart as before.

    The page-origin blob: URL is the efficient save (the bytes never
    cross the messaging boundary), but it is ONE mechanism: a browser
    that refuses to resolve a page-origin blob: URL in the downloads
    API (or a capture registry that dies mid-save) would lose the
    capture entirely. So if that save fails, the bytes are still on
    disk — they are re-shipped through the chunk port and saved under
    the background's OWN object URL (an extension-origin blob:, a
    different registry). The download is never lost to a single save
    path. A cancel is never worked around: it propagates. */
/** Repair a SINGLE-track capture's fragment order before saving. A
    seek-driven capture appends fragments out of order and re-appends
    windows — harmless for the MULTI-track path (the offscreen merge runs
    repairFragmentOrder per track), but the single-track save writes the
    RAW arrival order: tfdt regressions that no player tolerates (the
    field round-3 "does not play correctly" file). repairFragmentOrder is
    a no-op on a clean capture (stable sort, first-arrival dedupe), so the
    byte-exact saves stay byte-exact. Returns a replacement sealed record
    or null (save as appended). */
async function repairSingleTrackCapture(sealed) {
	try {
		const fmp4 = (typeof globalThis !== 'undefined' ? globalThis : window).PageVideoDlFmp4;
		if (!fmp4 || typeof fmp4.repairFragmentOrder !== 'function' || !sealed.size) return null;
		const src = sealed.onDisk ? sealed.file : sealed.blob;
		if (!src) return null;
		const buf = await src.slice(0, sealed.size).arrayBuffer();
		const rep = fmp4.repairFragmentOrder(new Uint8Array(buf));
		if (!rep || !rep.stats) return null; // clean capture — byte-exact save
		const s = rep.stats;
		console.log(`[video-dl content] single-track capture: ${s.keptFrags} fragments kept, ${s.dupes} duplicate re-append(s), ${s.tail} tfdt-unparseable, ${s.droppedGroups} other rendition group(s) dropped (${s.heads} init head(s)) — saving the repaired fragment order`);
		const file = new File([rep.bytes], 'capture.mp4', { type: (sealed.onDisk && sealed.file.type) || 'video/mp4' });
		return { file, size: rep.bytes.byteLength, onDisk: true };
	} catch (e) {
		console.warn('[video-dl content] single-track capture repair failed — saving the capture as appended:', (e && e.message) || e);
		return null;
	}
}

async function saveCaptured(rec, sealed, mime, filename, entry, audioOnly, alsoAudio) {
	// A MULTI-SourceBuffer capture (separate video + audio tracks) is merged
	// into one valid multi-track MP4 before saving — the raw interleaved
	// bytes would be malformed (the "13-hour file" report). On any merge
	// failure this returns null and the existing raw path below saves the
	// interleaved capture (today's behavior — the download is never lost).
	if (distinctTrackCount(rec) > 1) {
		const merged = await mergeCaptureTracks(rec, sealed, mime, filename, entry, audioOnly, alsoAudio);
		if (merged) return merged;
	}
	// SINGLE-track captures save their RAW arrival order — repair the
	// fragment order first when a seek scrambled it (see below; a clean
	// capture is untouched).
	else {
		const repaired = await repairSingleTrackCapture(sealed);
		if (repaired) sealed = repaired;
	}
	if (sealed.onDisk) {
		if (audioOnly) {
			// Audio-only: the background decodes the track — it
			// needs the bytes, so they are streamed back. (No saveCapture
			// message rides this path, so the family settle is sent
			// explicitly — otherwise a later token refresh would dispatch
			// a phantom resume for a family that already saved.)
			const r = await streamFileDownload(sealed.file, sealed.size, mime, filename, entry.id, true, entry, false);
			if (r && r.ok) settleTokenFamily(rec && rec.familyKey);
			return withAudioError({ ok: true, source: 'media-source' }, r);
		}
		// The video save: hand the capture file's object URL to the
		// background's chrome.downloads funnel.
		const url = URL.createObjectURL(sealed.file.slice(0, sealed.size));
		let blobUrlSaveFailed = false;
		try {
			const vres = await chrome.runtime.sendMessage({
				type: 'saveCapture',
				url,
				size: sealed.size,
				mime,
				filename,
				videoId: entry.id,
				title: entry.title,
				host: pageHost,
				// The token family this accumulation belongs to (stream
				// accumulations only — an MSE capture record has none):
				// the background marks the family completed and settles
				// the held downloadStream await when this save succeeds,
				// so a walk that outlived the worker's resume wait still
				// settles its row instead of hanging it forever.
				familyKey: (rec && rec.familyKey) || null,
			});
			if (!vres || !vres.ok) {
				throw new Error((vres && vres.error) || 'The capture save failed.');
			}
		} catch (e) {
			if (isCanceledError(e)) throw e; // a deliberate stop is never worked around
			blobUrlSaveFailed = true;
			console.warn('[video-dl content] the capture save via the page blob URL failed — shipping the bytes through the chunk port instead:', (e && e.message) || e);
		} finally {
			try { URL.revokeObjectURL(url); } catch { }
		}
		if (blobUrlSaveFailed) {
			// The blob-URL save failed but the capture is intact on disk:
			// re-ship its bytes through the chunk port. The background
			// saves them under its OWN object URL (the offscreen
			// document's), a different registry than the page's. This
			// carries the audio flags too, so an also-audio save is not
			// lost — the separate audio file is produced from the same
			// shipped bytes. The saveCapture message never settled the
			// family (its save failed), so the settle is sent here once
			// the re-shipped save lands — otherwise the family looks
			// unfinished and a later token refresh resumes a phantom.
			const r = await streamFileDownload(sealed.file, sealed.size, mime, filename, entry.id, false, entry, alsoAudio);
			if (r && r.ok) settleTokenFamily(rec && rec.familyKey);
			return withAudioError({ ok: true, source: 'media-source' }, r);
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
	}
	// In-memory fallback (no storage bucket in this environment):
	// the previous chunk-stream behavior, unchanged.
	const buffer = await sealed.blob.arrayBuffer();
	const chunks = [];
	for (let i = 0; i < buffer.byteLength; i += CHUNK_SIZE) {
		chunks.push(new Uint8Array(buffer, i, Math.min(CHUNK_SIZE, buffer.byteLength - i)));
	}
	const result = await streamDownload(chunks, buffer.byteLength, mime, filename, entry.id, audioOnly, entry, alsoAudio);
	if (result && result.ok) settleTokenFamily(rec && rec.familyKey);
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
	if (!entry) throw new Error(L('errVideoGone', 'That video element is no longer on the page.'));
	if (entry.status.state === 'downloading') {
		if (!entry.cancelRequested) {
			throw new Error(L('errAlreadyRunning', 'A download for this video is already running.'));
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
			throw new Error(L('errAlreadyRunning', 'A download for this video is already running.'));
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
	if (!src) throw new Error(L('errNoSourceYet', 'This video has no source yet. If it is streaming, play it briefly and try again.'));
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
	let rec = src.startsWith('blob:') ? mseStore.get(src) : undefined;
	// The hook has seen this MediaSource (a SourceBuffer type arrived) but
	// NOTHING has been appended yet — the player has not started buffering.
	// A MediaSource blob: URL is not a fetchable resource: any fetch of it
	// dies with a bare "Failed to fetch", so falling through to the rest of
	// the strategy chain is pointless. But FAILING here asks the user to do
	// what the extension can do itself: warm the capture up (muted play +
	// wait for appends) FIRST, and only fail — with the actionable message —
	// when even a driven player produced nothing. The thotsauce retry logs
	// showed every attempt dying right here, before any merge/remux ran.
	if (rec && rec.bytes === 0) {
		const w = await warmupCapture(entry, src, () => entry.cancelRequested, report);
		if (w.ok) {
			rec = mseStore.get(src) || rec; // the warm-up filled it — normal path below
		} else {
			// errCaptureEmpty SITE 1 of 2: types were seen but NO append was ever
			// captured, even after a muted play() drive. Distinguish the field
			// causes in the log: a player that produced no stream data at all vs
			// a BLIND capture (the element BUFFERED — maxBuffered advanced — while
			// rec.bytes stayed 0: the addSourceBuffer hook fired, mimeTypes are
			// here, but appendBuffer capture went dark). `diag` rides the popup's
			// failure response so the popup console alone can tell them apart.
			const blind = w.maxBuffered > 0;
			console.warn(`[video-dl content] errCaptureEmpty site 1 (no append captured after warm-up): type "${rec.mimeType}" seen, mimeTypes=[${(rec.mimeTypes || []).join(', ')}], slices=${(rec.slices || []).length}, bytes=0, bufferedReached=${w.maxBuffered.toFixed ? w.maxBuffered.toFixed(1) : w.maxBuffered}s — ${blind ? 'the element BUFFERED but nothing was captured: the appendBuffer capture is BLIND (check the page console for [video-dl hook] warnings)' : 'the driven player produced no stream data at all'}`);
			const e = new Error(L('errCaptureEmpty', 'The capture is empty — play the video briefly so the stream has data, then try again.'));
			e.diag = `site1 appended=0 bufferedReached=${w.maxBuffered.toFixed ? w.maxBuffered.toFixed(1) : w.maxBuffered}s mimeTypes=[${(rec.mimeTypes || []).join(', ')}] ${blind ? 'BLIND-CAPTURE' : 'NO-STREAM-DATA'}`;
			throw e;
		}
	}
	if (rec && rec.bytes > 0) {
		console.log(`[video-dl content] strategy 1 (MediaSource capture, ${rec.bytes} bytes) for "${filename}"`);
		// Full capture: drive the player through the remaining timeline
		// first, so the MediaSource ends up with the whole stream, not just
		// what was buffered. A cancel during the drive aborts the download;
		// a player that resists just means we ship what we already have.
		// Each pass reports the growing capture (the bar runs
		// indeterminate — the total is unknown until the save starts).
		//
		// AUTO: a capture only holds what the player has APPENDED — usually
		// the buffered prefix (the field report: 44 s saved of a 74-minute
		// video, correctly merged but partial). When the element's timeline
		// extends past the buffer the save would be silently partial, so
		// drive anyway; the per-row toggle / the setting FORCE the drive
		// even when the buffer already covers. Live streams (no finite
		// duration) are skipped — there is no "whole" to capture.
		const dur = Number.isFinite(video.duration) ? video.duration : 0;
		const forced = !!(opts && opts.fullCapture);
		// driveInfo rides the success response's `diag` (below) — the field
		// logs are POPUP-console only, so the drive's verdict must be
		// visible there: whether it ran, why it was skipped, and what it
		// achieved. The round-3 "does not play correctly" report could not
		// answer these questions from its log at all.
		let driveInfo = 'skipped(buffer-covers)';
		if (forced || (dur > 0 && !bufferedCovers(video, dur))) {
			console.log(`[video-dl content] full-capture drive starting${forced ? ' (requested)' : ` (the capture would be partial: buffered ~${bufferedEnd(video)}s of ${Math.round(dur)}s)`}`);
			const tick = () => {
				const r = mseStore.get(src) || rec;
				report(r.bytes, 0);
			};
			driveInfo = forced ? 'forced' : (dur > 0 ? 'auto' : 'skipped(no-timeline)');
			try {
				const covered = await driveFullCapture(entry, () => entry.cancelRequested, tick);
				driveInfo += covered ? '+covered' : '+NOT-covered';
				console.log(`[video-dl content] full-capture drive ${covered ? 'covered' : 'did NOT cover'} the timeline — buffered ${bufferedEnd(video)}s of ${dur}s`);
			} catch (e) {
				if (isCanceledError(e)) throw e;
				driveInfo += '+failed';
				console.warn('[video-dl content] full capture drive failed, using what was captured:', (e && e.message) || e);
			}
		} else if (!(Number.isFinite(video.duration) && video.duration > 0)) {
			driveInfo = 'skipped(no-timeline)';
		}
		const fresh = mseStore.get(src) || rec; // the drive may have appended more
		const mime = (fresh.mimeType || 'video/mp4').split(';')[0].trim();
		const sealed = await sealCapture(fresh);
		if (!sealed.size) {
			// errCaptureEmpty SITE 2 of 2: bytes were captured (rec.bytes > 0)
			// but the sealed capture came up EMPTY. The usual cause is a failed
			// disk write (content-state.js noteWriteError logs it in the content
			// console) — log the accounting here so the two sites can never be
			// confused again in a field report.
			console.warn(`[video-dl content] errCaptureEmpty site 2 (sealed capture is empty): rec.bytes=${fresh.bytes}, fileBytes=${fresh.fileBytes || 0}, slices=${(fresh.slices || []).length}, onDisk=${!!sealed.onDisk}, writeErrored=${!!fresh.writeErrored} — captured bytes never reached the ${sealed.onDisk ? 'capture FILE' : 'in-memory chunks'}`);
			const e = new Error(L('errCaptureEmpty', 'The capture is empty — play the video briefly so the stream has data, then try again.'));
			e.diag = `site2 recBytes=${fresh.bytes} fileBytes=${fresh.fileBytes || 0} slices=${(fresh.slices || []).length} onDisk=${!!sealed.onDisk} writeErrored=${!!fresh.writeErrored}`;
			throw e;
		}
		// The capture file is KEPT no matter what: a "download again"
		// re-saves it without re-driving the player (a cancel or a
		// failed save must not throw the captured bytes away). The
		// file is freed when the player is removed, the site is
		// blocked, or the next page load cleans the stale bucket.
		const saved = await saveCaptured(fresh, sealed, mime, filename, entry, audioOnly, alsoAudio);
		if (saved && typeof saved === 'object') {
			const be = bufferedEnd(video);
			// The merged buffer RANGES ride along too: "NOT-covered" alone cannot
			// tell a start hole from a middle one (the round-4 log could not —
			// bufferedEnd==durKnown only became diagnosable with this analysis).
			const rs = mergedBufferRanges(video);
			const rsStr = rs.slice(0, 6).map((r) => r.start.toFixed(0) + '-' + r.end.toFixed(0)).join(',');
			saved.diag = `capture bytes=${fresh.bytes} slices=${(fresh.slices || []).length}`
				+ ` durKnown=${Number.isFinite(video.duration) ? video.duration.toFixed(1) : 'no'}`
				+ ` bufferedEnd=${be == null ? '?' : be.toFixed(1)}s ranges=[${rsStr}${rs.length > 6 ? ',+' + (rs.length - 6) : ''}]`
				+ ` covered=${coveredArea(video, Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0).toFixed(1)}s drive=${driveInfo}`;
		}
		return saved;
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
				const pageErr = (e && e.message) || String(e);
				console.warn(`[video-dl content] page fetch for audio save failed (${pageErr}) — falling back to background fetch`);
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
						pageRef: pageReferer(),
					});
					if (resp && resp.ok) return withAudioError({ ok: true, source: 'background' }, resp);
					throw new Error((resp && resp.error) || 'Background download failed');
				} catch (bgErr) {
					// An interactive browser check (Cloudflare or Bunny Shield)
					// is final: the player's own requests may pass, but a fetch()
					// cannot execute the challenge, so NO strategy here can
					// succeed. Surface the plain-language code instead of the
					// cryptic aggregate.
					if (isCloudflareChallengeError(bgErr) || isShieldChallengeError(bgErr)) throw bgErr;
					// The page-fetch reason rides in the final message (same
					// blind-spot fix as the video path): the popup log is
					// what the user copies, and it never sees the content
					// script's console.
					throw new Error(`Could not save the video + audio: page fetch failed (${pageErr}); background fetch failed too: ${bgErr.message || bgErr}`);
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
		let pageErr = null;
		try {
			await withTransientRetry(() => fetchAndShip(src, filename, entry.id, report, null, entry));
			return { ok: true, source: 'fetch' };
		} catch (e) {
			if (isCanceledError(e)) throw e; // canceled: no fallbacks
			pageErr = (e && e.message) || String(e);
			console.warn(`[video-dl content] page fetch failed (${pageErr}) — falling back to background fetch`);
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
					pageRef: pageReferer(),
				});
				if (resp && resp.ok) return { ok: true, source: 'background' };
				throw new Error((resp && resp.error) || 'Background download failed');
			} catch (bgErr) {
				// An interactive browser check (Cloudflare or Bunny Shield) is
				// final: no strategy here can pass it (a fetch() cannot execute
				// the challenge), so surface the plain-language code instead of
				// the aggregate.
				if (isCloudflareChallengeError(bgErr) || isShieldChallengeError(bgErr)) throw bgErr;
				// The page-fetch reason RIDES in the final message: this
				// error is what the popup logs and what the user copies —
				// the content-script console (where the page-fetch detail
				// is logged) is not part of that copy, so dropping the
				// reason here left the field reports blind on the single
				// most informative failure (the same-origin fetch).
				throw new Error(`Direct download failed (${directErr}); the page fetch failed too (${pageErr}); the background fetch failed too: ${bgErr.message || bgErr}`);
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

	throw new Error(L('errNoFetchableSource', 'This video has no source the extension can fetch.'));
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
	if (audioOnly) name = NAMING.swapExtension(name, NAMING.audioExtensionFor(pageSettings.audioFormat));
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
		// A tokenized page-context stream accumulates in the content script's
		// OPFS store (not a chunk job the background can hold): flag its
		// accumulation record so the in-flight fetch walk stops at the next
		// segment boundary. A deliberate stop is final — no resume follows.
		try { cancelStreamAccumForVideo(msg.videoId); } catch { }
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
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
			return;
		}
		downloadVideo(msg.id, msg)
			.then((extra) => sendResponse({ ok: true, ...(extra || {}) }))
			// `diag` carries the English diagnostics of a failed capture
			// (errCaptureEmpty site + counts) so the POPUP console alone —
			// what field reports actually contain — can tell the failure
			// modes apart without content-console access.
			.catch((e) => sendResponse({ ok: false, error: e.message || String(e), diag: (e && e.diag) || undefined }));
		return true; // async response
	}

	if (msg.type === 'streamFetchText') {
		// The worker's manifest path, run in THIS page's context: the
		// request carries the page's Referer / cookies / session, so
		// a server that hotlink-checks them (HTTP 403 to the worker's
		// extension-context fetch) still serves the manifest text.
		if (siteBlocked) {
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
			return;
		}
		// The reply ALSO carries this frame's origin (pageRef): when the
		// page-context read is CORS-blocked (a referer-gated CDN with no
		// Access-Control-Allow-Origin), the worker's fallback fetch needs
		// it to inject the page's Referer via a temporary DNR rule (the
		// downloadStream handler captures it even on the failure reply).
		fetchManifestText(String(msg.url || ''))
			.then((text) => sendResponse({ ok: true, text, pageRef: pageReferer() }))
			.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e), pageRef: pageReferer() }));
		return true; // async response
	}

	if (msg.type === 'streamSegments') {
		// The worker resolved the manifest to a segment plan; the
		// bytes are fetched HERE (the page's identity — a hotlink
		// gate the worker's fetch fails passes). A TOKENIZED plan
		// (msg.familyKey) goes through the OPFS accumulation (a token
		// expiry pauses, a resume continues — one final file); a plain
		// plan streams over the usual chunk job (the worker's save
		// funnel is unchanged).
		if (siteBlocked) {
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
			return;
		}
		const entry = (msg.videoId != null) ? videoState.get(msg.videoId) : undefined;
		shipSegments(msg, entry)
			.then((result) => sendResponse({ ok: true, ...(result || {}) }))
			.catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
		return true; // async response
	}

	if (msg.type === 'resumeStreamAccum') {
		// The background observed the page re-admit with a FRESH admission
		// token and rebuilt the segment plan (msg.segments — fresh URLs).
		// Continue the family's OPFS accumulation from the segment count
		// already recorded: forward progress across token lifetimes. When
		// the walk completes the file is sealed and saved (one file); when
		// it pauses again (the fresh token expired) the record is kept and
		// 'paused' is reported so the background can wait for the next
		// refresh.
		if (siteBlocked) {
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
			return;
		}
		const familyKey = (typeof msg.familyKey === 'string') ? msg.familyKey : '';
		const rec = familyKey ? streamAccum.get(familyKey) : null;
		if (!rec) {
			// A TOMBSTOMED family ended while this resume was in flight:
			// answer its true end state (NOT 'no-accumulation', which the
			// background reads as a hard failure) — the background settles
			// the held row from the completion/cancel, and the save path's
			// own settle (saveCapture / tokenFamilySettle) is the authority.
			const tomb = familyKey ? streamAccumTombstones.get(familyKey) : null;
			if (tomb === 'complete') {
				sendResponse({ ok: true, status: 'complete', alreadySaved: true });
				return;
			}
			if (tomb === 'canceled') {
				sendResponse({ ok: false, status: 'canceled', error: ERR_CANCELED });
				return;
			}
			// No accumulation for this family (it was dropped, cleaned at
			// page load, or never started here): nothing to resume.
			sendResponse({ ok: false, error: 'no-accumulation', status: 'none' });
			return;
		}
		if (rec.walking) {
			// A walk is ALREADY in progress on this record: an earlier
			// resume's walk outlived the background's wait (a production
			// walk can run longer than the 60 s message window, so a later
			// token refresh can arrive mid-walk). Answering 'walking' tells
			// the background to keep the family armed and wait — starting a
			// second walk here would duplicate bytes into the same file.
			sendResponse({ ok: false, status: 'walking', segmentsDone: rec.segmentsDone });
			return;
		}
		const entry = (msg.videoId != null) ? videoState.get(msg.videoId) : (rec.meta && rec.meta.entry);
		// Merge the fresh plan into the record and continue the walk.
		const plan = { segments: msg.segments, total: msg.total, mime: msg.mime, filename: msg.filename, videoId: msg.videoId, audioOnly: msg.audioOnly, alsoAudio: msg.alsoAudio };
		// ANSWER IMMEDIATELY with 'walking' — a production walk runs for
		// MINUTES (a 1008-segment stream), far beyond any message-reply
		// window: waiting for the walk's end here made the background time
		// out on a HEALTHY walk and collapse the download into its fallback
		// chain (the field's scrub-and-double-save cascade). The walk's
		// eventual end is reported through the accumWalkSettled message
		// below instead: 'complete' rides the accumulation's own save
		// (saveCapture carries the familyKey), 'paused'/'failed'/'canceled'
		// tell the background what to arm or settle.
		accumulateStreamPlan(plan, entry, familyKey)
			.then((result) => { notifyWalkSettled(familyKey, result); })
			.catch((e) => { notifyWalkSettled(familyKey, { ok: false, status: 'failed', error: (e && e.message) || String(e) }); });
		sendResponse({ ok: true, status: 'walking', started: true, segmentsDone: rec.segmentsDone });
		return true; // async response
	}

	if (msg.type === 'contextMenuDownload') {
		// Right-click > Download video / Save as audio only. The
		// background broadcasts to every frame of the tab — only this
		// frame, the one the user right-clicked in, carries a fresh
		// context menu mark; the others answer "no-mark" and the
		// background reports the first success.
		if (siteBlocked) {
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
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
			sendResponse({ ok: false, error: L('errBlockedSite', 'The extension is disabled on this site.') });
			return;
		}
		const entry = videoState.get(msg.id);
		if (!entry) {
			sendResponse({ ok: false, error: L('errVideoGone', 'That video element is no longer on the page.') });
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

// DIAGNOSTIC (the gated-CDN field case): a fetch() the page's CSP refuses
// fires a securitypolicyviolation event — "connect-src" is the directive
// that governs fetch()/XHR, so the page-context video fetch then throws a
// bare "Failed to fetch" (the <video> element still plays: it is governed
// by media-src, not connect-src). Logging the violation here names the real
// cause in the field report instead of a mystery TypeError. Installed once
// per frame; a silent no-op where the event is unsupported.
let cspWatchInstalled = false;
function watchCspViolations() {
	if (cspWatchInstalled) return;
	cspWatchInstalled = true;
	try {
		document.addEventListener('securitypolicyviolation', (ev) => {
			try {
				console.warn(`[video-dl content] CSP violation: directive=${ev.effectiveDirective} blockedURI=${ev.blockedURI}`);
			} catch { /* ignore */ }
		});
	} catch { /* ignore */ }
}
watchCspViolations();
