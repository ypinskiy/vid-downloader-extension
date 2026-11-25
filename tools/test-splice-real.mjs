/* End-to-end checks with the REAL test videos (tools/assets):
   1) test-withaudio.mp4 remuxed to moov-at-end by ffmpeg: the pipeline
      splices the moov back onto a truncated head, and the spliced file
      still decodes a real frame;
   2) test-partlycorrupted.mp4 (header and first seconds intact, the
      frames after are gone): a 2 MiB thumbnail prefix still decodes the
      first frame, and decoding the prefix stops short of the timeline
      the moov index declares;
   3) test-totalcorrupted.mp4 (damaged header and frames, does not play):
      the pipeline degrades gracefully (no crash, no hang) while the file
      itself is confirmed unplayable — the thumbnail simply will not
      decode, which the popup reports as "no thumbnail".
   Prereqs: ffmpeg on PATH. Run: node tools/test-splice-real.mjs */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert';

const ASSETS = new URL('./assets/', import.meta.url);
const WITHAUDIO_PATH = fileURLToPath(new URL('test-withaudio.mp4', ASSETS));
const PARTIAL_PATH = fileURLToPath(new URL('test-partlycorrupted.mp4', ASSETS));
const BROKEN_PATH = fileURLToPath(new URL('test-totalcorrupted.mp4', ASSETS));
const PARTIAL = readFileSync(new URL('test-partlycorrupted.mp4', ASSETS));
const BROKEN = readFileSync(new URL('test-totalcorrupted.mp4', ASSETS));

const dir = mkdtempSync(join(tmpdir(), 'vid-dl-splice-'));

const canDecode = (file) => {
	try {
		execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', file], { stdio: 'pipe' });
		return true;
	} catch {
		return false;
	}
};

/* ================= 1) real video, moov at the end -> splice + decode ================= */
{
	const srcFile = join(dir, 'moov-end.mp4');
	// Remux (no re-encode) to moov-at-end — the layout the splice path
	// exists for; real H.264 frames + AAC inside.
	execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', WITHAUDIO_PATH, '-c', 'copy', srcFile], { stdio: 'inherit' });
	const FILE = readFileSync(srcFile);
	console.log(`source: ${FILE.length} bytes, ftyp at front: ${FILE[4] === 0x66 && FILE[7] === 0x70}`);
	assert(FILE[4] === 0x66 && FILE[5] === 0x74 && FILE[6] === 0x79 && FILE[7] === 0x70, 'source must be an MP4');

	const boxes = [];
	for (let o = 0; o + 8 <= FILE.length; ) {
		boxes.push(`${FILE.toString('ascii', o + 4, o + 8)}@${o}`);
		o += FILE.readUInt32BE(o);
	}
	console.log('layout:', boxes.join(' '));
	assert.strictEqual(boxes[boxes.length - 1].split('@')[0], 'moov', 'moov really is at the end');
	assert(canDecode(srcFile), 'whole file decodes');

	// Serve it with Range support and run background.js's pipeline.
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
		let pos = 0;
		return {
			ok: status < 400,
			status,
			headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
			body: { getReader: () => ({
				read: async () => {
					if (pos >= body.length) return { done: true };
					const v = body.subarray(pos, pos + 64 * 1024);
					pos += v.length;
					return { value: new Uint8Array(v), done: false };
				},
				cancel: async () => { },
			}) },
		};
	};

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

	// The popup's step 2: 8 MiB head + 4 MiB tail (clamped to the file
	// here). A head of half the file excludes the trailing moov — the
	// failing case.
	const HEAD = Math.floor(FILE.length * 0.5);
	const TAIL = Math.ceil(FILE.length * 0.3);

	// sanity: that head alone must NOT decode (moov is at the end)
	const headOnly = join(dir, 'head-only.mp4');
	writeFileSync(headOnly, FILE.subarray(0, HEAD));
	console.log(`head-only (${HEAD} B) decodable: ${canDecode(headOnly)} (expected: false for moov-at-end)`);
	assert(!canDecode(headOnly), 'a moov-at-end head alone does not decode');

	const res = await sandbox.fetchThumbnailPrefix('http://x/real.mp4', HEAD, TAIL);
	assert(res.ok, 'pipeline ok');
	const outFile = join(dir, 'spliced.mp4');
	writeFileSync(outFile, Buffer.from(res.data));
	console.log(`spliced: ${HEAD} B head + ${TAIL} B tail -> ${res.data.byteLength} bytes`);
	assert(res.data.byteLength < FILE.length, 'spliced file must be smaller than the source');
	assert(canDecode(outFile), 'spliced file decodes');

	// the spliced file must actually decode a real frame
	const frame = join(dir, 'frame.png');
	execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', outFile, '-frames:v', '1', frame], { stdio: 'inherit' });
	assert(readFileSync(frame).length > 0, 'a real frame decoded from the spliced file');
	console.log('1) moov-at-end  ->  spliced file decodes a real frame  OK');
}

