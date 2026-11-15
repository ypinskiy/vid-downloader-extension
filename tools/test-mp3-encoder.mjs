/* Test the vendored lamejs MP3 encoder end-to-end (this is what
   background.js's encodeMp3() runs in the service worker): feed it a
   440 Hz tone in 1152-sample Int16 blocks and check the output is
   non-empty, a plausible size for ~1 s at 192 kbps, and starts with
   the MPEG frame sync. A broken encoder (wrong ctor args, empty
   blocks) is exactly the failure this guards against.
   Run: node tools/test-mp3-encoder.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const LAME = readFileSync(new URL('../vendor/lame.min.js', import.meta.url), 'utf8');

const sandbox = { console };
vm.createContext(sandbox); // the context brings its own typed arrays + Math
vm.runInContext(LAME, sandbox, { filename: 'lame.min.js' });

assert(sandbox.lamejs, 'the vendor file creates the lamejs global');
const Cls = sandbox.lamejs.Mp3Encoder;
assert.strictEqual(typeof Cls, 'function', 'Mp3Encoder is exposed');

/* ~1 s of 440 Hz, the same call shape encodeMp3() uses:
   new Mp3Encoder(channels, sampleRate, kbps), then encodeBuffer(L, R)
   per 1152-sample block, then flush(). */
const SR = 44100;
const BLOCK = 1152;
const SAMPLES = SR; // 1 second
const enc = new Cls(2, SR, 192);

const L = new Int16Array(SAMPLES);
const R = new Int16Array(SAMPLES);
for (let i = 0; i < SAMPLES; i++) {
	const v = Math.round(0.5 * Math.sin(2 * Math.PI * 440 * i / SR) * 0x7fff);
	L[i] = v;
	R[i] = v;
}

const blocks = [];
for (let off = 0; off < SAMPLES; off += BLOCK) {
	const b = enc.encodeBuffer(L.subarray(off, off + BLOCK), R.subarray(off, off + BLOCK));
	if (b && b.length) blocks.push(b); // the first block may be empty
}
const tail = enc.flush();
if (tail && tail.length) blocks.push(tail);

const total = blocks.reduce((n, b) => n + b.length, 0);
assert(total > 0, 'the encoder produced output');
/* 1 s @ 192 kbps CBR is ~24 kB of frames; anything under a few kB
   means the encoder is misconfigured (e.g. bitrate passed as bps). */
assert(total > 4000, `plausible size for ~1 s @ 192 kbps (got ${total})`);

/* First byte of the first block: MPEG frame sync 0xFF, then the
   frame-start bits 111 in the second byte. */
const first = new Uint8Array(blocks[0].buffer, blocks[0].byteOffset, blocks[0].length);
assert.strictEqual(first[0], 0xFF, 'first byte is the MPEG sync (0xFF)');
assert.strictEqual((first[1] >> 3) & 0x7, 0x7, 'frame-start bits set');

console.log(`encoded ${total} bytes from ${SAMPLES} samples @ ${SR} Hz, 192 kbps  OK`);
console.log('\nall mp3-encoder tests passed');
