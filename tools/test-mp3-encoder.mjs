/* Test the vendored lamejs MP3 encoder end-to-end with the REAL audio
   track of tools/assets/test-withaudio.mp4 (extracted to 16-bit PCM by
   ffmpeg): feed it in 1152-sample Int16 blocks the same way
   background.js's encodeMp3() does and check the output is non-empty,
   a plausible CBR size, starts with the MPEG frame sync, and decodes
   back to ~the same amount of audio. A broken encoder (wrong ctor args,
   empty blocks) is exactly the failure this guards against.
   Also guards the asset pair the audio tests rely on: the with-audio
   video's moov declares an audio track, the silent one's does not.
   Prereqs: ffmpeg on PATH. Run: node tools/test-mp3-encoder.mjs */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert';

const LAME = readFileSync(new URL('../vendor/lame.min.js', import.meta.url), 'utf8');

const sandbox = { console };
vm.createContext(sandbox); // the context brings its own typed arrays + Math
vm.runInContext(LAME, sandbox, { filename: 'lame.min.js' });

assert(sandbox.lamejs, 'the vendor file creates the lamejs global');
const Cls = sandbox.lamejs.Mp3Encoder;
assert.strictEqual(typeof Cls, 'function', 'Mp3Encoder is exposed');

/* ---------- the assets carry the audio tracks the tests rely on ---------- */
/** Does this MP4's moov box declare an audio track (an 'mp4a' sample
    entry)? The same structural fact Web Audio's decodeAudioData() uses
    to accept or reject a file. */
function moovHasAudioTrack(bytes) {
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 0;
	while (off + 8 <= buf.length) {
		const size = buf.readUInt32BE(off);
		if (size < 8) return false;
		const type = buf.toString('ascii', off + 4, off + 8);
		if (type === 'moov') return buf.subarray(off + 8, Math.min(off + size, buf.length)).includes('mp4a');
		off += size;
	}
	return false;
}
{
	const withAudio = readFileSync(new URL('./assets/test-withaudio.mp4', import.meta.url));
	const silent = readFileSync(new URL('./assets/test-silent.mp4', import.meta.url));
	assert(moovHasAudioTrack(withAudio), 'test-withaudio.mp4 declares an audio track');
	assert(!moovHasAudioTrack(silent), 'test-silent.mp4 has NO audio track');
	console.log('assets  ->  withaudio has an audio track, silent has none  OK');
}

/* ---------- extract ~2 s of the REAL audio track as 16-bit PCM ---------- */
const dir = mkdtempSync(join(tmpdir(), 'vid-dl-mp3-'));
const pcmFile = join(dir, 'pcm.raw');
execFileSync('ffmpeg', ['-v', 'error', '-y',
	'-i', fileURLToPath(new URL('./assets/test-withaudio.mp4', import.meta.url)),
	'-vn', '-t', '2', '-ar', '44100', '-ac', '2', '-f', 's16le', pcmFile], { stdio: 'inherit' });
const RAW = readFileSync(pcmFile);
const SR = 44100;
const BLOCK = 1152;
const frames = RAW.length / 4; // interleaved stereo 16-bit
assert(frames > SR, `a real chunk of audio was extracted (${frames} frames)`);

/* The real track is audible (not a silent extraction). */
let nonZero = 0;
for (let i = 0; i < RAW.length; i += 2) {
	if (RAW.readInt16LE(i) !== 0) nonZero++;
}
assert(nonZero > RAW.length / 4, 'the extracted audio is not silent');

/* Split the interleaved PCM the way encodeMp3() feeds the encoder:
   Int16 channel blocks, 1152 samples per encodeBuffer() call, then
   flush() — the last block is SHORT (a real sample count is not a
   multiple of 1152), which must work too. */
const L = new Int16Array(frames);
const R = new Int16Array(frames);
for (let i = 0; i < frames; i++) {
	L[i] = RAW.readInt16LE(i * 4);
	R[i] = RAW.readInt16LE(i * 4 + 2);
}
assert(frames % BLOCK !== 0, 'the sample count is not a multiple of 1152 (short final block)');

const enc = new Cls(2, SR, 192);
const blocks = [];
for (let off = 0; off < frames; off += BLOCK) {
	const b = enc.encodeBuffer(L.subarray(off, off + BLOCK), R.subarray(off, off + BLOCK));
	if (b && b.length) blocks.push(b); // the first block may be empty
}
const tail = enc.flush();
if (tail && tail.length) blocks.push(tail);

const total = blocks.reduce((n, b) => n + b.length, 0);
assert(total > 0, 'the encoder produced output');
/* 2 s @ 192 kbps CBR is ~48 kB of frames; anything under a few kB means
   the encoder is misconfigured (e.g. bitrate passed as bps). */
assert(total > 8000, `plausible size for ~2 s @ 192 kbps (got ${total})`);
assert(total < 150000, `not wildly over-sized (got ${total})`);

/* First byte of the first block: MPEG frame sync 0xFF, then the
   frame-start bits 111 in the second byte. */
const first = new Uint8Array(blocks[0].buffer, blocks[0].byteOffset, blocks[0].length);
assert.strictEqual(first[0], 0xFF, 'first byte is the MPEG sync (0xFF)');
assert.strictEqual((first[1] >> 3) & 0x7, 0x7, 'frame-start bits set');

/* Round trip: the MP3 decodes back to roughly the same amount of audio. */
const mp3File = join(dir, 'out.mp3');
const mp3Bytes = new Uint8Array(total);
let mp3Off = 0;
for (const b of blocks) {
	mp3Bytes.set(new Uint8Array(b.buffer, b.byteOffset, b.length), mp3Off);
	mp3Off += b.length;
}
writeFileSync(mp3File, Buffer.from(mp3Bytes));
const decFile = join(dir, 'decoded.raw');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', mp3File,
	'-f', 's16le', '-ar', String(SR), '-ac', '2', decFile], { stdio: 'inherit' });
const decoded = readFileSync(decFile).length / 4;
assert(decoded >= frames * 0.7, `the MP3 decodes back to ~${frames} frames (got ${decoded})`);
assert(decoded <= frames * 1.6, `no runaway padding (got ${decoded})`);

console.log(`encoded ${total} bytes from ${frames} real samples @ ${SR} Hz, 192 kbps  OK`);
console.log('\nall mp3-encoder tests passed (real audio from tools/assets)');
