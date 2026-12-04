/* Pure ISO-BMFF (fMP4) duration patching — no chrome APIs, no DOM, no
   dependencies. Attaches PageVideoDlFmp4 to globalThis.

   Why this exists: a CMAF/DASH init segment written by a "live" muxer
   leaves the moov's durations at ZERO — mvhd, and every trak's tkhd and
   mdhd. The file still PLAYS (the real samples live in the moof/mdat
   fragments that follow), but the length a player or an OS property
   panel reads from the moov is zero, so the saved video shows "no
   length". This writes the stream's true total duration (seconds) into
   those atoms so the length is present and correct.

   The edit is in place and safe: it only overwrites existing duration
   fields and never resizes a box, so every other byte — and the file's
   playability — is untouched. It is a no-op when there is no moov (an
   MPEG-TS stream, a plain file) or when no duration is known.

   Loaded two ways, like the other shared scripts: <script>/manifest in
   the content script (isolated world) and importScripts() in the service
   worker. The worker has no DOM, so the box walk uses a DataView over a
   Uint8Array — no Buffer, no DOMParser. */
(() => {
	'use strict';
	if (typeof globalThis === 'undefined' || globalThis.PageVideoDlFmp4) return;

	/** ISO boxes in [start, end): [{ type, off, size }]. A size of 1 means
	    a 64-bit size follows; 0 means "to the end of the parent". */
	function boxes(view, u8, start, end) {
		const out = [];
		let off = start;
		while (off + 8 <= end) {
			const size32 = view.getUint32(off, false);
			const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
			let size = size32;
			if (size32 === 1) size = view.getUint32(off + 8, false) * 4294967296 + view.getUint32(off + 12, false);
			else if (size32 === 0) size = end - off;
			if (!(size >= 8)) break;
			out.push({ type, off, size });
			off += size;
		}
		return out;
	}

	const byType = (list, type) => { for (const b of list) if (b.type === type) return b; return null; };

	/** Write `ticks` (an integer) big-endian at `off`: 32-bit for a v0
	    field, 64-bit for a v1 field. Clamps to the field's width rather
	    than overflow it (a too-long duration is a rare corner; a corrupt
	    box is not). */
	function writeDur(view, off, v1, ticks) {
		ticks = Math.floor(ticks);
		if (!Number.isFinite(ticks) || ticks < 0) ticks = 0;
		if (v1) {
			view.setUint32(off, Math.floor(ticks / 4294967296) >>> 0, false);
			view.setUint32(off + 4, (ticks % 4294967296) >>> 0, false);
		} else {
			if (ticks > 0xffffffff) ticks = 0xffffffff;
			view.setUint32(off, ticks >>> 0, false);
		}
	}

	/** Write the stream's total `seconds` into the moov of `u8` (the init
	    segment, ftyp + moov). Returns true when at least one duration was
	    written. mvhd/mdhd share a layout (version, flags, creation,
	    modification, timescale, duration); tkhd is the same minus the
	    timescale (creation, modification, track_ID, reserved, duration) and
	    is expressed in the track's MEDIA timescale (its mdhd). */
	function patchDuration(u8, seconds) {
		if (!u8 || !(seconds > 0) || u8.byteLength < 16) return false;
		const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
		const top = boxes(view, u8, 0, u8.byteLength);
		// An fMP4 starts with an ftyp box. Require it so a TS segment or
		// other byte stream is never misread as boxes (and "patched").
		if (!top.length || top[0].type !== 'ftyp') return false;
		const moov = byType(top, 'moov');
		if (!moov) return false;
		const kids = boxes(view, u8, moov.off + 8, moov.off + moov.size);
		let patched = false;

		const patchScaled = (hdr) => {
			// version/flags, creation, modification, timescale, duration.
			const v1 = u8[hdr.off + 8] === 1;
			const base = hdr.off + 12;
			const tsOff = v1 ? base + 16 : base + 8;
			const timescale = view.getUint32(tsOff, false);
			if (timescale > 0) {
				writeDur(view, tsOff + 4, v1, seconds * timescale);
				patched = true;
			}
		};

		const mvhd = byType(kids, 'mvhd');
		if (mvhd) patchScaled(mvhd);

		for (const trak of kids.filter((b) => b.type === 'trak')) {
			const tKids = boxes(view, u8, trak.off + 8, trak.off + trak.size);
			// The track's media timescale (and mdhd duration) live in mdia/mdhd.
			let mediaTimescale = 0;
			const mdia = byType(tKids, 'mdia');
			if (mdia) {
				const mKids = boxes(view, u8, mdia.off + 8, mdia.off + mdia.size);
				const mdhd = byType(mKids, 'mdhd');
				if (mdhd) {
					const v1 = u8[mdhd.off + 8] === 1;
					const base = mdhd.off + 12;
					const tsOff = v1 ? base + 16 : base + 8;
					mediaTimescale = view.getUint32(tsOff, false);
					if (mediaTimescale > 0) {
						writeDur(view, tsOff + 4, v1, seconds * mediaTimescale);
						patched = true;
					}
				}
			}
			// tkhd duration is in the media timescale (0 until mdhd is read).
			const tkhd = byType(tKids, 'tkhd');
			if (tkhd && mediaTimescale > 0) {
				const v1 = u8[tkhd.off + 8] === 1;
				const base = tkhd.off + 12;
				const durOff = v1 ? base + 24 : base + 16; // creation+modification+track_ID+reserved
				writeDur(view, durOff, v1, seconds * mediaTimescale);
				patched = true;
			}
		}
		return patched;
	}

	globalThis.PageVideoDlFmp4 = { patchDuration };
})();
