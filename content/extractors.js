/* Site-specific extractors — MAIN world, document_start.

   Reads platform player globals (YouTube, Vimeo) to discover direct media
   URLs the generic <video> enumeration cannot see, and posts the findings to
   the isolated-world content script over the same __pv postMessage protocol
   the MSE hook uses. The content script (content-state.js) merges them into
   the video entries (frame-level attribution: the extractor cannot see the
   DOM, so its findings attach to every <video> in the frame — correct for the
   common one-player-per-frame case, graceful for the rare multi-player one).

   Classic-script part of the MAIN world, alongside mse-hook.js. Wrapped in an
   IIFE so its top-level declarations stay scoped (the two MAIN-world files
   share one realm; a bare top-level const here would collide with the page's
   own globals). */

(() => {
	'use strict';
	const TAG = '__pageVideoGrabber';
	const GUARD = TAG + '_extractors';
	if (window[GUARD] === 'installed') return;
	window[GUARD] = 'installed';

	/* Findings travel MAIN → isolated via window.postMessage, same envelope as
	   the MSE hook. A post delivered before the content script's listener
	   registers (document_idle) is lost — so each extractor re-checks on a
	   light timer and posts only when its findings CHANGE (a signature per
	   platform), which also covers SPA navigation (a new video updates the
	   global, the signature changes, a fresh post goes out). */
	const post = (payload) => {
		try { window.postMessage({ __pv: TAG, ...payload }, '*'); } catch { }
	};

	/* Platform globals can carry RELATIVE urls (a same-origin player config,
	   a dev embed). Every consumer of the findings expects ABSOLUTE urls —
	   the DOM-derived sources are absolute for free (the src property
	   resolves), and the background's manifest resolver cannot resolve a
	   relative manifest against the page's origin. Resolve here, once, the
	   way the DOM does. */
	const abs = (u) => {
		if (!u || typeof u !== 'string') return u;
		try { return new URL(u, location.href).href; } catch { return u; }
	};

	/* Poll a platform's global on a light timer; call `extract` to build the
	   findings, post them only when the signature changes. Gives up after 60 s
	   (a player that has not produced data by then is not going to). */
	const watch = (name, extract) => {
		let lastSig = null;
		let ticks = 0;
		const timer = setInterval(() => {
			ticks++;
			if (ticks > 30) { clearInterval(timer); return; } // 30 × 2 s = 60 s
			let findings;
			try { findings = extract(); } catch { return; }
			if (!findings || !findings.sources || !findings.sources.length) return;
			const sig = name + '|' + (findings.videoId || '') + '|' + findings.sources.length +
				'|' + (findings.sources[0] && findings.sources[0].url ? findings.sources[0].url : '');
			if (sig === lastSig) return; // unchanged — do not re-post
			lastSig = sig;
			post({ type: 'extractor-findings', platform: name, ...findings });
		}, 2000);
	};

	/* ---------- YouTube ----------
	   The player response lives on window.ytInitialPlayerResponse (and, on
	   some page states, ytplayer.config.args.player_response). streamingData
	   carries `formats` (muxed) and `adaptiveFormats` (video-only / audio-only)
	   — direct googlevideo.com URLs per quality. Cipher-only formats (no plain
	   `url`) need signature decryption and are skipped here. */
	watch('youtube', () => {
		const py = window.ytInitialPlayerResponse ||
			(window.ytplayer && window.ytplayer.config && window.ytplayer.config.args &&
				window.ytplayer.config.args.player_response);
		if (!py || !py.streamingData) return null;
		const sd = py.streamingData;
		const formats = [].concat(sd.formats || [], sd.adaptiveFormats || []);
		const sources = [];
		for (const f of formats) {
			if (!f || !f.url) continue; // cipher-only formats need decryption (out of scope)
			sources.push({
				url: abs(f.url),
				mimeType: f.mimeType || null,
				bitrate: f.bitrate ? Number(f.bitrate) : null,
				qualityLabel: f.qualityLabel || null,
				contentLength: f.contentLength ? Number(f.contentLength) : null,
				hasAudio: !!f.audioQuality && f.audioQuality !== 'AUDIO_QUALITY_NONE',
				hasVideo: !!f.qualityLabel || !f.audioQuality || f.audioQuality === 'AUDIO_QUALITY_MEDIUM',
			});
		}
		if (!sources.length) return null;
		const vd = py.videoDetails || {};
		return {
			videoId: vd.videoId || null,
			title: vd.title || null,
			author: vd.author || null,
			lengthSeconds: vd.lengthSeconds ? Number(vd.lengthSeconds) : null,
			sources,
		};
	});

	/* ---------- Vimeo ----------
	   Embeds expose the player config on window.player.config (also seen as
	   window.vimeoPlayerConfig). `files` carries progressive (direct MP4),
	   dash (MPD manifest) and hls (M3U8 manifest) URLs. */
	watch('vimeo', () => {
		const pc = window.player && window.player.config;
		if (!pc || !pc.files) return null;
		const files = pc.files;
		const sources = [];
		for (const p of files.progressive || []) {
			if (p && p.url) {
				sources.push({
					url: abs(p.url),
					mimeType: p.mime || 'video/mp4',
					quality: p.quality || null,
					contentLength: p.size ? Number(p.size) : null,
					hasAudio: true,
					hasVideo: true,
				});
			}
		}
		if (files.dash && files.dash.url) {
			sources.push({
				url: abs(files.dash.url),
				mimeType: 'application/dash+xml',
				isManifest: true,
				hasAudio: true,
				hasVideo: true,
			});
		}
		if (files.hls && files.hls.url) {
			sources.push({
				url: abs(files.hls.url),
				mimeType: 'application/vnd.apple.mpegurl',
				isManifest: true,
				hasAudio: true,
				hasVideo: true,
			});
		}
		if (!sources.length) return null;
		const video = pc.video || {};
		return {
			videoId: video.id != null ? String(video.id) : null,
			title: video.title || null,
			author: video.owner ? (video.owner.name || null) : null,
			lengthSeconds: video.duration ? Number(video.duration) : null,
			sources,
		};
	});

	/* ---------- Twitch ----------
	   No stable global exposes the stream URLs — the player fetches them through
	   its own (signed, expiring) API calls. Twitch streams are MSE, so the
	   generic MediaSource capture path (mse-hook.js → content-state.js) already
	   records them; there is nothing platform-specific to read here. */
})();
