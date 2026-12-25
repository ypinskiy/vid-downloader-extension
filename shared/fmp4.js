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

	/** REPAIR a scrambled single-track fMP4 capture's fragment order.

	    Why: a player that seek-driven re-buffers (the auto full-capture drive,
	    or the user scrubbing) appends segments OUT OF ORDER and RE-APPENDS
	    windows it already played — and a rendition switch mid-capture means a
	    second init (ftyp+moov) generation with different codec parameters
	    (verified in the field: 720p → 480p → 360p all appended into one
	    capture). Concatenated per track, that byte stream is still a valid
	    sequence of fMP4 fragments, but its baseMediaDecodeTime values jump
	    back and forth — and any packet-level muxer (Mediabunny's MP4 muxer)
	    rejects the regressions ("Timestamps cannot be smaller than the largest
	    timestamp of the previous GOP") or, worse, ACCEPTS a PTS-sorted feed
	    that scrambles each GOP's decode order (B-frames decoded before their
	    references). The fix must happen HERE, at fragment granularity:

	      1. walk the top-level boxes; intern every distinct init head
	         (ftyp+moov pair) by byte equality;
	      2. each moof + its immediately-following mdat box(es) = one
	         fragment, grouped under the init head it was appended under,
	         keyed by its first traf's tfdt (baseMediaDecodeTime);
	      3. pick the winning group — the one covering the most unique
	         timeline positions (a single output track cannot mix codec
	         configurations, so the other renditions' fragments are dropped;
	         the stats report how much);
	      4. inside the winner: drop re-appended fragments (same tfdt, equal
	         bytes) and same-tfdt conflicts (keep the first arrival), then
	         STABLE-sort by tfdt, then drop near-duplicate windows: a
	         fragment whose traf starts INSIDE the previous kept
	         fragment's span for that track (tfdt + summed trun sample
	         durations, per traf — a muxed moof's trafs have different
	         timescales, so spans are only ever compared within one
	         track; a fragment whose span cannot be read is kept) — a
	         player that re-fetches a window mid-capture appends its
	         second encoding a few ticks offset from the first (field
	         case: video windows at 2090 and 2106, audio at 0 and 7),
	         and exact-tfdt dedupe alone leaves both, so the muxer sees
	         the second GOP restart near 0 after the first reached ~10 s
	         and rejects the whole merge. Within a fragment the moof's
	         sample order (= decode order) is never touched, so the
	         demuxer downstream emits packets in proper decode order and
	         the muxer sees a monotonic timeline;
	      5. reassemble: winner's head + sorted fragments (+ any fragment
	         whose tfdt could not be parsed, appended last in arrival order).

	    Returns { bytes, stats }: `bytes` is the repaired stream (or the input
	    unchanged when it is not fragment-shaped — no moof at all, e.g. an
	    MPEG-TS or plain-file byte stream, which must NEVER be "repaired"),
	    and `stats` describes what was done (null when passed through):
	    { heads, groups, keptFrags, dupes, tail, droppedGroups, winIdx,
	      outBytes }. Pure byte surgery — no chrome APIs, no DOM. */
	function repairFragmentOrder(u8) {
		if (!u8 || u8.byteLength < 16) return { bytes: u8, stats: null };
		const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
		const top = boxes(view, u8, 0, u8.byteLength);
		// Intern the init heads (distinct ftyp+moov pairs, by byte equality).
		const heads = []; // { off, size }
		const internHead = (off, size) => {
			for (let i = 0; i < heads.length; i++) {
				const h = heads[i];
				if (h.size !== size) continue;
				let same = true;
				for (let k = 0; k < size; k++) if (u8[h.off + k] !== u8[off + k]) { same = false; break; }
				if (same) return i;
			}
			heads.push({ off, size });
			return heads.length - 1;
		};
		// The baseMediaDecodeTime of a moof: its FIRST traf's tfdt. A
		// single-track capture's fragment has exactly one traf; anything else
		// (multi-traf moof, no tfdt) yields null -> the fragment goes to the
		// unorderable tail instead of guessing.
		const firstTfdt = (moof_) => {
			const traf = byType(boxes(view, u8, moof_.off + 8, moof_.off + moof_.size), 'traf');
			if (!traf) return null;
			const tfdt = byType(boxes(view, u8, traf.off + 8, traf.off + traf.size), 'tfdt');
			if (!tfdt || tfdt.size < 12) return null;
			const v1 = u8[tfdt.off + 8] === 1;
			if (v1) {
				if (tfdt.size < 20) return null;
				return view.getUint32(tfdt.off + 12, false) * 4294967296 + view.getUint32(tfdt.off + 16, false);
			}
			return view.getUint32(tfdt.off + 12, false);
		};
		// Per-traf timeline spans of a moof: [{ trackId, dt, end }] where
		// end = tfdt + the summed sample durations (per-sample trun
		// fields, in flag order: [duration][size][flags][cto]; a tfhd
		// default_sample_duration covers a trun without the duration
		// flag). null when any traf's span cannot be read — the caller
		// then falls back to the exact-tfdt dedupe only for that
		// fragment.
		const trafSpans = (moof_) => {
			const trafs = boxes(view, u8, moof_.off + 8, moof_.off + moof_.size).filter((b) => b.type === 'traf');
			if (!trafs.length) return null;
			const out = [];
			for (const traf of trafs) {
				let trackId = null, dt = null, defaultDur = null, dur = 0, seenDur = false;
				for (const b of boxes(view, u8, traf.off + 8, traf.off + traf.size)) {
					if (b.type === 'tfhd') {
						const flags = view.getUint32(b.off + 8, false) & 0xffffff;
						if (b.size < 16) return null;
						trackId = view.getUint32(b.off + 12, false);
						let p = b.off + 16;
						if (flags & 0x1) p += 4; // base-data-offset
						if (flags & 0x2) p += 4; // sample-description-index
						if (flags & 0x10) { if (p + 4 > traf.off + traf.size) return null; defaultDur = view.getUint32(p, false); }
					} else if (b.type === 'tfdt') {
						if (u8[b.off + 8] === 1) {
							if (b.size < 20) return null;
							dt = view.getUint32(b.off + 12, false) * 4294967296 + view.getUint32(b.off + 16, false);
						} else if (b.size >= 12) dt = view.getUint32(b.off + 12, false);
						else return null;
					} else if (b.type === 'trun') {
						if (b.size < 16) return null;
						const flags = view.getUint32(b.off + 8, false) & 0xffffff;
						const count = view.getUint32(b.off + 12, false);
						let p = b.off + 16;
						if (flags & 0x1) p += 4; // data-offset
						if (flags & 0x4) p += 4; // first-sample-flags (bit 0x4 in this layout, not 0x2)
						for (let k = 0; k < count; k++) {
							if (flags & 0x100) { dur += view.getUint32(p, false); p += 4; seenDur = true; }
							else if (defaultDur != null) dur += defaultDur;
							if (flags & 0x200) p += 4; // sample-size
							if (flags & 0x400) p += 4; // sample-flags
							if (flags & 0x800) p += 4; // sample-composition-time-offset
						}
					}
				}
				if (trackId == null || dt == null || (!seenDur && defaultDur == null)) return null;
				out.push({ trackId, dt, end: dt + dur });
			}
			return out;
		};
		const groups = new Map(); // headIdx (or -1: before any init) -> { frags, bytes }
		const tail = []; // fragments with no parseable tfdt: arrival order, appended last
		let headIdx = -1;
		let pendingFtyp = null;
		for (let i = 0; i < top.length; i++) {
			const it = top[i];
			if (it.type === 'ftyp') { pendingFtyp = it; continue; }
			if (it.type === 'moov') {
				if (pendingFtyp) headIdx = internHead(pendingFtyp.off, it.off + it.size - pendingFtyp.off);
				else headIdx = internHead(it.off, it.size); // a stray moov is still a head
				pendingFtyp = null;
				continue;
			}
			if (it.type !== 'moof') continue; // any other stray box is ignored
			// A fragment = this moof + its immediately-following mdat box(es).
			let end = it.off + it.size;
			let j = i + 1;
			while (j < top.length && top[j].type === 'mdat') { end = top[j].off + top[j].size; j++; }
			i = j - 1;
			const frag = { off: it.off, size: end - it.off, dt: firstTfdt(it), spans: trafSpans(it) };
			if (frag.dt == null) { tail.push(frag); continue; }
			let g = groups.get(headIdx);
			if (!g) { g = { frags: [], bytes: 0 }; groups.set(headIdx, g); }
			g.frags.push(frag);
			g.bytes += frag.size;
		}
		if (!groups.size && !tail.length) return { bytes: u8, stats: null }; // not fragment-shaped: untouched
		// The winning group: most unique tfdt positions; tie -> more bytes;
		// iteration order (arrival) breaks the last tie.
		let win = null, winKey = null;
		for (const [key, g] of groups) {
			const uniq = new Set();
			for (const f of g.frags) uniq.add(f.dt);
			g.unique = uniq.size;
			if (!win || g.unique > win.unique || (g.unique === win.unique && g.bytes > win.bytes)) { win = g; winKey = key; }
		}
		// Dedupe within the winner, then stable-sort by tfdt.
		const kept = [];
		const firstAt = new Map(); // dt -> first kept fragment
		let dupes = 0, conflicts = 0;
		for (const f of win.frags) {
			const prev = firstAt.get(f.dt);
			if (prev !== undefined) {
				// Same timeline start: a re-append. Equal bytes = the exact
				// segment again; different bytes = another rendition's encoding
				// of the same window — either way the first arrival stays and
				// this one is dropped (a duplicate tfdt would break the muxer).
				dupes++;
				continue;
			}
			firstAt.set(f.dt, f);
			kept.push(f);
		}
		kept.sort((a, b) => a.dt - b.dt);
		// Overlap dedupe: a re-fetched window arrives a few ticks offset
		// from the first encoding (2090 vs 2106), so its tfdt differs and
		// the exact-tfdt pass above keeps both — but it re-covers ground
		// already kept: its traf starts deep inside the previous kept
		// fragment's span for that track. Drop it (the earlier-tfdt copy
		// stays). "Deep" is a MAGNITUDE test: a legitimate next window
		// can start a tick or two before the previous end (duration
		// rounding — the field audio does exactly that), while a
		// duplicate re-covers >1% of the previous span, so the cut is
		// 1% of the span. Only when BOTH fragments' spans were read; a
		// fragment of unknown span is kept as before.
		const noOverlap = [];
		let overlaps = 0;
		for (const f of kept) {
			const prev = noOverlap[noOverlap.length - 1];
			const dup = prev && f.spans && prev.spans && f.spans.some((s) => {
				const ps = prev.spans.find((q) => q.trackId === s.trackId);
				return ps && s.dt < ps.end && (ps.end - s.dt) > 0.01 * (ps.end - ps.dt);
			});
			if (dup) { overlaps++; continue; }
			noOverlap.push(f);
		}
		kept.length = 0; kept.push(...noOverlap);
		const head = winKey != null && heads[winKey] ? heads[winKey] : null;
		const parts = [];
		if (head) parts.push(u8.subarray(head.off, head.off + head.size));
		for (const f of kept) parts.push(u8.subarray(f.off, f.off + f.size));
		for (const f of tail) parts.push(u8.subarray(f.off, f.off + f.size));
		const total = parts.reduce((n, p) => n + p.length, 0);
		const bytes = new Uint8Array(total);
		let off = 0;
		for (const p of parts) { bytes.set(p, off); off += p.length; }
		console.log(`[video-dl fmp4] repaired capture fragment order: ${heads.length} init generation(s), kept ${kept.length} unique fragments (${dupes} re-append(s) dropped, ${overlaps} overlapping duplicate(s) dropped, ${groups.size - 1} rendition group(s) dropped, ${tail.length} unorderable), ${win ? win.unique : 0} unique timeline positions, ${bytes.length} bytes out`);
		return { bytes, stats: { heads: heads.length, groups: groups.size, keptFrags: kept.length, dupes, overlaps, tail: tail.length, droppedGroups: groups.size - 1, winIdx: winKey, outBytes: total } };
	}

	globalThis.PageVideoDlFmp4 = { patchDuration, repairFragmentOrder };
})();
