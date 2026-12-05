/* Shared subtitle-format conversion — pure functions, no chrome APIs, no
   DOM. Converts the WebVTT text the content script produces (serialized
   from a player's cues, or fetched from a <track> src) into SubRip (SRT)
   when the options page asks for it. Loaded by the popup page
   (popup/popup.html); it attaches its API to globalThis as
   PageVideoDlSubtitles. The conversion is deliberately forgiving: real
   pages emit VTT with header blocks, NOTE comments, cue identifiers and
   cue settings, and none of that has an SRT counterpart. */
(() => {
	'use strict';

	/** Parse a WebVTT timestamp ("[HH:]MM:SS.mmm") into total milliseconds.
	    The hour component is optional, so the parts are read from the right;
	    the fraction is a decimal fraction of a second (1-3 digits), and a
	    comma is accepted as the decimal separator (SRT style). */
	function vttTimeToMs(ts) {
		const s = String(ts == null ? '' : ts).trim().replace(',', '.');
		const dot = s.indexOf('.');
		const head = dot === -1 ? s : s.slice(0, dot);
		const frac = dot === -1 ? '' : s.slice(dot + 1);
		const parts = head.split(':');
		const sec = Number(parts.pop()) || 0;
		const min = parts.length ? Number(parts.pop()) || 0 : 0;
		const hr = parts.length ? Number(parts.pop()) || 0 : 0;
		return ((hr * 60 + min) * 60 + sec) * 1000 +
			Math.round(Number('0.' + (frac || '0')) * 1000);
	}

	/** Convert a WebVTT document to SubRip (SRT): no header, timestamps as
	    HH:MM:SS,mmm (comma-separated milliseconds), numbered cues. Lines
	    that are not a cue timestamp are skipped until one is found (the
	    WEBVTT header, NOTE/STYLE/REGION blocks, cue identifiers); everything
	    after the second timestamp on a timestamp line (VTT cue settings such
	    as "line:0 position:50%") is dropped; a blank line ends a cue (the
	    spec's own rule). Cue text is carried over verbatim. Returns '' when
	    there is no cue to convert. */
	function vttToSrt(vtt) {
		// One timestamp: "[HH:]MM:SS.mmm" — two capturing groups per
		// timestamp would make the optional hour ambiguous, so the whole
		// timestamp is captured and parsed by vttTimeToMs instead.
		const TS = String.raw`(?:(?:\d{1,2}):)?\d{1,2}:\d{2}[.,]\d{1,3}`;
		const lineRe = new RegExp(`^\\s*(${TS})\\s*-->\\s*(${TS})`);
		const p2 = (n) => String(n).padStart(2, '0');
		const srtTime = (ms) =>
			`${p2(Math.floor(ms / 3600000))}:${p2(Math.floor(ms / 60000) % 60)}:${p2(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;

		const out = [];
		let cue = null;
		const flush = () => {
			if (!cue) return;
			out.push(`${out.length + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text.join('\n')}`);
			cue = null;
		};
		for (const line of String(vtt == null ? '' : vtt).replace(/\r\n?/g, '\n').split('\n')) {
			const m = line.match(lineRe);
			if (m) {
				flush();
				cue = { start: vttTimeToMs(m[1]), end: vttTimeToMs(m[2]), text: [] };
				continue;
			}
			if (!cue) continue; // header, NOTE blocks, cue identifiers, blank lines
			if (!line.trim()) { flush(); continue; } // a blank line ends the cue
			cue.text.push(line);
		}
		flush();
		return out.length ? out.join('\n\n') + '\n' : '';
	}

	const api = { vttToSrt, vttTimeToMs };
	const root = (typeof globalThis !== 'undefined') ? globalThis
		: (typeof self !== 'undefined') ? self
			: (typeof window !== 'undefined') ? window : null;
	if (root) root.PageVideoDlSubtitles = api;
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
