/* Unit tests — shared/fmp4.js (the ISO-BMFF duration patcher).
   Standalone Node script, no dependencies, no browser: loads the classic
   script into this realm with vm.runInThisContext, synthesizes minimal
   fMP4 init segments in memory, and verifies patchDuration writes the
   stream's real total into mvhd / tkhd / mdhd — and that its guards
   (ftyp-first check, no moov, zero timescale) make it a safe no-op.
   Run directly:  node tools/test-fmp4.mjs
   Exit code 0 = all passed, 1 = at least one failure. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../shared/fmp4.js', import.meta.url);
vm.runInThisContext(readFileSync(SRC, 'utf8'), { filename: 'shared/fmp4.js' });
const F = globalThis.PageVideoDlFmp4;

let pass = 0, fail = 0;
function ok(cond, label) {
	if (cond) { pass++; console.log('ok   ' + label); }
	else { fail++; console.log('FAIL ' + label); }
}
function eq(actual, expected, label) {
	ok(actual === expected, label + `  (got ${actual}, want ${expected})`);
}

/* ---------------- byte builders ---------------- */
const enc = new TextEncoder();
function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, false); return b; }
function u64(n) {
	const hi = Math.floor(n / 4294967296), lo = n % 4294967296;
	const b = new Uint8Array(8); const v = new DataView(b.buffer);
	v.setUint32(0, hi >>> 0, false); v.setUint32(4, lo >>> 0, false); return b;
}
function ascii(s) { const b = new Uint8Array(4); for (let i = 0; i < 4; i++) b[i] = s.charCodeAt(i); return b; }
function concat(...parts) {
	const len = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(len); let off = 0;
	for (const p of parts) { out.set(p, off); off += p.length; }
	return out;
}
/** A full ISO box: [size u32][type][payload]. */
function box(type, ...payloadParts) {
	const payload = concat(...payloadParts);
	const size = 8 + payload.length;
	const out = new Uint8Array(size);
	new DataView(out.buffer).setUint32(0, size, false);
	out.set(ascii(type), 4);
	out.set(payload, 8);
	return out;
}

/* Full-box header payloads. v0: version+flags(4) creation(4) modification(4) ...
   v1: version byte = 1, creation/modification are 64-bit. The duration field's
   offset differs per atom (mvhd/mdhd share a layout; tkhd has track_ID + reserved). */
function header(version, timescale, durationBytes) {
	const ver = new Uint8Array([version, 0, 0, 0]);
	const ts = u32(timescale);
	return concat(ver, durationBytes.creation, durationBytes.modification, ts, durationBytes.value);
}

/* mvhd / mdhd payload: version+flags, creation, modification, timescale, duration. */
function mediaHeader(version, timescale, durValue) {
	const creation = version ? u64(0) : u32(0);
	const modification = version ? u64(0) : u32(0);
	return header(version, timescale, { creation, modification, value: durValue });
}
/* tkhd payload: version+flags, creation, modification, track_ID, reserved, duration. */
function trackHeader(version, durValue) {
	const creation = version ? u64(0) : u32(0);
	const modification = version ? u64(0) : u32(0);
	const id = u32(1); const reserved = u32(0);
	return concat(new Uint8Array([version, 0, 0, 0]), creation, modification, id, reserved, durValue);
}

/* The exact payload layouts patchDuration expects (verified against its source):
   mvhd/mdhd v0: [ver/flags 4][creation 4][modification 4][timescale 4][duration 4]  -> duration at payload+16
   mvhd/mdhd v1: [ver/flags 4][creation 8][modification 8][timescale 4][duration 8]  -> duration at payload+24
   tkhd    v0: [ver/flags 4][creation 4][modification 4][track_ID 4][reserved 4][duration 4] -> payload+20
   tkhd    v1: [ver/flags 4][creation 8][modification 8][track_ID 4][reserved 4][duration 8] -> payload+28 */
function durOffset(version, isTkhd) {
	if (!isTkhd) return version ? 24 : 16;      // mvhd / mdhd
	return version ? 28 : 20;                     // tkhd
}
function readAtomDur(u8, atomOff, version, isTkhd) {
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const at = atomOff + 8 + durOffset(version, isTkhd);
	if (version) return Number(view.getBigUint64(at, false));
	return view.getUint32(at, false);
}

