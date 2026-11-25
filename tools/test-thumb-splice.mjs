/* Test the background thumbnail pipeline (fetch head + tail, splice moov)
   against REAL videos from tools/assets, served by a fake Range-capable
   server:
   - a moov-at-end file (test-withaudio.mp4 remuxed by ffmpeg) splices
     cleanly: well-formed boxes, byte-identical moov, valid stco offset;
   - a valid faststart file (test-withaudio.mp4 as-is) returns the plain
     head, with or without a tail request;
   - a truncated file (test-partlycorrupted.mp4: header and first seconds
     intact, the rest missing) degrades gracefully — the head comes back
     with a complete moov index;
   - a broken file (test-totalcorrupted.mp4: damaged header and frames,
     does not play) degrades gracefully too — no crash, no hang, the head
     bytes are intact (the thumbnail simply will not decode; the decode
     itself is covered by test-splice-real.mjs).
   Prereqs: ffmpeg on PATH (remuxes the asset to moov-at-end).
   Run: node tools/test-thumb-splice.mjs */
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert';

const ASSETS = new URL('./assets/', import.meta.url);
const WITHAUDIO_PATH = fileURLToPath(new URL('test-withaudio.mp4', ASSETS));
const WITHAUDIO = readFileSync(new URL('test-withaudio.mp4', ASSETS));      // valid, faststart, audio in
const PARTIAL = readFileSync(new URL('test-partlycorrupted.mp4', ASSETS));  // truncated mid-mdat, faststart
const BROKEN = readFileSync(new URL('test-totalcorrupted.mp4', ASSETS));    // damaged header + frames

/* Sanity: the assets are what they claim to be. */
const isMp4 = (b) => b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
assert(isMp4(WITHAUDIO) && isMp4(PARTIAL) && isMp4(BROKEN), 'assets are MP4s');

/* Top-level box walk: [{ off, size, type }]; stops at the first bad size. */
function walkBoxes(buf) {
	const out = [];
	let off = 0;
	while (off + 8 <= buf.length) {
		const size = buf.readUInt32BE(off);
		const type = buf.toString('ascii', off + 4, off + 8);
		if (size < 8) break;
		out.push({ off, size, type });
		off += size;
	}
	return { boxes: out, end: off };
}

/* 1) remux the real video to moov-at-end (ffmpeg default without
     +faststart) — the layout the splice path exists for. */
const dir = mkdtempSync(join(tmpdir(), 'vid-dl-thumb-'));
const MOOV_END_FILE = join(dir, 'moov-end.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', WITHAUDIO_PATH, '-c', 'copy', MOOV_END_FILE],
	{ stdio: 'inherit' });
const MOOV_END = readFileSync(MOOV_END_FILE);
const me = walkBoxes(MOOV_END);
assert.deepStrictEqual(me.boxes.map((b) => b.type), ['ftyp', 'free', 'mdat', 'moov'],
	'remuxed layout is ftyp, free, mdat, moov');
assert.strictEqual(me.end, MOOV_END.length, 'boxes tile the remuxed file');
const moovBox = me.boxes[3];
const moovSize = moovBox.size;
const moovBytes = MOOV_END.subarray(moovBox.off, moovBox.off + moovSize);

/* ---------- fake Range-capable server for a given file ---------- */
const makeFakeFetch = (file) => (url, opts = {}) => {
	const h = opts.headers || {};
	const range = h.Range || h.range;
	let body = file, status = 200;
	const headers = { 'content-type': 'video/mp4' };
	if (range) {
		const m = range.match(/bytes=(\d*)-(\d*)/);
		if (m) {
			const from = m[1] ? parseInt(m[1], 10) : 0;
			const to = m[2] ? Math.min(parseInt(m[2], 10), file.length - 1) : file.length - 1;
			if (from >= file.length) { status = 416; body = Buffer.alloc(0); }
			else { body = file.slice(from, to + 1); headers['content-range'] = `bytes ${from}-${to}/${file.length}`; }
		}
	} else {
		headers['content-length'] = String(file.length);
	}
	// Emulate a CDN that dumps the whole body in one bursty read() — the
	// case that previously made readBodyPrefix over-read its budget.
	let pos = 0;
	const reader = {
		read: async () => {
			if (pos >= body.length) return { done: true };
			const v = body.subarray(pos); // everything at once
			pos += v.length;
			return { value: new Uint8Array(v), done: false };
		},
		cancel: async () => { },
	};
	return {
		ok: status < 400,
		status,
		headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
		body: { getReader: () => reader },
	};
};

