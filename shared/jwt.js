/* Pure JWT (JSON Web Token) detection — no chrome APIs, no DOM, no
   dependencies. Attaches PageVideoDlJwt to globalThis.

   Why this exists: some video sites embed a short-lived admission token
   in the STREAM URL PATH (e.g. /v1/g/current.<jwt>/play/master.m3u8).
   The token is a standard JWT (header.payload.signature, base64url);
   its payload carries `iat` / `exp` claims. When the token expires
   (these are often minutes, not hours), every derived segment fetch
   returns HTTP 403 — a download that outlives the token dies mid-stream.

   This module is the ONE place that knows how to find and read such a
   token, so the three realms that care agree on what a "token" is:
     - the MAIN-world network hook (observes the page re-admitting with a
       fresh token, to refresh an in-flight download);
     - the content script (the page-context segment fetcher);
     - the service worker (keys the token by family and logs its timing,
       so a token-expiry truncation is diagnosable from the console).

   It is deliberately permissive: it scans a URL for ANY base64url segment
   that decodes to a JSON object with a numeric `exp`, rather than assuming
   a fixed URL shape, because the token's position in the path is
   site-specific. Loaded three ways, like the other shared scripts:
   <script>/manifest in the content script, <script> in the MAIN-world
   hook, and importScripts() in the service worker. */