/** Recursively collect every atom in the file (the fixtures nest mvhd/mdhd
    inside moov/trak/mdia — a top-level-only walk would never see them). */
function collectBoxes(u8) {
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const out = [];
	const walk = (start, end) => {
		let off = start;
		while (off + 8 <= end) {
			const size32 = view.getUint32(off, false);
			if (!(size32 >= 8) || off + size32 > end) break;
			const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
			out.push({ type, off, size: size32 });
			if (type === 'moov' || type === 'trak' || type === 'mdia') walk(off + 8, off + size32);
			off += size32;
		}
	};
	walk(0, u8.byteLength);
	return out;
}

/** Locate an atom by type: its offset, or -1. */
function findBox(u8, type) {
	const b = collectBoxes(u8).find((x) => x.type === type);
	return b ? b.off : -1;
}

const ftyp = box('ftyp', ascii('isom'), u32(0), ascii('isom'), ascii('iso2'), ascii('dash'));

/* ---------------- 1. v0 structure: durations written in the media timescale ---------------- */
{
	const mvhd = box('mvhd', mediaHeader(0, 1000, u32(0)));
	const mdhd = box('mdhd', mediaHeader(0, 44100, u32(0)));
	const tkhd = box('tkhd', trackHeader(0, u32(0)));
	const mdia = box('mdia', mdhd);
	const trak = box('trak', tkhd, mdia);
	const moov = box('moov', mvhd, trak);
	const u8 = concat(ftyp, moov);

	eq(F.patchDuration(u8, 42), true, 'v0: patchDuration returns true');
	const mvhdOff = findBox(u8, 'mvhd');
	const mdhdOff = findBox(u8, 'mdhd');
	const tkhdOff = findBox(u8, 'tkhd');
	ok(mvhdOff >= 0 && mdhdOff >= 0 && tkhdOff >= 0, 'v0: all three atoms are locatable');
	eq(readAtomDur(u8, mvhdOff, 0, false), 42 * 1000, 'v0: mvhd duration = seconds x timescale');
	eq(readAtomDur(u8, mdhdOff, 0, false), 42 * 44100, 'v0: mdhd duration = seconds x media timescale');
	eq(readAtomDur(u8, tkhdOff, 0, true), 42 * 44100, 'v0: tkhd duration is in the MEDIA timescale (its mdhd)');
}

/* ---------------- 2. v1 structure: 64-bit duration fields ---------------- */
{
	const mvhd = box('mvhd', mediaHeader(1, 1000, u64(0)));
	const mdhd = box('mdhd', mediaHeader(1, 44100, u64(0)));
	const tkhd = box('tkhd', trackHeader(1, u64(0)));
	const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd)));
	const u8 = concat(ftyp, moov);

	eq(F.patchDuration(u8, 5_000_000), true, 'v1: patchDuration returns true');
	const mvhdOff = findBox(u8, 'mvhd');
	const mdhdOff = findBox(u8, 'mdhd');
	eq(readAtomDur(u8, mvhdOff, 1, false), 5_000_000 * 1000, 'v1: mvhd duration (64-bit) = seconds x timescale');
	eq(readAtomDur(u8, mdhdOff, 1, false), 5_000_000 * 44100, 'v1: mdhd duration (64-bit)');
	// The high word must be written for values above 2^32.
	const view = new DataView(u8.buffer);
	const hiOff = mvhdOff + 8 + durOffset(1, false); // payload start + version/flags... see readAtomDur
	ok(view.getUint32(hiOff, false) === Math.floor((5_000_000 * 1000) / 4294967296), 'v1: the 64-bit high word is written');
}

/* ---------------- 3. an existing NON-zero duration is overwritten ---------------- */
{
	const mvhd = box('mvhd', mediaHeader(0, 1000, u32(999)));
	const moov = box('moov', mvhd);
	const u8 = concat(ftyp, moov);
	eq(F.patchDuration(u8, 7), true, 'overwrite: returns true');
	const mvhdOff = findBox(u8, 'mvhd');
	eq(readAtomDur(u8, mvhdOff, 0, false), 7 * 1000, 'overwrite: the stale duration is replaced in place');
}

