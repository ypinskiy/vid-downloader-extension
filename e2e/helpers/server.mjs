/* Local test media server.
   - Serves the generated assets with full Range support.
   - /flaky?file=NAME — fails (socket destroy) while the shared counter file
     says so; once the counter is exhausted it serves the file. The counter
     lives in a JSON file so the test process (a different process than this
     server) can arm it and later assert how many attempts were consumed.
   - /slow?file=NAME&chunk=N&delay=MS — serves the file in N-byte chunks
     with a delay between them (pause/resume / cancel window).
   - /cd?file=NAME — serves the file under a FORCED server name
     (Content-Disposition: attachment; filename="server-forced-name.mp4").
   - /gated/<path> — HOTLINK GATE: serves the file under assets/gated/
     only when the request's Referer comes from THIS server's host (the
     page's own requests pass; an extension-context fetch with no page
     Referer gets a 403 — the "plays fine, downloads 403" field case).
   - /gatedhdr/<path> — HEADER GATE: serves assets/gatedhdr/ only when
     the request carries x-stream-token: test-token (the player's own
     fetches pass; plain page/worker fetches get a 403 — the case where
     NO re-fetch can work and only the captured bytes can).
     Both log every hit ({ p, ref, tok, status }) to the shared state
     file so tests can assert WHICH identity made each request.
   - /denied — always 403. /gone — always 404.
   - /expire?file=NAME&after=N — serves the file while the shared counter
     file's expireRemaining > 0, decrementing it on each FULL GET (a real
     download attempt; HEAD/Range probes are served and do not draw on the
     budget). Once exhausted it returns 403 — the "short-lived admission
     token expired mid-download" case: a download that outlives the token
     gets a partial file, not a total loss. The counter lives in the same
     shared state file as /flaky so the test process can arm it.
   - /tokenadmit/{admit,master.m3u8,init,seg/N} — the thotsauce case as a
     fixture: /admit mints a fake JWT with a short `exp`; the manifest,
     the fMP4 init (#EXT-X-MAP) and the segments are ALL gated on one `tk`
     token (the family's shape — one token authenticates the whole URL
     family). The tokenadmit.html player re-admits on a timer and
     re-fetches the manifest URL with the fresh tk. Every gated request is
     checked at ARRIVAL and 403s are counted to the shared state file
     (admit403 / admit403Log) so a test can prove the token really
     EXPIRED mid-stream.
   - /status — JSON of the last observed counter file. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
	'.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.ts': 'video/mp2t',
	'.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml',
	'.vtt': 'text/vtt', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
	'.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
	'.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
	'.js': 'text/javascript', '.css': 'text/css', '.txt': 'text/plain',
};

function typeFor(file) { return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'; }

/** Serve a file with full Range support; `extraHeaders` (e.g. a forced
    Content-Disposition) are added to both the 200 and 206 responses. */
function serveFile(req, res, file, extraHeaders = {}, opts = {}) {
	// opts.noCors: send NO Access-Control-Allow-Origin — the /gatednoacao/
	// gate (the erome field case: the CDN sends no ACAO, so a page-context
	// fetch is CORS-blocked no matter the credentials mode). Every other
	// endpoint keeps the wildcard ACAO.
	const acao = opts.noCors ? {} : { 'Access-Control-Allow-Origin': '*' };
	const data = fs.readFileSync(file);
	const type = typeFor(file);
	const range = req.headers.range;
	if (range) {
		const m = /bytes=(\d*)-(\d*)/.exec(range);
		let start = m && m[1] ? Number(m[1]) : 0;
		let end = m && m[2] ? Number(m[2]) : data.length - 1;
		if (m && !m[1] && m[2]) { start = Math.max(0, data.length - Number(m[2])); end = data.length - 1; } // suffix
		if (start >= data.length) {
			res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
			return res.end();
		}
		end = Math.min(end, data.length - 1);
		res.writeHead(206, {
			...acao,
			'Content-Type': type,
			'Content-Range': `bytes ${start}-${end}/${data.length}`,
			'Content-Length': end - start + 1,
			'Accept-Ranges': 'bytes',
			...extraHeaders,
		});
		return res.end(data.subarray(start, end + 1));
	}
	res.writeHead(200, {
		...acao,
		'Content-Type': type,
		'Content-Length': data.length,
		'Accept-Ranges': 'bytes',
		...extraHeaders,
	});
	res.end(data);
}

