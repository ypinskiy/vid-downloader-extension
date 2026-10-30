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

	function pickTitle(video, index) {
		const fromAttr = video.getAttribute('data-title') || video.getAttribute('aria-label');
		if (fromAttr && fromAttr.trim()) return { text: fromAttr.trim().slice(0, 200), fromPage: true };

		const fig = video.closest('figure');
		if (fig) {
			const cap = fig.querySelector('figcaption');
			if (cap && cap.textContent.trim()) return { text: cap.textContent.trim().slice(0, 200), fromPage: true };
		}

		const scope = video.closest('article, section, [class*="player"], [class*="video"], [class*="watch"]') || video.parentElement;
		if (scope) {
			const h = scope.querySelector('h1, h2, h3, h4, h5, h6, [class*="title"], [class*="Title"]');
			if (h && h.textContent.trim()) return { text: h.textContent.trim().slice(0, 200), fromPage: true };
		}
		return { text: `Video ${index + 1}`, fromPage: false };
	}


	/* ---------- thumbnail ----------
	   1. Wait briefly for a drawable frame (never force-load MSE blobs).
	   2. Draw the frame to a canvas -> data URL.
		  (Throws for cross-origin media served without CORS: "tainted canvas")
	   3. Fall back to the <video poster> URL (the popup renders it as a plain <img>).
	   4. Otherwise null -> popup shows the placeholder. */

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

		return tryDrawFrame(video) || video.poster || null;
	}


	async function buildVideoList() {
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
			const t = pickTitle(video, index);
			return {
				id: index,
				title: t.text,
				titleFromPage: t.fromPage,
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

				let i = 0;
				(function sendNext() {
					if (i >= chunks.length) { port.postMessage({ type: 'done' }); return; }
					try {
						port.postMessage({ type: 'chunk', data: chunks[i++] });
						sendNext();
					} catch (err) {
						if (!settled) { settled = true; reject(err); }
					}
				})();
			}));
	}

	async function downloadVideo(index, opts) {
		const video = document.querySelectorAll('video')[index];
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
		//    (keeps cookies / Referer, avoids cross-process blob access issues).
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
			// 3) Cross-origin fetch blocked -> let the background download the URL directly.
			if (/^https?:/i.test(src)) {
				return await chrome.runtime.sendMessage({ type: 'downloadDirect', url: src, filename });
			}
			throw err;
		}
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
			downloadVideo(msg.index, msg)
				.then((extra) => sendResponse({ ok: true, ...(extra || {}) }))
				.catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
			return true; // async response
		}
	});

	notifyChange();
})();