/* ---------------- 4. guards: everything that must be a safe no-op ---------------- */
{
	const goodMoov = box('moov', box('mvhd', mediaHeader(0, 1000, u32(0))));
	const good = concat(ftyp, goodMoov);

	eq(F.patchDuration(null, 42), false, 'guard: null bytes -> false');
	eq(F.patchDuration(new Uint8Array(8), 42), false, 'guard: shorter than 16 bytes -> false');
	eq(F.patchDuration(good, 0), false, 'guard: seconds = 0 -> false');
	eq(F.patchDuration(good, -5), false, 'guard: negative seconds -> false');
	eq(F.patchDuration(good, NaN), false, 'guard: NaN seconds -> false');

	const noFtyp = concat(goodMoov); // starts with moov, not ftyp
	eq(F.patchDuration(noFtyp, 42), false, 'guard: no leading ftyp box -> false (never misread)');
	const tsLike = enc.encode('\x47'.repeat(188 * 3)); // MPEG-TS sync bytes
	eq(F.patchDuration(tsLike, 42), false, 'guard: TS segment bytes -> false');
	const ftypNoMoov = concat(ftyp, box('mdat', new Uint8Array(16)));
	eq(F.patchDuration(ftypNoMoov, 42), false, 'guard: ftyp but no moov -> false');
	const emptyMoov = concat(ftyp, box('moov'));
	eq(F.patchDuration(emptyMoov, 42), false, 'guard: moov with no duration atoms -> false');

	// A zero timescale means "unknown" — that atom is left alone.
	const mvhd0 = box('mvhd', mediaHeader(0, 0, u32(123)));
	const mdiaZero = box('mdia', box('mdhd', mediaHeader(0, 0, u32(0))));
	const moovMixed = box('moov', mvhd0, box('trak', box('tkhd', trackHeader(0, u32(0))), mdiaZero));
	const mixed = concat(ftyp, moovMixed);
	eq(F.patchDuration(mixed, 42), false, 'guard: every timescale is 0 -> nothing patched, returns false');
	const mvhdOff = findBox(mixed, 'mvhd');
	eq(readAtomDur(mixed, mvhdOff, 0, false), 123, 'guard: a zero-timescale atom keeps its bytes');
}

/* ---------------- 5. in-place safety: size and every other byte untouched ---------------- */
{
	const mvhd = box('mvhd', mediaHeader(0, 1000, u32(0)));
	const moov = box('moov', mvhd);
	const before = concat(ftyp, moov);
	const u8 = before.slice();
	const lenBefore = u8.length;
	F.patchDuration(u8, 42);
	eq(u8.length, lenBefore, 'in-place: the byte length never changes');
	eq(F.patchDuration(u8, 42), true, 'idempotent: a second patch still succeeds');
	const mvhdOff = findBox(u8, 'mvhd');
	eq(readAtomDur(u8, mvhdOff, 0, false), 42 * 1000, 'idempotent: the duration is stable across patches');
	// The ftyp box (first 8+payload bytes) must be untouched.
	let same = true;
	for (let i = 0; i < ftyp.length; i++) if (u8[i] !== ftyp[i]) { same = false; break; }
	ok(same, 'in-place: the ftyp box is untouched');
}

/* ---------------- 6. v0 clamping: a too-long duration saturates, never overflows ---------------- */
{
	const mvhd = box('mvhd', mediaHeader(0, 200_000_000, u32(0))); // seconds x ts > 2^32
	const moov = box('moov', mvhd);
	const u8 = concat(ftyp, moov);
	eq(F.patchDuration(u8, 100), true, 'clamp: returns true');
	const mvhdOff = findBox(u8, 'mvhd');
	eq(readAtomDur(u8, mvhdOff, 0, false), 0xffffffff, 'clamp: a v0 duration saturates at 2^32-1 instead of wrapping');
}

/* ---------------- repairFragmentOrder: shared/fmp4.js's capture-order reparer ---------------- */
/* Top-level box types in file order (the repair's output is checked by order). */
function topTypes(u8) {
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const out = [];
	let off = 0;
	while (off + 8 <= u8.byteLength) {
		const size = view.getUint32(off, false);
		if (!(size >= 8) || off + size > u8.byteLength) break;
		out.push(String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]));
		off += size;
	}
	return out;
}
/* A minimal moof: one traf with a tfdt (baseMediaDecodeTime). The reparer only
   reads the first traf's tfdt; a payload tag marks the fragment's bytes so the
   output order can be asserted (tfdt value doubles as the marker via its dt). */
