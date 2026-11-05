/* Content script (isolated world) — runs in every frame of http(s) pages. */
(() => {
	'use strict';

	const HOOK_TAG = '__pageVideoGrabber';
	const CHUNK_SIZE = 1024 * 1024;              // 1 MiB per posted chunk
	const MAX_CAPTURED_BYTES = 1536 * 1024 ** 2; // 1.5 GiB soft cap per MSE video

	/* ---------- MediaSource capture (filled by the MAIN-world hook) ---------- */
	const mseStore = new Map(); // blobUrl -> { mimeType, chunks, bytes, truncated }

	window.addEventListener('message', (event) => {
		if (event.source !== window) return;
		const d = event.data;
		if (!d || typeof d !== 'object' || d.__pv !== HOOK_TAG || !d.blobUrl) return;

		let rec = mseStore.get(d.blobUrl);
		if (!rec) {
			rec = { mimeType: null, chunks: [], bytes: 0, truncated: false };
			mseStore.set(d.blobUrl, rec);
		}
		if (d.type === 'mse-type') {
			if (d.mimeType) rec.mimeType = d.mimeType;
			return;
		}
		if (d.type !== 'mse-chunk') return;
		if (rec.bytes + d.data.byteLength > MAX_CAPTURED_BYTES) { rec.truncated = true; return; }
		rec.chunks.push(d.data);
		rec.bytes += d.data.byteLength;
	});

	/* ---------- stable video identity ----------
	   The popup lists videos and downloads them later; the DOM may change in
	   between, so videos must not be addressed by DOM index. Each <video>
	   gets an ID on first sighting (WeakMap: element -> id) plus an index
	   for lookups (id -> element); entries for removed elements are dropped
	   on the next listing. */
	let vidSeq = 0;
	const idByVideo = new WeakMap();
	const videoById = new Map();

	function stableVideoId(video) {
		let id = idByVideo.get(video);
		if (!id) {
			id = `v${++vidSeq}`;
			idByVideo.set(video, id);
			videoById.set(id, video);
		}
		return id;
	}

	function pruneVideoRegistry() {
		for (const [id, el] of videoById) {
			if (!document.contains(el)) videoById.delete(id);
		}
	}

	/* ---------- video enumeration ---------- */

	function resolveSrc(video) {
		if (video.currentSrc) return video.currentSrc;
		if (video.src) return video.src;
		const s = video.querySelector('source[src]');
		return s ? s.src : '';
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
		treeCloseness: (dist) => Math.max(0, 15 - 2 * dist),
		rectCloseness: (gap) => Math.max(0, 10 - gap / 100),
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

	/** Heading inside the video's own container — a candidate label for it
	    (the caller only awards the bonus when it sits above the video). */
	function headingRelated(video, h) {
		const vp = video.parentElement;
		return !!vp && vp.contains(h);
	}

	const MEDIA_EXT = /\.(mp4|webm|ogv|mov|mkv|avi|m4v|flv|wmv|3gp|ts|mts)$/i;

	function cleanTitle(text) {
		let t = String(text || '').replace(/\s+/g, ' ').trim();
		t = t.replace(MEDIA_EXT, ''); // drop a trailing file extension ("name.mp4" -> "name")
		return t.length >= 2 ? t.slice(0, 200) : null;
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
			try { label = document.querySelector(`label[for="${CSS.escape(video.id)}"]`); } catch { }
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

		// 2. Nearby links. A link pointing at the video's own file is the
		//    name the page gives the file -> extra high; other link texts
		//    are weak candidates the popup's similarity bonuses can promote.
		const src = resolveSrc(video);
		for (const a of document.querySelectorAll('a[href]')) {
			const dist = treeDistance(video, a);
			if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;
			const w = (linkTargetsSameFile(a.href, src) ? W.related : W.link)
				+ (sideOf(video, a) === 'above' ? W.above : W.below)
				+ W.treeCloseness(dist)
				+ rectBonus(a);
			push(a.textContent, w);
		}

		// 3. Nearby headings, wherever they sit relative to the player.
		for (const h of document.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
			const level = Number(h.tagName[1]);
			const dist = treeDistance(video, h);
			if (!Number.isFinite(dist) || dist > MAX_HEADING_DIST) continue;

			const above = sideOf(video, h) === 'above';
			let w = (W.level[level] || 40)
				+ (above ? W.above : W.below)
				+ W.treeCloseness(dist)
				+ rectBonus(h);

			// A heading in the video's own container labels the video only
			// when it sits ABOVE it (a "Now playing" caption). A heading
			// below the video is content that follows the player (a "More
			// files in this album" section heading), not a name for the
			// video — so no association bonus. Level + position therefore
			// stay the hard ordering: an above h1 always beats a below h2.
			if (headingRelated(video, h) && above) w += W.related;
			push(h.textContent, w);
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


	/* ---------- thumbnail ----------
	   1. Use the video's data-poster attribute if present (page-provided
		  thumbnail — no need to generate one from the video itself).
	   2. Wait briefly for a drawable frame (never force-load MSE blobs).
	   3. Draw the frame to a canvas -> data URL.
		  (Throws for cross-origin media served without CORS: "tainted canvas")
	   4. Fall back to the <video poster> URL (the popup renders it as a plain <img>).
	   5. Otherwise null -> popup shows the placeholder. */

	const THUMB_TIMEOUT_MS = 2000;

	function waitForFrame(video, timeoutMs) {
		if (video.readyState >= 2) return Promise.resolve(); // HAVE_CURRENT_DATA
		return new Promise((resolve) => {
			let settled = false;
			const events = ['loadeddata', 'canplay', 'error', 'abort'];
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				events.forEach((ev) => video.removeEventListener(ev, done));
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			events.forEach((ev) => video.addEventListener(ev, done));
		});
	}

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

	async function captureThumbnail(video) {
		// Page-provided thumbnail (e.g. <video data-poster="...">): use it as-is,
		// without generating one from the video itself.
		const dataPoster = (video.getAttribute('data-poster') || '').trim();
		if (dataPoster) return dataPoster;

		const src = resolveSrc(video);
		// Nudge a not-yet-loading plain http(s) video to fetch its first frame.
		// Never call load() on blob:/MSE videos — it resets the page's player.
		if (
			video.readyState === 0 &&
			video.networkState === HTMLMediaElement.NETWORK_EMPTY &&
			/^https?:/i.test(src)
		) {
			try { video.load(); } catch { }
		}
		await waitForFrame(video, THUMB_TIMEOUT_MS);

		const direct = tryDrawFrame(video);
		if (direct) return direct;
		if (video.poster) return video.poster;

		// Cross-origin media taints the canvas (toDataURL threw above).
		// Fetching the bytes in the page context keeps the best Referer /
		// cookie fidelity, and decoding them from a blob created here never
		// taints — the blob belongs to this page.
		if (/^https?:/i.test(src)) {
			try {
				const prefix = await fetchPrefix(src, THUMB_FETCH_BYTES);
				if (prefix) {
					const dataUrl = await drawFrameFromBytes(prefix.data, prefix.mime);
					if (dataUrl) return dataUrl;
				}
			} catch (e) {
				console.warn('[video-dl content] prefix thumbnail failed:', (e && e.message) || e);
			}
		}
		return null;
	}

	/* ---------- thumbnail from a byte prefix (tainted-canvas fallback) ---------- */

	const THUMB_FETCH_BYTES = 8 * 1024 ** 2; // 8 MiB is plenty for faststart files

	async function fetchPrefix(url, maxBytes) {
		let res;
		try {
			res = await fetch(url, {
				headers: { Range: `bytes=0-${maxBytes - 1}` },
				credentials: 'include',
				cache: 'no-store',
			});
			if (!res.ok) res = await fetch(url, { credentials: 'include', cache: 'no-store' });
		} catch {
			res = await fetch(url, { cache: 'no-store' });
		}
		if (!res.ok || !res.body) return null;

		const chunks = [];
		let received = 0;
		const reader = res.body.getReader();
		while (received < maxBytes) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || !value.byteLength) continue;
			// A single read can burst beyond the budget (CDNs dump big
			// buffers at once); keep only what still fits.
			const take = Math.min(value.byteLength, maxBytes - received);
			chunks.push(value.subarray(0, take));
			received += take;
		}
		reader.cancel().catch(() => { });
		if (!received) return null;

		const data = new Uint8Array(received);
		let off = 0;
		for (const c of chunks) { data.set(c, off); off += c.byteLength; }
		const mime = (res.headers.get('content-type') || '').split(';')[0].trim() || null;
		return { data, mime };
	}

	/** Draw the first frame of a same-origin (page-created) blob video to a
	    canvas. Resolves a JPEG data URL, or null when no frame could be
	    decoded (unsupported codec, index at the end of the file, ...). */
	function drawFrameFromBytes(data, mime) {
		return new Promise((resolve) => {
			let objectUrl;
			try {
				objectUrl = URL.createObjectURL(new Blob([data], { type: mime || 'video/mp4' }));
			} catch {
				resolve(null);
				return;
			}
			const v = document.createElement('video');
			v.muted = true;
			v.playsInline = true;
			v.preload = 'auto';
			v.style.display = 'none';
			v.src = objectUrl;

			let settled = false;
			const finish = (dataUrl) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				try { v.pause(); } catch { }
				URL.revokeObjectURL(objectUrl);
				if (v.parentNode) v.parentNode.removeChild(v);
				resolve(dataUrl);
			};
			const timer = setTimeout(() => finish(null), 8000);

			const tryDraw = () => {
				if (v.readyState < 2) return; // HAVE_CURRENT_DATA
				try {
					const w = v.videoWidth || 320;
					const h = v.videoHeight || 180;
					const scale = Math.min(1, 160 / w);
					const c = document.createElement('canvas');
					c.width = Math.max(2, Math.round(w * scale));
					c.height = Math.max(2, Math.round(h * scale));
					c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
					finish(c.toDataURL('image/jpeg', 0.72));
				} catch (e) {
					console.warn('[video-dl content] prefix decode failed:', (e && e.name) + ':', (e && e.message));
					finish(null);
				}
			};

			v.addEventListener('loadeddata', tryDraw);
			v.addEventListener('canplay', tryDraw);
			v.addEventListener('error', () => finish(null));
			document.body.appendChild(v);
			v.load();
			const p = v.play(); // muted nudge to force the first frame to decode
			if (p && p.catch) p.catch(() => { });
		});
	}


	async function buildVideoList() {
		pruneVideoRegistry();
		const videos = Array.from(document.querySelectorAll('video'));
		return Promise.all(videos.map(async (video, index) => {
			const src = resolveSrc(video);
			const kind = classify(src);
			let size = null;
			let mime = null;
			if (kind === 'blob') {
				const rec = mseStore.get(src);
				if (rec) { size = rec.bytes || null; mime = rec.mimeType; }
			}
			const cands = collectTitleCandidates(video);
			return {
				id: stableVideoId(video),
				title: cands.length ? cands[0].text : `Video ${index + 1}`,
				titleFromPage: cands.length > 0,
				titleCandidates: cands,
				src,
				kind,
				mime,
				size,
				duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null,
				thumbnail: await captureThumbnail(video),
			};

		}));
	}


	/* ---------- keep the toolbar icon up to date ---------- */

	let notifyTimer = 0;
	function notifyChange() {
		if (notifyTimer) return;
		notifyTimer = setTimeout(() => {
			notifyTimer = 0;
			const count = document.querySelectorAll('video').length;
			chrome.runtime.sendMessage({ type: 'videosChanged', count }).catch(() => { });
		}, 250);
	}

	const observer = new MutationObserver((mutations) => {
		for (const m of mutations) {
			if (m.type === 'attributes') { notifyChange(); return; }
			const touched = (nodes) => Array.from(nodes).some(
				(n) => n.nodeType === 1 && (n.matches && n.matches('video')) || (n.querySelector && n.querySelector('video'))
			);
			if ((m.addedNodes && touched(m.addedNodes)) || (m.removedNodes && touched(m.removedNodes))) {
				notifyChange();
				return;
			}
		}
	});
	observer.observe(document.documentElement, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ['src'],
	});

	/* ---------- downloading ---------- */

	const newJobId = () =>
		(typeof crypto !== 'undefined' && crypto.randomUUID)
			? crypto.randomUUID()
			: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

	async function fetchVideo(url) {
		let res;
		try {
			res = await fetch(url, { credentials: 'include', cache: 'no-store' });
		} catch {
			res = await fetch(url, { cache: 'no-store' });
		}
		if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
		const blob = await res.blob();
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

	function streamDownload(chunks, total, mime, filename) {
		const jobId = newJobId();
		return chrome.runtime
			.sendMessage({ type: 'downloadStart', jobId, total, mime, filename })
			.then(() => new Promise((resolve, reject) => {
				const port = chrome.runtime.connect({ name: 'videoStream', jobId });
				let settled = false;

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
				let i = 0;
				(function sendNext() {
					if (i >= chunks.length) { port.postMessage({ type: 'done' }); return; }
					try {
						const chunk = chunks[i++];
						port.postMessage({ type: 'chunk', data: chunk, dataB64: bytesToBase64(chunk) });
						sendNext();
					} catch (err) {
						if (!settled) { settled = true; reject(err); }
					}
				})();
			}));
	}

	async function downloadVideo(id, opts) {
		const video = videoById.get(id);
		if (!video) throw new Error('That video element is no longer on the page.');

		const src = resolveSrc(video);
		if (!src) throw new Error('This video has no source yet. If it is streaming, play it briefly and try again.');
		const filename = opts.filename || 'video';

		// 1) MediaSource blob: use the segments captured from appendBuffer.
		const rec = src.startsWith('blob:') ? mseStore.get(src) : undefined;
		if (rec && rec.chunks.length) {
			const mime = (rec.mimeType || 'video/mp4').split(';')[0].trim();
			await streamDownload(rec.chunks, rec.bytes, mime, filename);
			return { ok: true, source: 'media-source', truncated: rec.truncated };
		}

		// 2) blob: URL, or http(s) URL fetched from the page context
		//    (best Referer fidelity, keeps cookies, avoids cross-process
		//    blob access issues).
		const fetchable = /^https?:/i.test(src) || src.startsWith('blob:') || src.startsWith('data:');
		if (fetchable) {
			try {
				const blob = await fetchVideo(src);
				const mime = blob.type || 'application/octet-stream';
				const buffer = await blob.arrayBuffer();
				const chunks = [];
				for (let i = 0; i < buffer.byteLength; i += CHUNK_SIZE) {
					chunks.push(new Uint8Array(buffer, i, Math.min(CHUNK_SIZE, buffer.byteLength - i)));
				}
				await streamDownload(chunks, buffer.byteLength, mime, filename);
				return { ok: true, source: src.startsWith('blob:') ? 'blob' : 'fetch' };
			} catch (err) {
				if (/^https?:/i.test(src)) {
					// 3) Cross-origin fetch blocked (CORS) -> let the background
					//    fetch the URL in the extension context. Saving via an
					//    object URL there guarantees our filename.
					try {
						const resp = await chrome.runtime.sendMessage({
							type: 'downloadViaBackground',
							url: src,
							filename,
						});
						if (resp && resp.ok) return { ok: true, source: 'background' };
					} catch { /* fall through to the raw download */ }

					// 4) Last resort: let the browser download the URL directly
					//    (filename only enforced best-effort by the background).
					return await chrome.runtime.sendMessage({ type: 'downloadDirect', url: src, filename });
				}
				throw err;
			}
		}

		throw new Error('This video has no source the extension can fetch.');
	}

	/* ---------- message API used by the popup ---------- */

	chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
		if (!msg || typeof msg.type !== 'string') return;

		if (msg.type === 'listVideos') {
			buildVideoList()
				.then((videos) => sendResponse({ ok: true, videos }))
				.catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
			return true; // async response
		}


		if (msg.type === 'downloadVideo') {
			downloadVideo(msg.id, msg)
				.then((extra) => sendResponse({ ok: true, ...(extra || {}) }))
				.catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
			return true; // async response
		}
	});

	notifyChange();
})();