/** Append one hit to the shared state file's gatedLog (capped), the
    same shared-file pattern /denied and /flaky use. */
function logGateHit(stateFile, entry) {
	try {
		let st = {};
		if (fs.existsSync(stateFile)) st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
		if (!Array.isArray(st.gatedLog)) st.gatedLog = [];
		st.gatedLog.push(entry);
		if (st.gatedLog.length > 40) st.gatedLog = st.gatedLog.slice(-40);
		fs.writeFileSync(stateFile, JSON.stringify(st));
	} catch { /* a log failure must never break a request */ }
}

/* ---------- token-admission JWT fixtures ----------
   The /tokenadmit/* endpoints mint a FAKE admission JWT whose payload
   carries a short `exp` (seconds since the epoch). The token is not
   cryptographically signed (the fixture never verifies a signature — it
   only checks `exp`), but it is shaped like a real JWT so the extension's
   detector sees the same structure it sees on the real site: three
   dot-separated base64url parts, the payload decoding to JSON with a
   numeric `exp`. Each part is >= 8 base64url characters, which is the
   minimum the detector's payload scan tolerates. */

/** Mint a fake admission JWT valid for `ttlSec` seconds. Returns a
    three-part base64url string with `exp` = now + ttl. */
function mintAdmissionToken(ttlSec) {
	const now = Math.floor(Date.now() / 1000);
	const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
	const header = b64url({ alg: 'none', typ: 'JWT' });
	// The STABLE identity claims on every minted token (the field shape:
	// admission_epoch + the video id nested in members) — the cross-shape
	// family matching and the admission ledger key on these. They stay the
	// SAME across rotations; only iat/exp change.
	const payload = b64url({
		iat: now,
		exp: now + Math.max(1, ttlSec | 0),
		admission_epoch: 'e2e-admission-epoch',
		members: [{ video_id: 'e2e-admission-video' }],
	});
	// A dummy signature part: >= 8 base64url chars so the detector's
	// three-part shape check passes (it never verifies the signature).
	return `${header}.${payload}.c2lnbmF0dXJlLXRlc3Q`;
}

/** True when `tk` is a well-formed admission JWT whose `exp` is still in
    the future. Garbage (wrong part count, unparseable payload, no numeric
    exp) is false — a malformed token is refused like an expired one. */
function admissionTokenValid(tk) {
	if (typeof tk !== 'string') return false;
	const parts = tk.split('.');
	if (parts.length !== 3) return false;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
		return typeof payload.exp === 'number' && payload.exp > Date.now() / 1000;
	} catch {
		return false;
	}
}

/** Count one hit on the RENDITION-shaped re-admit endpoint (/tokenadmit/rend/
    <n>): a test asserts the observations really came from a URL shape OTHER
    than the manifest's (the field case: the player rotates tokens on
    rendition URLs and never re-fetches the master playlist). */
function noteRendHit(stateFile) {
	try {
		let st = {};
		if (fs.existsSync(stateFile)) st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
		st.rendHits = (st.rendHits || 0) + 1;
		fs.writeFileSync(stateFile, JSON.stringify(st));
	} catch { /* a log failure must never break a request */ }
}

/** Count one token-gated 403 under /tokenadmit/* in the shared state file
    (admit403 = count, admit403Log = capped entries), the same read-merge-
    write pattern /denied uses. `kind` is manifest / init / seg so a test
    can prove the token actually EXPIRED mid-stream (a 403 on a segment
    fetch after bytes had already arrived), not just on the first probe. */