function moofFrag(dt, tag) {
	const tfdt = box('tfdt', new Uint8Array([0, 0, 0, 0]), u32(dt)); // v0: ver/flags + baseMediaDecodeTime
	const traf = box('traf', tfdt, box('dummy' + tag, new Uint8Array(tag).fill(tag))); // tag marks identity
	return box('moof', traf);
}
function mdatFrag(tag) { return box('mdat', new Uint8Array(tag).fill(tag)); }
/* The tfdt of every top-level moof, in file order (the output's sort check). */
function fragDts(u8) {
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const out = [];
	let off = 0;
	while (off + 8 <= u8.byteLength) {
		const size = view.getUint32(off, false);
		if (!(size >= 8) || off + size > u8.byteLength) break;
		const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
		if (type === 'moof') {
			// Walk moof > traf > tfdt (the traf may carry a tfhd first).
			let p = off + 8;
			while (p + 8 <= off + size) {
				const sz = view.getUint32(p, false);
				const t = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
				if (t === 'traf') {
					let q = p + 8;
					while (q + 8 <= p + sz) {
						const qsz = view.getUint32(q, false);
						const qt = String.fromCharCode(u8[q + 4], u8[q + 5], u8[q + 6], u8[q + 7]);
						if (qt === 'tfdt') out.push(view.getUint32(q + 12, false));
						q += qsz;
					}
				}
				p += sz;
			}
		}
		off += size;
	}
	return out;
}
function initSeg(brand) { return concat(box('ftyp', ascii(brand)), box('moov', box('mvhd', mediaHeader(0, 1000, u32(0))))); }
{
	// 1. in-order, no duplicates -> every fragment kept, order preserved
	const u8 = concat(initSeg('isom'), moofFrag(0, 1), mdatFrag(1), moofFrag(4, 2), mdatFrag(2), moofFrag(8, 3), mdatFrag(3));
	const r = F.repairFragmentOrder(u8);
	ok(r.stats !== null, 'repair: a fragment-shaped input is repaired (stats present)');
	eq(r.stats.keptFrags, 3, 'repair: all three in-order fragments kept');
	eq(r.stats.dupes, 0, 'repair: nothing dropped');
	ok(topTypes(r.bytes).join(',') === 'ftyp,moov,moof,mdat,moof,mdat,moof,mdat', 'repair: in-order input round-trips unchanged in structure');
}
{
	// 2. scrambled + re-appended (the field case): sorted by tfdt, duplicates dropped
	const init = initSeg('isom');
	const u8 = concat(init, moofFrag(8, 3), mdatFrag(3),
		init, // a re-append of the same head must NOT split the track
		moofFrag(0, 1), mdatFrag(1),
		moofFrag(4, 2), mdatFrag(2),
		init,
		moofFrag(8, 3), mdatFrag(3)); // the exact segment again
	const r = F.repairFragmentOrder(u8);
	eq(r.stats.keptFrags, 3, 'scramble: all three unique fragments kept');
	eq(r.stats.dupes, 1, 'scramble: the re-appended fragment is dropped once');
	ok(topTypes(r.bytes).join(',') === 'ftyp,moov,moof,mdat,moof,mdat,moof,mdat', 'scramble: output is head + fragments in tfdt order');
	ok(fragDts(r.bytes).join(',') === '0,4,8', 'scramble: the output\u2019s fragments are sorted by tfdt (0,4,8)');
}
{
	// 3. two init generations (the rendition-switch field case): the group with
	//    the most unique timeline positions wins; the other's fragments are dropped
	const headA = initSeg('aaaa');
	const headB = initSeg('bbbb');
	const u8 = concat(headA, moofFrag(10, 1), mdatFrag(1), moofFrag(20, 2), mdatFrag(2),
		headB, moofFrag(30, 3), mdatFrag(3), moofFrag(40, 4), mdatFrag(4), moofFrag(50, 5), mdatFrag(5), moofFrag(60, 6), mdatFrag(6));
	const r = F.repairFragmentOrder(u8);
	eq(r.stats.droppedGroups, 1, 'renditions: the smaller group is dropped');
	eq(r.stats.keptFrags, 4, 'renditions: only the winning group\u2019s fragments survive');
	const outHas = (bytes, seg) => {
		for (let i = 0; i + seg.length <= bytes.length; i++) {
			let same = true;
			for (let k = 0; k < seg.length; k++) if (bytes[i + k] !== seg[k]) { same = false; break; }
			if (same) return true;
		}
		return false;
	};
	ok(outHas(r.bytes, headB), 'renditions: the output starts with the WINNER\u2019s init');
	ok(!outHas(r.bytes, headA), 'renditions: the loser\u2019s init is gone');
}
{
	// 4. same-tfdt conflict (same start, different bytes): keep the first arrival
	const u8 = concat(initSeg('isom'), moofFrag(8, 1), mdatFrag(1), moofFrag(8, 2), mdatFrag(2), moofFrag(12, 3), mdatFrag(3));
	const r = F.repairFragmentOrder(u8);
	eq(r.stats.keptFrags, 2, 'conflict: same-tfdt fragments collapse to the first arrival');
	eq(r.stats.dupes, 1, 'conflict: the conflicting fragment is counted as dropped');
}
{
	// 5. guards: non-fragment byte streams pass through untouched (never "repaired")
	const tsLike = enc.encode('\x47'.repeat(188 * 3));
	let r = F.repairFragmentOrder(tsLike);
	eq(r.stats, null, 'guard: TS-like bytes -> stats null');
	ok(r.bytes === tsLike, 'guard: TS-like bytes -> the SAME array is returned (untouched)');
	r = F.repairFragmentOrder(concat(ftyp, box('moov', box('mvhd', mediaHeader(0, 1000, u32(0))))));
	eq(r.stats, null, 'guard: an init-only stream (no moof) -> stats null');
	ok(r.bytes !== null, 'guard: init-only stream still returns bytes');
	r = F.repairFragmentOrder(null);
	eq(r.stats, null, 'guard: null bytes -> stats null');
}
{
	// 6. a fragment whose tfdt cannot be parsed lands in the tail (arrival order,
	//    after the sorted fragments) instead of vanishing
	const noTfdt = box('moof', box('traf', box('dummy', new Uint8Array(4))));
	const u8 = concat(initSeg('isom'), noTfdt, moofFrag(8, 1), mdatFrag(1));
	const r = F.repairFragmentOrder(u8);
	eq(r.stats.keptFrags, 1, 'tail: the orderable fragment is kept');
	eq(r.stats.tail, 1, 'tail: the tfdt-less fragment is counted');
	ok(topTypes(r.bytes).join(',') === 'ftyp,moov,moof,mdat,moof', 'tail: the tfdt-less fragment is appended last');
}

