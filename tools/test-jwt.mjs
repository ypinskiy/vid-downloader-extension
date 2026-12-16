/* Unit tests — shared/jwt.js (the JWT admission-token detector).
   Standalone Node script, no dependencies, no browser: loads the classic
   script into this realm with vm.runInThisContext and exercises detection,
   timing and the token swap against synthesized JWTs (including the real
   thotsauce.ai token shape: a base64url payload with iat/exp in the URL
   path). Run directly:  node tools/test-jwt.mjs
   Exit code 0 = all passed, 1 = at least one failure. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../shared/jwt.js', import.meta.url);
vm.runInThisContext(readFileSync(SRC, 'utf8'), { filename: 'shared/jwt.js' });
const J = globalThis.PageVideoDlJwt;

let pass = 0, fail = 0;
function ok(cond, label) {
	if (cond) { pass++; console.log('ok   ' + label); }
	else { fail++; console.log('FAIL ' + label); }
}
function eq(actual, expected, label) {
	ok(actual === expected, label + `  (got ${actual}, want ${expected})`);
}

/* ---------------- JWT builders ---------------- */
function b64url(text) {
	// base64url-encode a UTF-8 string (no padding), the way a JWT payload is.
	const bytes = new TextEncoder().encode(text);
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function makeJwt(payload) {
	const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
	const body = b64url(JSON.stringify(payload));
	const sig = b64url('signature-bytes-for-test');
	return `${header}.${body}.${sig}`;
}

/* The real thotsauce.ai token shape (decoded from a field report):
   payload = { admission_id, admission_epoch, aud, iat, exp, mode, members, audio_index, renditions }
   exp - iat = 300 exactly. The token sits in the URL PATH as
   /v1/g/current.<payload-part>.<sig-part>/play/master.m3u8 — note the
   "current." prefix is a literal, and the JWT's own dots split the segment. */
const ADMISSION = {
	admission_id: '4c60ddce-2c0a-4d73-99f4-a649d2b2b2f3',
	admission_epoch: 'e686e40807a486286ba0d2b94923a1a1',
	aud: 'site1-eu-worker-1',
	iat: 1796668700,
	exp: 1796669000,
	mode: 'standalone',
	members: [{ video_id: 'Bp1EPNvAehGAALmjeM6gJw', generation_id: 'cede7cc9', assets_version: '1.1', start_seconds: 0 }],
	audio_index: -1,
	renditions: ['h264_low'],
};
const TOKEN = makeJwt(ADMISSION);
const MANIFEST_URL = `https://stream-eu-1.site1.thotsauce.ai/v1/g/current.${TOKEN}/play/master.m3u8`;

/* ---------------- detection ---------------- */
ok(!!J, 'module attaches PageVideoDlJwt');

const found = J.findTokenInUrl(MANIFEST_URL);
ok(!!found, 'finds a token embedded in the URL path');
eq(found && found.exp, 1796669000, 'reads the exp claim');
eq(found && found.iat, 1796668700, 'reads the iat claim');
ok(found && found.payload && found.payload.aud === 'site1-eu-worker-1', 'reads a custom claim (aud)');
eq(found && found.token.length > 0, true, 'exposes the raw token segment');

/* The token is found even though it sits inside a larger path segment
   ("current.<jwt>") — the detector must not be fooled by the literal
   "current." prefix or the JWT's own dots. */
ok(found && found.token.indexOf(TOKEN) !== -1 || (found && TOKEN.indexOf(found.token) !== -1), 'the found token relates to the real one');

/* extractJwt pulls the JWT (header.payload.signature) out of a segment
   that carries a literal prefix, so a swap preserves the prefix. */
eq(J.extractJwt('current.' + TOKEN), TOKEN, 'extractJwt strips the literal prefix and returns the bare JWT');
eq(J.extractJwt(TOKEN), TOKEN, 'extractJwt on a bare JWT returns it unchanged');
eq(J.extractJwt('plain'), null, 'extractJwt on a non-JWT segment returns null');

/* ---------------- timing ---------------- */
const timing = J.tokenTiming(MANIFEST_URL, 1796668700 * 1000);
ok(!!timing, 'tokenTiming returns info for a tokenized URL');
eq(timing && timing.lifetimeSec, 300, 'lifetime = exp - iat = 300 s');
eq(timing && timing.remainingSec, 300, 'remaining = 300 s at iat');

const expired = J.tokenTiming(MANIFEST_URL, (1796669000 + 60) * 1000);
ok(expired && expired.remainingSec < 0, 'remaining is negative once expired');

eq(J.tokenTiming('https://example.com/plain/video.mp4', 0), null, 'a plain URL has no token');
eq(J.tokenTiming('', 0), null, 'an empty URL has no token');
eq(J.tokenTiming(null, 0), null, 'a null URL has no token');

/* ---------------- swap ---------------- */
const FRESH_PAYLOAD = Object.assign({}, ADMISSION, { iat: 1796669100, exp: 1796669400 });
const FRESH_TOKEN = makeJwt(FRESH_PAYLOAD);
const swapped = J.swapTokenInUrl(MANIFEST_URL, FRESH_TOKEN);
ok(swapped !== MANIFEST_URL, 'swapTokenInUrl changes the URL');
ok(swapped.indexOf(FRESH_TOKEN) !== -1, 'the swapped URL carries the fresh token');
ok(swapped.indexOf(TOKEN) === -1, 'the swapped URL no longer carries the old token');
ok(swapped.startsWith('https://stream-eu-1.site1.thotsauce.ai/v1/g/current.'), 'the swap preserves the URL shape (scheme+host+prefix)');
ok(swapped.endsWith('/play/master.m3u8'), 'the swap preserves the suffix');

/* Swapping into a URL with no token is a no-op (returns the original). */
eq(J.swapTokenInUrl('https://example.com/plain/video.mp4', FRESH_TOKEN), 'https://example.com/plain/video.mp4', 'swap on a plain URL is a no-op');

/* A swapped URL still detects its (fresh) token, with the new timing. */
const swappedTiming = J.tokenTiming(swapped, FRESH_PAYLOAD.iat * 1000);
ok(swappedTiming && swappedTiming.lifetimeSec === 300, 'the swapped URL\'s fresh token has the same 300 s lifetime');
eq(swappedTiming && swappedTiming.exp, 1796669400, 'the swapped URL reports the fresh exp');

/* ---------------- query-string tokens ---------------- */
const queryUrl = `https://cdn.example.com/play/master.m3u8?token=${encodeURIComponent(TOKEN)}&bitrate=800`;
const qFound = J.findTokenInUrl(queryUrl);
ok(!!qFound, 'finds a token in the query string');
eq(qFound && qFound.exp, 1796669000, 'reads exp from a query token');
const qSwapped = J.swapTokenInUrl(queryUrl, FRESH_TOKEN);
ok(qSwapped.indexOf(FRESH_TOKEN) !== -1 && qSwapped.indexOf(TOKEN) === -1, 'swap works on a query token');

/* ---------------- robustness ---------------- */
/* A URL that merely LOOKS like it has a token (random base64 that is not
   JSON, or JSON without exp) must NOT be treated as an admission token. */
eq(J.findTokenInUrl('https://x.example.com/abcdefg/video.mp4'), null, 'a random base64-ish path segment is not a token');
const noExp = makeJwt({ iat: 1, foo: 'bar' }); // no exp claim
eq(J.findTokenInUrl(`https://x.example.com/${noExp}/v.mp4`), null, 'a JWT without an exp claim is not an admission token');

/* Malformed input never throws. */
let threw = false;
try { J.findTokenInUrl('::::not a url::::'); } catch { threw = true; }
ok(!threw, 'findTokenInUrl does not throw on a malformed URL');
threw = false;
try { J.swapTokenInUrl(undefined, undefined); } catch { threw = true; }
ok(!threw, 'swapTokenInUrl does not throw on undefined input');

/* A token whose payload has non-ASCII claims survives the round trip
   (TextDecoder path). */
const uniPayload = { exp: 1796669000, iat: 1796668700, title: 'Ünïcödé 日本語 🎬' };
const uniToken = makeJwt(uniPayload);
const uniUrl = `https://x.example.com/v1/g/current.${uniToken}/play/master.m3u8`;
const uniFound = J.findTokenInUrl(uniUrl);
ok(!!uniFound, 'a token with non-ASCII claims is detected');
eq(uniFound && uniFound.payload.title, 'Ünïcödé 日本語 🎬', 'non-ASCII claims decode correctly');

/* ---------------- admission identity ---------------- */
/* The identity is the CROSS-SHAPE family link: the claims that stay the same
   across rotations of one stream's admission (admission_epoch + the video id —
   the field payload nests it in members[0]), while admission_id /
   admission_stream / iat / exp rotate with every re-admit. The family key
   (per URL shape) cannot link a rendition segment URL to the manifest family;
   the identity does. */
const ROTATED = Object.assign({}, ADMISSION, {
	admission_id: 'ffffffff-2c0a-4d73-99f4-a649d2b2b2f3', // rotates per admission
	iat: 1796669000,
	exp: 1796669300,
});
const ROTATED_TOKEN = makeJwt(ROTATED);
const RENDITION_URL_OLD = `https://stream-eu-1.site1.thotsauce.ai/v1/g/current.${TOKEN}/media/renditions/h264-standard/segment663.m4s`;
const RENDITION_URL_NEW = `https://stream-eu-1.site1.thotsauce.ai/v1/g/current.${ROTATED_TOKEN}/media/renditions/h264-standard/segment664.m4s`;

const idOld = J.admissionIdentity(MANIFEST_URL);
const idRendOld = J.admissionIdentity(RENDITION_URL_OLD);
const idRendNew = J.admissionIdentity(RENDITION_URL_NEW);
ok(!!idOld, 'admissionIdentity derives an identity from the real (nested members) shape');
eq(idRendOld, idOld, 'a rendition URL shares the manifest identity (same admission, different shape)');
eq(idRendNew, idOld, 'a ROTATED token on a rendition URL still shares the identity');
// The family keys must DIFFER (per URL shape) — that is exactly why the
// identity link is needed.
ok(J.tokenFamilyKey(RENDITION_URL_OLD) !== J.tokenFamilyKey(MANIFEST_URL), 'rendition and manifest family keys differ (shape-scoped)');

// Top-level video_id also works (a simpler payload shape).
const flatPayload = { admission_epoch: 'ep1', video_id: 'vid1', aud: 'a', iat: 1, exp: 301 };
const flatUrl = `https://x.example.com/v1/g/current.${makeJwt(flatPayload)}/play/master.m3u8`;
eq(J.admissionIdentity(flatUrl), 'ep1|vid1', 'admissionIdentity prefers top-level video_id');
// The aud fallback when there is no admission_epoch.
const audPayload = { aud: 'worker-9', video_id: 'vid2', iat: 1, exp: 301 };
const audUrl = `https://x.example.com/v1/g/current.${makeJwt(audPayload)}/m3u8`;
eq(J.admissionIdentity(audUrl), 'worker-9|vid2', 'admissionIdentity falls back to aud+video_id');
// No stable claims -> null (no cross-shape matching attempted).
eq(J.admissionIdentity(`https://x.example.com/v1/g/current.${makeJwt({ iat: 1, exp: 301 })}/v.mp4`), null, 'admissionIdentity is null without stable claims');
eq(J.admissionIdentity('https://x.example.com/plain.mp4'), null, 'admissionIdentity is null on a tokenless URL');
let threwId = false;
try { J.admissionIdentity(undefined); } catch { threwId = true; }
ok(!threwId, 'admissionIdentity does not throw on undefined input');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);