/* ---------- load background.js in a sandbox with chrome/fetch stubs ---------- */
const src = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const noop = () => { };
const sandbox = {
	console,
	btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
	atob: (b) => Buffer.from(b, 'base64').toString('binary'),
	URL: { createObjectURL: () => 'blob:x', revokeObjectURL: noop },
	Blob: class { },
	fetch: makeFakeFetch(MOOV_END),
	chrome: {
		alarms: { onAlarm: { addListener: noop }, create: noop, clear: noop },
		runtime: { onInstalled: { addListener: noop }, onMessage: { addListener: noop }, onConnect: { addListener: noop } },
		tabs: { onUpdated: { addListener: noop }, onRemoved: { addListener: noop } },
		webNavigation: { onCommitted: { addListener: noop } },
		permissions: { contains: async () => true, request: async () => true },
		downloads: { onChanged: { addListener: noop, removeListener: noop } },
		action: { setIcon: async () => { }, setBadgeBackgroundColor: async () => { }, setBadgeText: async () => { } },
	},
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const fetchThumbnailPrefix = sandbox.fetchThumbnailPrefix;
const serve = (file) => { const orig = sandbox.fetch; sandbox.fetch = makeFakeFetch(file); return orig; };

/* ---------- T1: head + tail splice on the real video (moov at the end) ---------- */
{
	const HEAD = moovBox.off - 100000; // cuts mid-mdat; the moov is NOT in the head
	const TAIL = 65536;               // covers the whole moov (48 kB)
	const res = await fetchThumbnailPrefix('http://x/v.mp4', HEAD, TAIL);
	assert(res.ok, 'response ok');
	const out = Buffer.from(res.data);

	const { boxes, end } = walkBoxes(out);
	assert.deepStrictEqual(boxes.map((b) => b.type), ['ftyp', 'free', 'mdat', 'moov'], 'box layout');
	assert.strictEqual(end, out.length, 'boxes tile the file exactly');
	assert.strictEqual(out.length, HEAD + moovSize, 'output = head + moov exactly (no over-read)');

	const moovOut = boxes[3];
	assert.strictEqual(out.subarray(moovOut.off, moovOut.off + moovSize).equals(moovBytes), true,
		'moov byte-identical to the source');

	// the mdat box was resized to the head's extent (the truncated mdat
	// ran to the end of the head; moov is appended after it)
	assert.strictEqual(boxes[2].size, HEAD - boxes[2].off, 'mdat resized to the bytes actually present');

	// the stco offset still points at the same data byte as in the original
	// file (the head bytes sit at their original file offsets).
	const fourcc = (b, o) => b.toString('ascii', o, o + 4);
	let stcoOff = -1;
	for (let i = moovOut.off + 8; i + 8 <= out.length; i++) {
		if (fourcc(out, i) === 'stco') { stcoOff = i; break; }
	}
	assert(stcoOff >= 0, 'the moov carries an stco');
	const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
	const entryCount = dv.getUint32(stcoOff + 12, false);
	assert(entryCount >= 1, 'at least one stco entry');
	const entryOffset = dv.getUint32(stcoOff + 16, false);
	const mdatDataOff = boxes[2].off + 8;
	assert(entryOffset >= mdatDataOff && entryOffset < boxes[2].off + boxes[2].size,
		'stco points inside the mdat data region');
	assert.strictEqual(out[entryOffset], MOOV_END[entryOffset], 'stco points at the real data byte');
	console.log('T1) moov-at-end  ->  spliced, boxes tile, moov identical, stco valid  OK');
}

/* ---------- T2: valid faststart file — plain head, no splice ---------- */
{
	const restore = serve(WITHAUDIO);
	const plain = await fetchThumbnailPrefix('http://x/v.mp4', 1024 * 1024, undefined);
	assert(plain.ok);
	assert.strictEqual(Buffer.from(plain.data).length, 1024 * 1024, 'plain head, nothing appended');
	// A tail request too: the tail is mdat data, no moov in it -> still the
	// plain head (no garbage spliced on).
	const withTail = await fetchThumbnailPrefix('http://x/v.mp4', 1024 * 1024, 512);
	assert(withTail.ok);
	assert.strictEqual(Buffer.from(withTail.data).length, 1024 * 1024, 'tail request finds no moov: plain head');
	sandbox.fetch = restore;
	console.log('T2) faststart  ->  plain head returned, no splice  OK');
}

/* ---------- T3: truncated file — graceful, head carries a complete moov ---------- */
{
	const restore = serve(PARTIAL);
	const res = await fetchThumbnailPrefix('http://x/v.mp4', 1024 * 1024, 512);
	assert(res.ok, 'the truncated file does not break the pipeline');
	const out = Buffer.from(res.data);
	assert(out.subarray(0, 1024 * 1024).equals(PARTIAL.subarray(0, 1024 * 1024)),
		'the head bytes come back intact');
	const { boxes } = walkBoxes(out);
	assert.strictEqual(boxes[0].type, 'ftyp', 'ftyp first');
	assert.strictEqual(boxes[1].type, 'moov', 'a complete moov is in the head');
	sandbox.fetch = restore;
	console.log('T3) partly corrupted  ->  graceful, head keeps a complete moov  OK');
}

/* ---------- T4: broken file — graceful, no crash, bytes intact ---------- */
{
	const restore = serve(BROKEN);
	const res = await fetchThumbnailPrefix('http://x/v.mp4', 1024 * 1024, 512);
	assert(res.ok, 'the broken file does not break the pipeline (no throw)');
	const out = Buffer.from(res.data);
	// 73 kB < the 1 MiB head -> the whole file is the "head".
	assert.strictEqual(out.length, BROKEN.length, 'serves the whole file');
	assert(out.subarray(0, 1024).equals(BROKEN.subarray(0, 1024)), 'the head bytes come back intact');
	sandbox.fetch = restore;
	console.log('T4) total corrupted  ->  graceful, head bytes intact  OK');
}

/* ---------- T5: non-MP4 bytes (e.g. an HTML error page) — never spliced ---------- */
{
	const restore = serve(Buffer.from('<html><body>403 forbidden</body></html>'));
	const res = await fetchThumbnailPrefix('http://x/v.mp4', 1024, 512);
	sandbox.fetch = restore;
	assert(res.ok);
	assert.strictEqual(Buffer.from(res.data).toString(), '<html><body>403 forbidden</body></html>',
		'bytes passed through untouched');
	console.log('T5) non-MP4  ->  passed through untouched  OK');
}

console.log('\nall splice tests passed (real videos from tools/assets)');
