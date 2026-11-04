/* Test the background thumbnail pipeline (fetch head + tail, splice moov)
   against a synthetic moov-at-end MP4 served by a fake Range-capable server.
   Run: node tools/test-thumb-splice.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

/* ---------- build a synthetic moov-at-end MP4 ---------- */
const box = (type, payload) => {
	const b = Buffer.alloc(8 + payload.length);
	b.writeUInt32BE(payload.length + 8, 0);
	b.write(type, 4, 'ascii');
	payload.copy(b, 8);
	return b;
};

const ftyp = box('ftyp', Buffer.from([0, 0, 0, 0, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x6d, 0x61, 0x76, 0x63, 0x31]));
const mdatPayload = Buffer.alloc(1024 * 1024, 0x07); // 1 MiB of "video data"
const mdat = box('mdat', mdatPayload);

// moov containing an stco that points at the first chunk of mdat data
const firstChunkOffset = ftyp.length + 8; // absolute offset of mdat data in the full file
const stco = box('stco', (() => { const p = Buffer.alloc(12); p.writeUInt32BE(1, 4); p.writeUInt32BE(firstChunkOffset, 8); return p; })());
const moov = box('moov', Buffer.concat([box('mvhd', Buffer.alloc(100)), stco]));

const FILE = Buffer.concat([ftyp, mdat, moov]);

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
	fetch: makeFakeFetch(FILE),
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

/* ---------- test 1: head + tail splice (the user's case: moov at the end) ---------- */
{
	const HEAD = 110000; // cuts mid-mdat; the moov is NOT in the head
	const TAIL = 512;    // contains the whole 136-byte moov
	const res = await fetchThumbnailPrefix('http://x/v.mp4', HEAD, TAIL);
	assert(res.ok, 'response ok');
	const out = Buffer.from(res.data);

	// walk top-level boxes of the spliced output
	const boxes = [];
	let off = 0;
	while (off + 8 <= out.length) {
		const size = out.readUInt32BE(off);
		const type = out.toString('ascii', off + 4, off + 8);
		boxes.push({ off, size, type });
		off += size;
	}
	assert.deepStrictEqual(boxes.map((b) => b.type), ['ftyp', 'mdat', 'moov'], 'box layout');
	assert.strictEqual(off, out.length, 'boxes tile the file exactly');
	assert.strictEqual(out.length, HEAD + moov.length, 'output = head + moov exactly (no over-read)');

	const moovBox = boxes[2];
	assert.deepStrictEqual(out.subarray(moovBox.off, moovBox.off + moovBox.size), moov, 'moov byte-identical');

	// the mdat box was resized to the bytes actually present
	// (boxes tile exactly: ftyp + mdat + moov = out.length)
	assert.strictEqual(boxes[1].size, out.length - ftyp.length - moov.length, 'mdat size == header + actual data');

	// stco offset still points at the same data byte as in the original file
	// stco box: [size:4][type:4][version/flags:4][entry_count:4][offsets:4n]
	const stcoOff = moovBox.off + 8 + (8 + 100); // mvhd (108 B) then stco inside moov
	assert.strictEqual(out.readUInt32BE(stcoOff + 12), 1, 'one stco entry');
	const entryOffset = out.readUInt32BE(stcoOff + 16);
	assert.strictEqual(entryOffset, firstChunkOffset, 'stco offset preserved');
	assert.strictEqual(out[entryOffset], 0x07, 'stco points at real mdat data');
	console.log('test 1 OK: head+tail splice produces a well-formed MP4 with valid stco offsets');
}

/* ---------- test 2: faststart file — plain head returned, no splice ---------- */
{
	const FASTSTART = Buffer.concat([ftyp, moov, mdat]); // moov at the front
	const origFetch = sandbox.fetch;
	sandbox.fetch = makeFakeFetch(FASTSTART);
	const res = await fetchThumbnailPrefix('http://x/v.mp4', 1024, undefined);
	sandbox.fetch = origFetch;
	assert(res.ok);
	assert.strictEqual(Buffer.from(res.data).length, 1024, 'plain head, no splice appended');
	console.log('test 2 OK: without tailBytes the plain head is returned');
}

/* ---------- test 3: non-MP4 bytes (e.g. an HTML error page) — never spliced ---------- */
{
	const origFetch = sandbox.fetch;
	sandbox.fetch = makeFakeFetch(Buffer.from('<html><body>403 forbidden</body></html>'));
	const res = await fetchThumbnailPrefix('http://x/v.mp4', 1024, 512);
	sandbox.fetch = origFetch;
	assert(res.ok);
	assert.strictEqual(Buffer.from(res.data).toString(), '<html><body>403 forbidden</body></html>', 'bytes passed through untouched');
	console.log('test 3 OK: non-MP4 responses are passed through untouched');
}

console.log('all splice tests passed');