function logAdmit403(stateFile, kind) {
	try {
		let st = { admit403: 0, admit403Log: [] };
		if (fs.existsSync(stateFile)) st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
		if (!Array.isArray(st.admit403Log)) st.admit403Log = [];
		st.admit403 = (st.admit403 || 0) + 1;
		st.admit403Log.push({ kind, at: Date.now() });
		if (st.admit403Log.length > 40) st.admit403Log = st.admit403Log.slice(-40);
		fs.writeFileSync(stateFile, JSON.stringify(st));
	} catch { /* a log failure must never break a request */ }
}

/** The per-request fetch delay (ms) for the /tokenadmit/ init + segment
    endpoints: a slow stream so a download genuinely outlives the ~10 s
    token and the expiry lands mid-transfer. The walk is N segments x this
    delay; with the fixture page's ~14 s re-admit cadence that yields 2-3
    pause/resume cycles per download. */
const ADMIT_DELAY_MS = 1500;

/** Serve assets/<dir>/<rel> through an access gate: `allowed(req)` is
    true for the page's own identity (its Referer / a custom header),
    false for a bare extension-context fetch. A refused request is a 403
    (the field case the extension must survive); an allowed one gets
    full Range support like every other file. Every hit is logged so a
    test can assert which identity made which request. */
function gatedHandler(req, res, assetsDir, stateFile, dir, allowed) {
	const rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname
		.replace(new RegExp(`^/${dir}/?`), ''));
	const file = path.resolve(assetsDir, dir, rel);
	const entry = (status) => ({
		d: dir,
		p: `/${dir}/${rel}`,
		ref: !!req.headers.referer,
		tok: req.headers['x-stream-token'] === 'test-token',
		status,
	});
	if (!fs.existsSync(file)) {
		logGateHit(stateFile, entry(404));
		res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
		return res.end('Not Found');
	}
	if (!allowed(req)) {
		logGateHit(stateFile, entry(403));
		res.writeHead(403, { 'Access-Control-Allow-Origin': '*' });
		return res.end('Forbidden');
	}
	logGateHit(stateFile, entry(req.headers.range ? 206 : 200));
	return serveFile(req, res, file);
}

/** @param {{ assetsDir: string, stateFile: string, port?: number }} opts
    @returns {Promise<{ server, port, url, close(): Promise<void> }>} */