/* ================= 2) partly corrupted: the head still decodes ================= */
{
	// The moov index declares the full timeline; count it.
	const declared = Number(execFileSync('ffprobe',
		['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0',
			PARTIAL_PATH], { stdio: 'pipe' }).toString().trim());
	assert(declared > 100, `the moov index declares the full timeline (${declared} frames)`);

	// A 2 MiB prefix (the thumbnail pipeline's head) keeps the first
	// seconds intact: the first frame decodes...
	const prefix = join(dir, 'partial-prefix.mp4');
	writeFileSync(prefix, PARTIAL.subarray(0, 2 * 1024 * 1024));
	execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', prefix, '-frames:v', '1', join(dir, 'partial-frame.png')],
		{ stdio: 'inherit' });
	console.log('2a) partial prefix  ->  the first frame still decodes  OK');

	// ...but decoding the prefix stops short of the declared timeline.
	// (ffmpeg may exit non-zero on the missing tail — capture either way;
	// the "frame=" progress stats land on stderr.)
	const dec = spawnSync('ffmpeg', ['-i', prefix, '-f', 'null', '-'], { encoding: 'utf8' });
	const out = `${dec.stdout || ''}${dec.stderr || ''}`;
	const m = out.match(/frame=\s*(\d+)/g) || [];
	const decoded = m.length ? Number(m[m.length - 1].replace(/\D/g, '')) : 0;
	console.log(`2b) partial prefix  ->  decodes ${decoded} of ${declared} declared frames  OK`);
	assert(decoded > 0, 'some frames decoded from the prefix');
	assert(decoded < declared, 'the rest of the timeline is really missing');
}

/* ================= 3) totally corrupted: unplayable, pipeline graceful ================= */
{
	// The asset is genuinely unplayable (broken header / frames):
	// ffmpeg cannot even open it.
	let unplayable = false;
	try {
		execFileSync('ffmpeg', ['-v', 'error', '-i', BROKEN_PATH,
			'-frames:v', '1', join(dir, 'broken-frame.png')], { stdio: 'pipe' });
	} catch {
		unplayable = true;
	}
	assert(unplayable, 'test-totalcorrupted.mp4 really does not play');

	// ...yet the background pipeline must degrade gracefully: it does not
	// throw or hang, and the head bytes come back intact (the popup then
	// simply cannot decode a thumbnail and reports that — no crash).
	const src = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
	const noop = () => { };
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
		let pos = 0;
		return {
			ok: status < 400,
			status,
			headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
			body: { getReader: () => ({
				read: async () => { if (pos >= body.length) return { done: true }; const v = body.subarray(pos); pos += v.length; return { value: new Uint8Array(v), done: false }; },
				cancel: async () => { },
			}) },
		};
	};
	const sandbox = {
		console,
		btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
		atob: (b) => Buffer.from(b, 'base64').toString('binary'),
		URL: { createObjectURL: () => 'blob:x', revokeObjectURL: noop },
		Blob: class { },
		fetch: makeFakeFetch(BROKEN),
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

	const res = await sandbox.fetchThumbnailPrefix('http://x/broken.mp4', 1024 * 1024, 512);
	assert(res.ok, 'the pipeline degrades gracefully (no throw)');
	const out = Buffer.from(res.data);
	assert.strictEqual(out.length, BROKEN.length, 'serves the whole file');
	assert(out.subarray(0, 1024).equals(BROKEN.subarray(0, 1024)), 'head bytes intact');
	console.log('3) total corrupted  ->  unplayable file, graceful pipeline  OK');
}

console.log('\nreal-file splice tests passed (tools/assets)');