{
	// 7. duplicate window offset by a few ticks (the xvideos field case): a
	//    re-fetched window is appended under the same head with tfdt 7 ticks
	//    after the first encoding, so exact-tfdt dedupe keeps both and the
	//    muxer sees the second GOP restart near 0. The overlap pass drops it.
	const moofDur = (dt, tag, sampleDur, count) => {
		const tfdt = box('tfdt', new Uint8Array([0, 0, 0, 0]), u32(dt)); // tfdt first (fragDts reads it)
		const flags = new Uint8Array([0, 0, 1, 1]); // 0x101: data-offset + sample-duration
		const payload = concat(flags, u32(count), u32(0), ...Array.from({ length: count }, () => u32(sampleDur))); // ver/flags, sample_count, data-offset, durations
		const tfhd = box('tfhd', new Uint8Array([0, 0, 0, 0]), u32(1)); // ver/flags, track_ID 1
		return box('moof', box('traf', tfhd, tfdt, box('trun', payload), box('dummy' + tag, new Uint8Array(tag).fill(tag))));
	};
	const u8 = concat(initSeg('isom'),
		moofDur(100, 1, 50, 2), mdatFrag(1), // window 1, first arrival
		moofDur(7, 2, 50, 2), mdatFrag(2),   // duplicate of window 0, +7 ticks
		moofDur(0, 3, 50, 2), mdatFrag(3),   // window 0
		moofDur(200, 4, 50, 2), mdatFrag(4)); // window 2
	const r = F.repairFragmentOrder(u8);
	eq(r.stats.keptFrags, 3, 'overlap: one duplicate window dropped, three windows kept');
	eq(r.stats.overlaps, 1, 'overlap: the +7-tick duplicate is counted as an overlap drop');
	ok(fragDts(r.bytes).join(',') === '0,100,200', 'overlap: output fragments are contiguous (0,100,200), no restart near 0');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