export function startServer({ assetsDir, stateFile, port = 0 }) {
	const server = http.createServer((req, res) => {
		const u = new URL(req.url, 'http://localhost');
		const host = u.host;
		const send = (code, body, headers = {}) => {
			res.writeHead(code, { 'Access-Control-Allow-Origin': '*', ...headers });
			res.end(body);
		};
		try {
			if (u.pathname === '/status') {
				const raw = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '{}';
				return send(200, raw, { 'Content-Type': 'application/json' });
			}
			if (u.pathname === '/denied') {
				// Count every hit (the test asserts a 403 gets the strategy
				// chain's share of attempts — never a retry) and log each
				// request so the breakdown is visible in /status.
				let st = { deniedHits: 0, deniedLog: [] };
				try { if (fs.existsSync(stateFile)) st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { }
				if (!Array.isArray(st.deniedLog)) st.deniedLog = [];
				st.deniedHits = (st.deniedHits || 0) + 1;
				st.deniedLog.push({ m: req.method, range: !!req.headers.range, ua: String(req.headers['user-agent'] || '').slice(-40) });
				if (st.deniedLog.length > 30) st.deniedLog = st.deniedLog.slice(-30);
				fs.writeFileSync(stateFile, JSON.stringify(st));
				return send(403, 'Forbidden', { 'Content-Type': 'text/plain' });
			}
			if (u.pathname === '/gone') return send(404, 'Not Found', { 'Content-Type': 'text/plain' });

			// CLOUDFLARE INTERACTIVE CHALLENGE: answers the way Cloudflare's
			// "Just a moment..." gate does — a 403 carrying cf-mitigated:
			// challenge plus the interstitial body. No request-shaping can
			// pass it (a fetch() cannot execute the challenge's JavaScript),
			// so the download must settle with the plain-language
			// ERR_CLOUDFLARE_CHALLENGE message instead of a cryptic
			// "HTTP 403" (36-cloudflare-challenge). Hits are logged under
			// d='cloudflare' like the other gates.
			if (u.pathname.startsWith('/cloudflare/')) {
				logGateHit(stateFile, {
					d: 'cloudflare',
					p: u.pathname,
					ref: !!req.headers.referer,
					tok: false,
					status: 403,
				});
				res.writeHead(403, {
					'Access-Control-Allow-Origin': '*',
					'Content-Type': 'text/html; charset=UTF-8',
					'server': 'cloudflare',
					'cf-ray': '8f3a1c2d4e5f6070-DUB',
					'cf-mitigated': 'challenge',
				});
				return res.end('<!doctype html><html><head><title>Just a moment...</title></head>'
					+ '<body><h1>www.example.com</h1><p>Checking your browser before accessing this site...</p></body></html>');
			}

			// BUNNY SHIELD INTERACTIVE CHALLENGE: answers the way Bunny Shield's
			// interstitial does — a 403 (server PB-UK1-1312, as in the field
			// log) with the "Establishing a secure connection ..." body naming
			// the /.bunny-shield/ challenge assets and NO cf-mitigated header.
			// Detection must be body-based (41-bunny-shield-challenge). Hits
			// are logged under d='bunny-shield' like the other gates.
			if (u.pathname.startsWith('/bunny-shield/')) {
				logGateHit(stateFile, {
					d: 'bunny-shield',
					p: u.pathname,
					ref: !!req.headers.referer,
					tok: false,
					status: 403,
				});
				res.writeHead(403, {
					'Access-Control-Allow-Origin': '*',
					'Content-Type': 'text/html; charset=UTF-8',
					'server': 'PB-UK1-1312',
				});
				return res.end('<!DOCTYPE html><html><head><title>Establishing a secure connection ...</title>'
					+ '<link href="/.bunny-shield/assets/challenge-styles.css" rel="stylesheet" />'
					+ '<script src="/.bunny-shield/assets/shield-challenge.js"></script></head>'
					+ '<body><p>Establishing a secure connection ...</p></body></html>');
			}

			// Token-admission endpoints (the 26-token-expiry accumulation
			// test): a fake admission JWT minted with a short `exp`, a
			// manifest gated on it, an fMP4 init, and segments that
			// inherit the same token (the family's shape — one token
			// authenticates the whole URL family). The tokenadmit.html
			// player re-admits on a timer and re-fetches the manifest URL
			// with the fresh tk — what the extension's token observation
			// picks up as a refresh. Requests are checked at ARRIVAL (a
			// request that arrives while the token is still valid
			// succeeds even if its response is delayed), so the
			// accumulation pause lands cleanly on the first post-expiry
			// request.
			if (u.pathname === '/tokenadmit/admit') {
				const ttl = Number(u.searchParams.get('ttl') || 10);
				res.writeHead(200, {
					'Content-Type': 'application/json',
					'Access-Control-Allow-Origin': '*',
					'Cache-Control': 'no-store',
				});
				return res.end(JSON.stringify({ token: mintAdmissionToken(ttl) }));
			}
			const admitMatch = u.pathname.match(/^\/tokenadmit\/(master\.m3u8|init|seg\/(\d+)|rend\/(\d+))$/);
			if (admitMatch) {
				const tk = u.searchParams.get('tk') || '';
				// The rendition-shaped endpoint: counted on EVERY hit (the test
				// proves the token observations came from a different URL shape
				// than the manifest's). Served immediately, no walk delay — the
				// page only needs the request OBSERVED by the MAIN-world hook.
				if (admitMatch[3] != null) noteRendHit(stateFile);
				if (!admissionTokenValid(tk)) {
					logAdmit403(stateFile, admitMatch[1] === 'init' ? 'init'
						: (admitMatch[2] != null ? 'seg' : (admitMatch[3] != null ? 'rend' : 'manifest')));
					res.writeHead(403, { 'Access-Control-Allow-Origin': '*' });
					return res.end('Forbidden');
				}
				if (admitMatch[3] != null) {
					const rendFile = path.join(assetsDir, 'tokenadmit', `seg${admitMatch[3]}.m4s`);
					if (!fs.existsSync(rendFile)) {
						res.writeHead(404);
						return res.end('Not Found');
					}
					return serveFile(req, res, rendFile);
				}
				if (admitMatch[1] === 'master.m3u8') {
					// The segment count comes from the generated fixtures
					// on disk (init.mp4 + seg<N>.m4s), not a query param —
					// the fixture is what the test asserts the saved bytes
					// against. The init (#EXT-X-MAP) leads the stream.
					const dir = path.join(assetsDir, 'tokenadmit');
					let segCount = 0;
					try {
						segCount = fs.readdirSync(dir).filter((f) => /^seg\d+\.m4s$/.test(f)).length;
					} catch { /* missing dir: an empty playlist */ }
					const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0',
						`#EXT-X-MAP:URI="/tokenadmit/init?tk=${encodeURIComponent(tk)}"`];
					for (let i = 0; i < segCount; i++) {
						lines.push('#EXTINF:2,');
						lines.push(`/tokenadmit/seg/${i}?tk=${encodeURIComponent(tk)}`);
					}
					lines.push('#EXT-X-ENDLIST', '');
					res.writeHead(200, {
						'Content-Type': 'application/vnd.apple.mpegurl',
						'Access-Control-Allow-Origin': '*',
						'Cache-Control': 'no-store',
					});
					return res.end(lines.join('\n'));
				}
				// The init and the segments are the byte-gated fetches,
				// delayed so the download genuinely outlives the ~10 s
				// token and the expiry lands mid-transfer. The handler is
				// synchronous, so the delay is a scheduled response (the
				// token was already checked at arrival — same pattern as
				// /slow's chunked writes). The client may abort during the
				// delay (a cancel): an unguarded res.end() on a destroyed
				// response would throw inside the timer and take the
				// server down, so the write is guarded.
				const file = path.join(assetsDir, 'tokenadmit',
					admitMatch[1] === 'init' ? 'init.mp4' : `seg${admitMatch[2]}.m4s`);
				if (!fs.existsSync(file)) {
					res.writeHead(404);
					return res.end('Not Found');
				}
				setTimeout(() => {
					if (res.writableEnded || res.destroyed || req.destroyed) return;
					try { serveFile(req, res, file); } catch { /* aborted mid-write */ }
				}, ADMIT_DELAY_MS);
				return;
			}

			if (u.pathname === '/expire') {
				// The "short-lived admission token expired mid-download" case:
				// serve the file while the shared counter says the token is
				// still valid, decrementing on each FULL GET; once exhausted,
				// 403. Only FULL GETs (a real download attempt) draw on the
				// budget — HEAD and Range requests (the popup's size probe,
				// the thumbnail prefix, the player's own requests) are served
				// normally, so the budget maps onto download attempts.
				// The file resolves relative to assetsDir (so ?file=hls/000.ts
				// reaches the HLS fixture's segments); a bare name falls back
				// to assets/media/ like the other endpoints.
				const fileParam = u.searchParams.get('file') || 'video-withaudio.mp4';
				let target;
				if (fileParam.includes('/')) {
					target = path.resolve(assetsDir, fileParam);
					if (!target.startsWith(path.resolve(assetsDir))) target = path.join(assetsDir, 'media', path.basename(fileParam));
				} else {
					target = path.join(assetsDir, 'media', path.basename(fileParam));
				}
				const fullGet = (req.method === 'GET') && !req.headers.range;
				let st = { expireRemaining: 0, expireConsumed: 0 };
				try { if (fs.existsSync(stateFile)) st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { }
				if (fullGet) {
					// A real download attempt: it draws on the "token" budget.
					// While the budget lasts, serve the file; once exhausted,
					// every further full-GET 403s (the token has expired).
					st.expireConsumed = (st.expireConsumed || 0) + 1;
					if (st.expireRemaining > 0) {
						st.expireRemaining--;
						fs.writeFileSync(stateFile, JSON.stringify(st));
						return serveFile(req, res, target);
					}
					fs.writeFileSync(stateFile, JSON.stringify(st));
					return send(403, 'Forbidden', { 'Content-Type': 'text/plain' });
				}
				// HEAD / Range (the popup's size probe, the thumbnail prefix,
				// the player's own requests): served, never draws on the budget.
				return serveFile(req, res, target);
			}

			if (u.pathname === '/flaky') {
				const target = path.join(assetsDir, 'media', path.basename(u.searchParams.get('file') || 'video-withaudio.mp4'));
				// Only FULL GETs (a real download attempt) draw on the
				// budget: HEAD and Range requests (the popup's size probe,
				// thumbnail prefix, the player's own requests) are served
				// normally, so the budget maps 1:1 onto download attempts.
				// Shared counter: { remaining, consumed }.
				const fullGet = (req.method === 'GET') && !req.headers.range;
				let st = { remaining: 0, consumed: 0 };
				try { if (fs.existsSync(stateFile)) st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { }
				if (fullGet && st.remaining > 0) {
					st.remaining--; st.consumed++;
					fs.writeFileSync(stateFile, JSON.stringify(st));
					req.socket.destroy(); // a dropped connection — a transient failure
					return;
				}
				return serveFile(req, res, target);
			}

			if (u.pathname === '/slow') {
				// The file resolves relative to assetsDir when it contains '/'
				// (so ?file=hls/01.ts reaches the HLS fixture's segments — the
				// slow-HLS reopen fixture routes its playlist's segments
				// through this endpoint); a bare name falls back to
				// assets/media/ like the other endpoints.
				const fileParam = u.searchParams.get('file') || 'video-large.mp4';
				let file;
				if (fileParam.includes('/')) {
					file = path.resolve(assetsDir, fileParam);
					if (!file.startsWith(path.resolve(assetsDir))) file = path.join(assetsDir, 'media', path.basename(fileParam));
				} else {
					file = path.join(assetsDir, 'media', path.basename(fileParam));
				}
				const data = fs.readFileSync(file);
				const chunk = Number(u.searchParams.get('chunk') || 256 * 1024);
				const delay = Number(u.searchParams.get('delay') || 20);
				res.writeHead(200, {
					'Access-Control-Allow-Origin': '*',
					'Content-Type': typeFor(file),
					'Content-Length': data.length,
				});
				(async () => {
					for (let i = 0; i < data.length; i += chunk) {
						res.write(data.subarray(i, i + chunk));
						await new Promise((r) => setTimeout(r, delay));
					}
					res.end();
				})();
				return;
			}

			if (u.pathname === '/cd') {
				// Serve a fixture file under a FORCED server name (the
				// Content-Disposition header the extension's filename must
				// beat). Range-capable like the static files: the popup's
				// size probe, the thumbnail prefix fetch and the download
				// itself all go through it.
				const target = path.join(assetsDir, 'media', path.basename(u.searchParams.get('file') || 'video-silent.mp4'));
				if (!fs.existsSync(target)) return send(404, 'Not Found', { 'Content-Type': 'text/plain' });
				return serveFile(req, res, target, {
					'Content-Disposition': 'attachment; filename="server-forced-name.mp4"',
				});
			}

			// HOTLINK GATE: the page's own requests (their Referer names
			// this server's own origin) pass; a bare extension-context
			// fetch has no page Referer and is refused — the "plays fine,
			// downloads 403" case. The extension's page-context fetch
			// must be the one that gets through. The Referer's host is
			// compared to the request's OWN Host header (localhost and
			// 127.0.0.1 are treated as the same loopback origin: the
			// page's origin and the test's base URL may name it either
			// way).
			if (u.pathname.startsWith('/gated/')) {
				return gatedHandler(req, res, assetsDir, stateFile, 'gated',
					(r) => {
						const ref = String(r.headers.referer || '');
						const m = /^https?:\/\/([^\/:?#]+)/.exec(ref);
						if (!m) return false;
						let a = m[1].split(':')[0].toLowerCase();
						let b = String(r.headers.host || '').split(':')[0].toLowerCase();
						const loop = new Set(['localhost', '127.0.0.1', '::1']);
						return (loop.has(a) && loop.has(b)) || (a === b);
					});
			}
			// NO-CORS REFERER GATE: the same Referer hotlink gate as /gated/,
			// but WITHOUT the Access-Control-Allow-Origin header — the field
			// case (erome) verbatim: a page-context fetch is CORS-blocked
			// (the bytes unreadable even though the request itself passes
			// the gate), so ONLY the extension's privileged fetch can read
			// the response — and only when it carries the page's Referer
			// (the temporary-DNR-rule retry). Hits are logged under
			// d='gatednoacao' like the other gates.
			if (u.pathname.startsWith('/gatednoacao/')) {
				const rel = decodeURIComponent(u.pathname.replace(/^\/gatednoacao\/?/, ''));
				const file = path.resolve(assetsDir, 'gatednoacao', rel);
				const entry = (status) => ({
					d: 'gatednoacao',
					p: `/gatednoacao/${rel}`,
					ref: !!req.headers.referer,
					tok: false,
					status,
				});
				// The SAME loopback-equivalence check as /gated/ (the page
				// may name the server localhost or 127.0.0.1).
				const ref = String(req.headers.referer || '');
				const m = /^https?:\/\/([^\/?#]+)/.exec(ref);
				let allowedReq = false;
				if (m) {
					const a = m[1].split(':')[0].toLowerCase();
					const b = String(req.headers.host || '').split(':')[0].toLowerCase();
					const loop = new Set(['localhost', '127.0.0.1', '::1']);
					allowedReq = (loop.has(a) && loop.has(b)) || (a === b);
				}
				if (!fs.existsSync(file)) {
					logGateHit(stateFile, entry(404));
					res.writeHead(404); // NO ACAO — that is the point of this gate
					return res.end('Not Found');
				}
				if (!allowedReq) {
					logGateHit(stateFile, entry(403));
					res.writeHead(403); // NO ACAO
					return res.end('Forbidden');
				}
				logGateHit(stateFile, entry(req.headers.range ? 206 : 200));
				return serveFile(req, res, file, {}, { noCors: true });
			}
			// HEADER GATE: only requests carrying the player's token pass
			// — NO plain re-fetch (page or worker) can work, so a stream
			// row on this gate is downloadable ONLY through the captured
			// bytes the player itself fetched.
			if (u.pathname.startsWith('/gatedhdr/')) {
				return gatedHandler(req, res, assetsDir, stateFile, 'gatedhdr',
					(r) => r.headers['x-stream-token'] === 'test-token');
			}

			if (u.pathname === '/' || u.pathname === '') {
				return send(200, 'ok', { 'Content-Type': 'text/plain' });
			}
			const rel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
			const file = path.resolve(assetsDir, rel);
			if (!file.startsWith(path.resolve(assetsDir))) return send(403, 'Forbidden');
			if (!fs.existsSync(file)) return send(404, 'Not Found');
			return serveFile(req, res, file);
		} catch (e) {
			try { send(500, String((e && e.message) || e)); } catch { }
		}
	});

	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', () => {
			resolve({
				server,
				port: server.address().port,
				url: `http://127.0.0.1:${server.address().port}`,
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}