(() => {
	'use strict';
	if (typeof globalThis === 'undefined' || globalThis.PageVideoDlJwt) return;

	/** base64url -> UTF-8 string. base64url uses -/_ instead of +/ and
	    drops the '=' padding; atob needs the standard alphabet and padding.
	    The decoded bytes are UTF-8 (a JWT payload is JSON), so the raw
	    atob "binary string" is re-decoded through TextDecoder to survive
	    non-ASCII claims. Returns null on anything that is not valid. */
	function b64urlToText(segment) {
		try {
			let s = String(segment).replace(/-/g, '+').replace(/_/g, '/');
			while (s.length % 4) s += '=';
			const bin = (typeof atob === 'function') ? atob(s) : '';
			if (!bin) return null;
			if (typeof TextDecoder === 'function') {
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				return new TextDecoder().decode(bytes);
			}
			return bin;
		} catch { return null; }
	}

	/** Try to read a JWT payload object from one base64url segment. A JWT
	    is header.payload.signature (dot-separated); the payload is the part
	    that decodes to JSON. We try EVERY dot-separated part (and the whole
	    segment) and return the first that decodes to a JSON object — the
	    payload is not at a fixed index here, because the token can sit inside
	    a larger path segment (e.g. "current.<jwt>") that adds its own
	    dot-separated prefix part. Returns the payload object, or null. */
	function decodeJwtPayload(segment) {
		const str = String(segment == null ? '' : segment);
		if (!str) return null;
		const candidates = str.split('.');
		// Try each part (whole segment last, as a fallback for a token that
		// is not dot-separated). Prefer a part that decodes to JSON with a
		// numeric exp; otherwise the first part that decodes to any JSON.
		let firstJson = null;
		for (const part of candidates) {
			if (!part || part.length < 8) continue;
			const text = b64urlToText(part);
			if (!text) continue;
			try {
				const obj = JSON.parse(text);
				if (obj && typeof obj === 'object') {
					if (isAdmissionPayload(obj)) return obj;
					if (!firstJson) firstJson = obj;
				}
			} catch { /* not JSON — try the next part */ }
		}
		if (!firstJson) {
			// Last resort: the whole segment as one base64url blob.
			const text = b64urlToText(str);
			if (text) {
				try {
					const obj = JSON.parse(text);
					if (obj && typeof obj === 'object') return obj;
				} catch { /* not JSON */ }
			}
		}
		return firstJson;
	}

	/** Does this decoded payload look like an admission/admission-style JWT?
	    The signal we care about is a numeric `exp` (optionally `iat`): that is
	    what tells us the token will expire, and when. */
	function isAdmissionPayload(obj) {
		return !!(obj && typeof obj === 'object' && typeof obj.exp === 'number');
	}

	/** Is this dot-separated part plausibly a base64url JWT piece? The
	    charset check plus a length floor (a real JWT part is never a short
	    literal like "current") keeps a literal route prefix OUT of the token,
	    so swapping preserves it. */
	function isB64UrlPart(part) {
		return typeof part === 'string' && part.length >= 8 && /^[A-Za-z0-9_-]+$/.test(part);
	}

	/** Extract the JWT (the contiguous run of base64url parts that carries the
	    admission payload) from a path segment or query value that may also hold
	    a literal prefix/suffix (e.g. "current.<jwt>"). Returns the JWT string
	    (header.payload.signature, dot-joined) or null when no admission
	    payload is present. The literal prefix is NOT part of the token, so a
	    swap of this token preserves it. */
	function extractJwt(container) {
		const parts = String(container == null ? '' : container).split('.');
		let payloadIdx = -1;
		for (let i = 0; i < parts.length; i++) {
			if (!isB64UrlPart(parts[i])) continue;
			const text = b64urlToText(parts[i]);
			if (!text) continue;
			try {
				const obj = JSON.parse(text);
				if (isAdmissionPayload(obj)) { payloadIdx = i; break; }
			} catch { /* not JSON */ }
		}
		if (payloadIdx === -1) return null;
		// Walk outward through the contiguous base64url run around the payload.
		let start = payloadIdx, end = payloadIdx;
		while (start - 1 >= 0 && isB64UrlPart(parts[start - 1])) start--;
		while (end + 1 < parts.length && isB64UrlPart(parts[end + 1])) end++;
		return parts.slice(start, end + 1).join('.');
	}

	/** Scan a URL for an embedded JWT admission token. Returns
	    { token, payload, exp, iat } for the first base64url segment in the
	    URL's path or query that decodes to a JSON object with a numeric
	    `exp`, or null when the URL carries no such token.

	    `token` is the raw segment string (what a caller would swap to refresh
	    the token); `exp` / `iat` are the raw claim values (seconds since the
	    epoch). The scan covers the path AND the query, split on the URL's own
	    separators, so a token in either position is found. A malformed URL is
	    treated as the raw string (no throw). */
	function findTokenInUrl(url) {
		let path = '', query = '';
		try {
			const u = new URL(String(url || ''), 'https://x.invalid/');
			path = u.pathname;
			query = u.search;
		} catch {
			path = String(url == null ? '' : url);
		}
		// Split on the separators a token could sit between: '/', '.', and the
		// query's '&'/'=' /'?'. A JWT's own dots are handled inside
		// decodeJwtPayload, so splitting the path on '.' here would break a
		// token apart — instead, scan whole path segments and query values.
		const parts = [];
		for (const seg of String(path).split('/')) if (seg) parts.push(seg);
		for (const kv of String(query).replace(/^\?/, '').split('&')) {
			if (!kv) continue;
			const eq = kv.indexOf('=');
			parts.push(eq >= 0 ? kv.slice(eq + 1) : kv);
		}
		for (const part of parts) {
			const payload = decodeJwtPayload(part);
			if (isAdmissionPayload(payload)) {
				// The token is the JWT itself (the base64url run carrying the
				// payload), NOT the whole segment — a literal route prefix
				// (e.g. "current.") stays out of the token so a swap of it
				// preserves the URL's shape.
				const jwt = extractJwt(part) || part;
				return {
					token: jwt,
					payload,
					exp: typeof payload.exp === 'number' ? payload.exp : null,
					iat: typeof payload.iat === 'number' ? payload.iat : null,
				};
			}
		}
		return null;
	}

	/** Expiry timing for a URL's embedded token, in SECONDS relative to
	    `nowMs` (defaults to Date.now()). Returns null when the URL carries no
	    admission token. `{ exp, iat, lifetimeSec, remainingSec }`:
	      - lifetimeSec = exp - iat (the token's total lifetime, e.g. 300);
	      - remainingSec = exp - now/1000 (how much life is left; negative =
	        already expired).
	    A negative remainingSec means the token is ALREADY expired. */
	function tokenTiming(url, nowMs) {
		const found = findTokenInUrl(url);
		if (!found) return null;
		const now = (typeof nowMs === 'number' ? nowMs : Date.now()) / 1000;
		const exp = found.exp;
		const iat = found.iat;
		return {
			exp,
			iat,
			lifetimeSec: (typeof exp === 'number' && typeof iat === 'number') ? (exp - iat) : null,
			remainingSec: (typeof exp === 'number') ? (exp - now) : null,
		};
	}

	/** Replace the admission token in a URL with a fresh one, preserving
	    everything else (scheme, host, the rest of the path, the query). The
	    fresh token is the raw segment string the caller observed. Returns the
	    new URL string, or the original when no token is found / the swap is
	    not possible.

	    This is the mechanism a token-refresh resume uses: the page re-admits
	    with a fresh token (observed by the network hook), and the in-flight
	    segment plan's URLs are rewritten with it. The token is swapped at the
	    position it was found (a whole path segment or a query value), so the
	    URL's shape is preserved exactly. */
	function swapTokenInUrl(url, freshToken) {
		const original = String(url == null ? '' : url);
		const found = findTokenInUrl(original);
		if (!found) return original;
		const fresh = String(freshToken == null ? '' : freshToken);
		if (!fresh) return original;
		// The token sits inside a path segment or a query value. Replace the
		// first occurrence of the OLD token substring with the fresh one.
		// (A token is base64url — it cannot contain the URL separators / . ?
		// & = #, so a literal substring replace is unambiguous.)
		if (original.indexOf(found.token) !== -1) {
			return original.split(found.token).join(fresh);
		}
		return original;
	}

	/** The ADMISSION IDENTITY of a URL's token: the claims that stay the
	    SAME across rotations of one stream's admission (observed in the
	    field: `admission_id` and `admission_stream` rotate with every
	    re-admit, while `admission_epoch` and `video_id` do not). The
	    family key (below) is per URL SHAPE — a rendition segment URL and
	    the master playlist URL are different shapes, so rendition
	    observations never matched the registered family even though they
	    carried the same fresh admission. The identity is the cross-shape
	    link: two URLs with the same identity are admissions of the same
	    stream, whatever their paths. Returns a stable string, or null
	    when the token carries none of the known stable claims. */
	function admissionIdentity(url) {
		const found = findTokenInUrl(String(url == null ? '' : url));
		const p = found && found.payload;
		if (!p || typeof p !== 'object') return null;
		// The video id may sit at the top level or nested in the admission's
		// members list (the real field shape nests it: members[0].video_id).
		const videoId = (p.video_id != null) ? p.video_id
			: (Array.isArray(p.members) && p.members.length
				&& p.members[0] && p.members[0].video_id != null) ? p.members[0].video_id
			: null;
		if (p.admission_epoch != null && videoId != null) {
			return String(p.admission_epoch) + '|' + String(videoId);
		}
		if (p.aud != null && videoId != null) {
			return String(p.aud) + '|' + String(videoId);
		}
		return null;
	}

	/** The family key for a URL: origin + pathname with any detected
	    admission token blanked out, so admissions that differ only in the
	    token share a key. This is the ONE derivation, used by every realm
	    that keys a download by token family (the service worker's registry,
	    the content script's OPFS accumulation), so they always agree on the
	    key. Falls back to the raw URL string when parsing fails. */
	function tokenFamilyKey(url) {
		try {
			const u = new URL(String(url), 'https://x.invalid/');
			const found = findTokenInUrl(String(url));
			let path = u.pathname;
			if (found && found.token) path = path.split(found.token).join('\u0000token\u0000');
			return u.origin + path;
		} catch {
			return String(url == null ? '' : url);
		}
	}
	const JWT = globalThis.PageVideoDlJwt = {
		b64urlToText,
		decodeJwtPayload,
		isAdmissionPayload,
		extractJwt,
		findTokenInUrl,
		tokenTiming,
		swapTokenInUrl,
		tokenFamilyKey,
		admissionIdentity,
	};
})();