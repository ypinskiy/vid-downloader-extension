/* HLS / DASH stream tests (background.js): the manifest is parsed in the
   worker and the chosen variant's segments are fetched and concatenated.
   - listStreamVariants: HLS master (per-variant bandwidth/resolution/codecs,
     urls resolved against the base), HLS media (segments from #EXTINF),
     DASH ($Number$, $Time$ + SegmentTimeline, SegmentURL list; audio
     AdaptationSets excluded; init segment recorded), an unparseable manifest
     degrades to a single plain-file variant; a non-http URL and a missing
     host permission are clean errors;
   - downloadStream: 'auto' picks the highest-bandwidth variant, a named
     variant is fetched by url, the HLS master's media playlist is followed,
     the DASH INITIALIZATION segment leads the byte stream (fMP4), the
     segments are concatenated into the saved blob, TS streams are saved with
     a .ts name, the final state is pushed to the popup, cancellation stops
     the fetch, and a missing host permission is a final error + notice.
   Run: node tools/test-streams.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const BG = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

/* ---------------- canned manifests + segment bytes ---------------- */

const BASE = 'https://stream.example.com';
const MASTER = BASE + '/hls/master.m3u8';
const LOW = BASE + '/hls/low.m3u8';
const MID = BASE + '/hls/mid.m3u8';
const HIGH = BASE + '/hls/high.m3u8';
const MEDIA = BASE + '/hls/720.m3u8';
const BINPLAY = BASE + '/hls/bin.m3u8';
const JUNK = BASE + '/hls/junk.m3u8';

const MPD = BASE + '/dash/number.mpd';
const MPD_TIME = BASE + '/dash/timeline.mpd';
const MPD_LIST = BASE + '/dash/list.mpd';

const SEG0 = BASE + '/hls/seg0.ts';
const SEG1 = BASE + '/hls/seg1.ts';
const HSEG0 = BASE + '/hls/hseg0.ts';
const BSEG0 = BASE + '/hls/seg0.bin';
const D_INIT = BASE + '/dash/init.mp4';
const D_SEGS = [1, 2, 3, 4, 5, 6].map((i) => `${BASE}/dash/${i}.m4s`);

const MASTER_TEXT = [
	'#EXTM3U',
	'#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
	'low.m3u8',
	'#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
	'mid.m3u8',
	'#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480',
	'high.m3u8',
	'',
].join('\n');

const PLAYLIST = (seg) => `#EXTM3U\n#EXTINF:9.5,\n${seg}\n#EXT-X-ENDLIST\n`;
const TWO_SEG_PLAYLIST = '#EXTM3U\n#EXTINF:9.5,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n#EXT-X-ENDLIST\n';

const MPD_NUMBER = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="init.mp4" media="$Number$.m4s"/>
      <Representation id="v360" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e"/>
      <Representation id="v720" bandwidth="2500000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>
`;

const MPD_TIMELINE = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="90000" startNumber="1" initialization="tinit.m4s" media="t$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="540000" r="1"/>
          <S t="1080000" d="540000" r="1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v720" bandwidth="2500000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
  </Period>
</MPD>
`;

const MPD_LIST_XML = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentList>
        <SegmentURL media="part1.m4s"/>
        <SegmentURL media="part2.m4s"/>
        <SegmentURL media="part3.m4s"/>
      </SegmentList>
      <Representation id="v360" bandwidth="800000" width="640" height="360"/>
    </AdaptationSet>
  </Period>
</MPD>
`;

const T_INIT = BASE + '/dash/tinit.m4s';
const T_SEGS = ['0', '540000', '1080000', '1620000'].map((t) => `${BASE}/dash/t${t}.m4s`);
const L_PARTS = [1, 2, 3].map((i) => `${BASE}/dash/part${i}.m4s`);

/* ---------------- the background sandbox ---------------- */

function makeBgEnv({ routes = null, hostPermitted = true, requestGranted = true,
	notifGranted = true, gateUrls = [] } = {}) {
	const sent = [];
	const changeListeners = [];
	const msgListeners = [];
	const connectListeners = [];
	const downloadCalls = [];
	const showCalls = [];
	const tabSent = [];
	const notificationCalls = [];
	const fetchCalls = [];
	let gateHit = false;

	const store = { settings: {} };
	const live = new Map();

	// url -> { ok, status, text, body, headers, gate }
	const routeTable = new Map();
	const addRoute = (url, r) => routeTable.set(String(url), r);
	if (routes) for (const [u, r] of routes) addRoute(u, r);

	// A fetch stub: manifests come back as text, segments as bytes (the
	// first segment's Content-Type becomes the saved blob's type).
	const fetchStub = async (url, _opts) => {
		fetchCalls.push(String(url));
		const route = routeTable.get(String(url));
		if (!route) throw new Error('no route for ' + url);
		const body = route.body || new Uint8Array(0);
		return {
			ok: route.ok !== false,
			status: route.status || 200,
			headers: {
				get: (n) => {
					const h = route.headers || {};
					return h[String(n).toLowerCase()] || null;
				},
			},
			text: async () => route.text != null ? route.text : body.toString('utf8'),
			arrayBuffer: async () => {
				if (gateUrls.includes(String(url))) {
					gateHit = true;
					if (route.gate) await route.gate;
				}
				return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
			},
		};
	};

	const chrome = {
		alarms: { create: () => { }, clear: () => { }, onAlarm: { addListener: () => { } } },
		action: {
			setIcon: async () => { },
			setBadgeBackgroundColor: async () => { },
			setBadgeText: async () => { },
		},
		runtime: {
			onInstalled: { addListener: () => { } },
			onMessage: { addListener: (fn) => msgListeners.push(fn) },
			onConnect: { addListener: (fn) => connectListeners.push(fn) },
			sendMessage: async (msg) => { sent.push(msg); return {}; },
		},
		tabs: {
			get: async () => { throw new Error('no tab'); },
			onUpdated: { addListener: () => { } },
			onRemoved: { addListener: () => { } },
			query: async () => [],
			sendMessage: async (tabId, msg, mOpts) => { tabSent.push({ tabId, msg, options: mOpts }); return { ok: true }; },
		},
		webNavigation: { onCommitted: { addListener: () => { } } },
		permissions: {
			// Host origins (the manifest/segment fetch) follow hostPermitted;
			// the notifications gate stays with notifGranted.
			contains: async (d) => {
				if (d && d.origins) return hostPermitted;
				return !(d && d.permissions && d.permissions.includes('notifications')) || notifGranted;
			},
			request: async () => requestGranted,
		},
		notifications: {
			create: async (id, options) => { notificationCalls.push({ id, options }); return id; },
		},
		storage: {
			local: {
				get: async (key) => (key === 'settings' ? { settings: {} } : {}),
				set: async (obj) => { Object.assign(store, obj); },
			},
			onChanged: { addListener: () => { } },
		},
		downloads: {
			download: async (o) => { downloadCalls.push(o); return 5; },
			cancel: async () => { },
			show: async (id) => { showCalls.push(id); },
			onChanged: {
				addListener: (fn) => changeListeners.push(fn),
				removeListener: (fn) => { const i = changeListeners.indexOf(fn); if (i >= 0) changeListeners.splice(i, 1); },
			},
			onProgress: {
				addListener: () => { },
				removeListener: () => { },
			},
			search: async (q) => {
				if (q && q.id != null) { const d = live.get(q.id); return d ? [d] : []; }
				return [...live.values()];
			},
			fetch: async (id) => ({ id, filename: 'video.mp4' }),
			update: async (id, props) => ({ id }),
		},
	};

	let savedBlob = null;
	const sandbox = {
		chrome,
		console,
		Date,
		setTimeout, clearTimeout,
		URL: Object.assign(
			function URL(input, base) { return new globalThis.URL(input, base); },
			{
				createObjectURL: (b) => { savedBlob = b; return 'blob:fake'; },
				revokeObjectURL: () => { },
			},
		),
		Blob, atob, btoa,
		fetch: fetchStub,
	};
	vm.createContext(sandbox);
	vm.runInContext(BG, sandbox);

	const sender = { tab: { id: 42, url: 'https://example.com/page' }, frameId: 3 };

	return {
		sent,
		downloadCalls,
		showCalls,
		tabSent,
		notificationCalls,
		fetchCalls,
		get gateHit() { return gateHit; },
		get savedBlob() { return savedBlob; },
		addRoute,
		callMessage(msg, onResponse, s = sender) {
			for (const fn of msgListeners) fn(msg, s, onResponse);
		},
		send(msg, s = sender) {
			return new Promise((resolve) => {
				let asyncResponse = false;
				for (const fn of msgListeners) {
					const ret = fn(msg, s, (r) => { resolve(r); });
					if (ret === true) asyncResponse = true;
				}
				if (!asyncResponse) resolve(undefined);
			});
		},
		fireState(id, state) { for (const fn of changeListeners) fn({ id, state: { current: state } }); },
	};
}

/** A route table for the full HLS + DASH fixture set. */
function fullRoutes() {
	const r = new Map();
	r.set(MASTER, { text: MASTER_TEXT });
	r.set(LOW, { text: PLAYLIST('lseg0.ts') });
	r.set(MID, { text: TWO_SEG_PLAYLIST });
	r.set(HIGH, { text: PLAYLIST('hseg0.ts') });
	r.set(MEDIA, { text: TWO_SEG_PLAYLIST });
	r.set(BINPLAY, { text: PLAYLIST('seg0.bin') });
	r.set(JUNK, { text: 'this is not a media playlist at all' });
	r.set(MPD, { text: MPD_NUMBER });
	r.set(MPD_TIME, { text: MPD_TIMELINE });
	r.set(MPD_LIST, { text: MPD_LIST_XML });
	// HLS segments: TS content.
	r.set(SEG0, { body: new Uint8Array([1, 2, 3, 4]), headers: { 'content-type': 'video/mp2t' } });
	r.set(SEG1, { body: new Uint8Array([5, 6]), headers: { 'content-type': 'video/mp2t' } });
	r.set(HSEG0, { body: new Uint8Array([9, 9]), headers: { 'content-type': 'video/mp2t' } });
	r.set(BASE + '/hls/lseg0.ts', { body: new Uint8Array([7, 7]), headers: { 'content-type': 'video/mp2t' } });
	r.set(BSEG0, { body: new Uint8Array([3, 3]), headers: { 'content-type': 'video/mp2t' } });
	// DASH segments: fMP4 content.
	r.set(D_INIT, { body: new Uint8Array([10]), headers: { 'content-type': 'video/mp4' } });
	for (let i = 0; i < D_SEGS.length; i++) {
		r.set(D_SEGS[i], { body: new Uint8Array([100 + i]), headers: { 'content-type': 'video/mp4' } });
	}
	r.set(T_INIT, { body: new Uint8Array([20]), headers: { 'content-type': 'video/mp4' } });
	for (let i = 0; i < T_SEGS.length; i++) {
		r.set(T_SEGS[i], { body: new Uint8Array([200 + i]), headers: { 'content-type': 'video/mp4' } });
	}
	for (let i = 0; i < L_PARTS.length; i++) {
		r.set(L_PARTS[i], { body: new Uint8Array([300 + i]), headers: { 'content-type': 'video/mp4' } });
	}
	return r;
}

const readBlobBytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
const sameBytes = (a, b) => {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};
/** Element-wise array equality. assert.deepStrictEqual refuses arrays from
    different JS realms (the sandbox's Array.prototype !== the host's),
    so compare values instead. */
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/* ================= listStreamVariants ================= */

// 1) HLS master: one selectable variant per #EXT-X-STREAM-INF, urls resolved
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: MASTER });
	assert.strictEqual(resp.ok, true);
	assert.strictEqual(resp.type, 'hls-master');
	assert.strictEqual(resp.variants.length, 3, 'one variant per STREAM-INF');
	const [v360, v720, v480] = resp.variants;
	assert.strictEqual(v360.url, LOW, 'relative urls resolved against the base');
	assert.strictEqual(v720.url, MID);
	assert.strictEqual(v480.url, HIGH);
	assert.strictEqual(v360.bandwidth, 800000);
	assert.strictEqual(v720.bandwidth, 2500000);
	assert.strictEqual(v480.bandwidth, 1000000);
	assert.strictEqual(v360.resolution, '640x360');
	assert.strictEqual(v720.resolution, '1280x720');
	assert.strictEqual(v480.resolution, '854x480');
	assert.strictEqual(v360.codecs, 'avc1.4d401e,mp4a.40.2', 'CODECS carried through');
	assert.strictEqual(v360.plan.kind, 'hls-variant', 'the variant plans a media playlist fetch');
	assert.strictEqual(v360.plan.url, LOW);
	console.log('1) HLS master  ->  3 variants, resolved urls, bandwidth/res/codecs  OK');
}

// 2) HLS media: a single quality, segments from the #EXTINF lines
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: MEDIA });
	assert.strictEqual(resp.ok, true);
	assert.strictEqual(resp.type, 'hls-media');
	assert.strictEqual(resp.variants.length, 1);
	const v = resp.variants[0];
	assert.strictEqual(v.plan.kind, 'hls-media');
	assert.strictEqual(v.plan.url, MEDIA);
	assert.strictEqual(v.plan.segments.length, 2, 'segments from #EXTINF');
	assert.strictEqual(v.plan.segments[0].url, SEG0);
	assert.strictEqual(v.plan.segments[1].url, SEG1);
	assert.strictEqual(v.plan.segments[0].duration, 9.5, 'the #EXTINF duration');
	assert.strictEqual(v.plan.segments[1].duration, 10);
	console.log('2) HLS media  ->  one variant, segments + durations  OK');
}

// 3) DASH $Number$: video reps only, segment count from the MPD duration
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: MPD });
	assert.strictEqual(resp.ok, true);
	assert.strictEqual(resp.type, 'dash');
	assert.strictEqual(resp.variants.length, 2, 'audio AdaptationSet excluded');
	const [v360, v720] = resp.variants;
	assert.strictEqual(v360.bandwidth, 800000);
	assert.strictEqual(v720.bandwidth, 2500000);
	assert.strictEqual(v360.resolution, '640x360');
	assert.strictEqual(v360.codecs, 'avc1.4d401e');
	assert.strictEqual(v360.url, MPD + '#rep-0', 'synthetic urls for the picker');
	assert.strictEqual(v720.url, MPD + '#rep-1');
	const plan = v720.plan;
	assert.strictEqual(plan.kind, 'dash');
	assert.strictEqual(plan.initUrl, D_INIT, 'the initialization segment is recorded');
	assert.strictEqual(plan.segments.length, 6, '12 s / 2 s per segment');
	assert.strictEqual(plan.segments[0].url, D_SEGS[0]);
	assert.strictEqual(plan.segments[5].url, D_SEGS[5]);
	// The MPD duration is read from the ROOT (mediaPresentationDuration),
	// not from the template's timescaled duration="2000" (that would yield
	// thousands of phantom segments).
	assert(plan.segments.length < 100, 'no phantom segment count');
	console.log('3) DASH $Number$  ->  video variants, init + 6 segments  OK');
}

// 4) DASH $Time$ + SegmentTimeline: the timeline defines the segment times
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: MPD_TIME });
	assert.strictEqual(resp.ok, true);
	assert.strictEqual(resp.type, 'dash');
	assert.strictEqual(resp.variants.length, 1);
	const plan = resp.variants[0].plan;
	assert.strictEqual(plan.initUrl, T_INIT);
	assert(sameList(plan.segments.map((s) => s.url), T_SEGS), 'the timeline times');
	console.log('4) DASH $Time$ + timeline  ->  segment times from <S> entries  OK');
}

// 5) DASH SegmentList: explicit SegmentURL entries win
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: MPD_LIST });
	assert.strictEqual(resp.ok, true);
	assert.strictEqual(resp.type, 'dash');
	const plan = resp.variants[0].plan;
	assert(sameList(plan.segments.map((s) => s.url), L_PARTS), 'the listed parts');
	assert.strictEqual(plan.initUrl, null, 'no template -> no init segment');
	console.log('5) DASH SegmentList  ->  explicit SegmentURLs  OK');
}

// 6) an unparseable manifest degrades to a single plain-file variant
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: JUNK });
	assert.strictEqual(resp.ok, true, 'it still answers ok (the picker falls back)');
	assert.strictEqual(resp.type, 'file');
	assert.strictEqual(resp.variants.length, 1);
	assert.strictEqual(resp.variants[0].url, JUNK);
	assert.strictEqual(resp.variants[0].plan.kind, 'file');
	console.log('6) unparseable  ->  single plain-file variant  OK');
}

// 7) a non-http URL is rejected cleanly
{
	const env = makeBgEnv({ routes: fullRoutes() });
	const resp = await env.send({ type: 'listStreamVariants', url: 'blob:fake-123' });
	assert.strictEqual(resp.ok, false);
	assert.match(resp.error, /Only http\(s\) URLs are supported\./);
	console.log('7) non-http URL  ->  clean error  OK');
}

// 8) without the host permission: no fetch, a clean 'no-host-permission'
{
	const env = makeBgEnv({ routes: fullRoutes(), hostPermitted: false });
	const resp = await env.send({ type: 'listStreamVariants', url: MASTER });
	assert.strictEqual(resp.ok, false);
	assert.strictEqual(resp.error, 'no-host-permission');
	assert.strictEqual(env.fetchCalls.length, 0, 'nothing was fetched');
	console.log('8) no host permission  ->  no-host-permission, no fetch  OK');
}

/* ================= downloadStream ================= */

// 9) 'auto' follows the highest-bandwidth variant to its media playlist and
//    saves the concatenated TS segments with a .ts name
{
	const env = makeBgEnv({ routes: fullRoutes() });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MASTER, variant: 'auto',
		filename: 'clip.mp4', videoId: 'v1', frameId: 3, title: 'Clip', host: 'example.com',
	}, (r) => { response = r; });
	await flush(30);
	assert.strictEqual(response, null, 'must not answer until the save settles');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the stream saved');

	assert.deepStrictEqual(env.fetchCalls, [MASTER, MID, SEG0, SEG1],
		'master -> highest-bandwidth playlist -> segments, in order');
	const blob = env.savedBlob;
	assert(blob, 'a blob was saved');
	assert(sameBytes(await readBlobBytes(blob), new Uint8Array([1, 2, 3, 4, 5, 6])),
		'the segments were concatenated in order');
	assert.strictEqual(blob.type, 'video/mp2t', 'the first segment set the type');

	assert.strictEqual(env.downloadCalls.length, 1);
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.ts', 'a TS stream saves as .ts');
	assert(env.downloadCalls[0].url.startsWith('blob:'), 'saved through the blob funnel');

	const st = env.sent.find((m) => m.type === 'videoDownloadState');
	assert(st, 'the final state was pushed to the popup');
	assert.strictEqual(st.id, 'v1');
	assert.strictEqual(st.frameId, 3);
	assert.strictEqual(st.status.state, 'done');
	assert.strictEqual(st.status.filename, 'clip.ts');
	console.log('9) downloadStream auto  ->  best variant, concat, .ts name, state  OK');
}

// 10) a named variant is fetched by url (not the best one)
{
	const env = makeBgEnv({ routes: fullRoutes() });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MASTER, variant: HIGH,
		filename: 'clip.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });
	await flush(30);
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);
	assert.deepStrictEqual(env.fetchCalls, [MASTER, HIGH, HSEG0],
		'the chosen playlist was followed (not mid)');
	assert(sameBytes(await readBlobBytes(env.savedBlob), new Uint8Array([9, 9])));
	console.log('10) named variant  ->  fetched by url  OK');
}

// 11) a plain HLS media playlist downloads directly (no inner fetch)
{
	const env = makeBgEnv({ routes: fullRoutes() });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MEDIA, variant: 'auto',
		filename: 'clip.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });
	await flush(30);
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);
	assert.deepStrictEqual(env.fetchCalls, [MEDIA, SEG0, SEG1], 'no inner playlist hop');
	assert.strictEqual(env.downloadCalls[0].filename, 'clip.ts');
	console.log('11) HLS media  ->  direct segment download  OK');
}

// 12) the TS name swap also triggers on the mime alone (no .ts in the url)
{
	const env = makeBgEnv({ routes: fullRoutes() });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: BINPLAY, variant: 'auto',
		filename: 'movie.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });
	await flush(30);
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true);
	assert.strictEqual(env.downloadCalls[0].filename, 'movie.ts',
		'mime video/mp2t forces the .ts name');
	console.log('12) mime video/mp2t  ->  .ts name  OK');
}

// 13) DASH: the INITIALIZATION segment leads the byte stream (fMP4 is
//     unplayable without it), then the media segments
{
	const env = makeBgEnv({ routes: fullRoutes() });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MPD, variant: 'auto',
		filename: 'dash.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });
	await flush(30);
	assert.strictEqual(response, null, 'still saving');
	env.fireState(5, 'complete');
	await flush();
	assert(response && response.ok === true, 'the DASH stream saved');

	assert.deepStrictEqual(env.fetchCalls, [MPD, D_INIT, ...D_SEGS],
		'init segment fetched FIRST, then the media segments');
	const blob = env.savedBlob;
	const expected = new Uint8Array([10, 100, 101, 102, 103, 104, 105]);
	assert(sameBytes(await readBlobBytes(blob), expected), 'init bytes lead the stream');
	assert.strictEqual(blob.type, 'video/mp4', 'the init segment set the type');
	assert.strictEqual(env.downloadCalls[0].filename, 'dash.mp4',
		'fMP4 keeps its .mp4 name (no .ts swap)');
	const st = env.sent.find((m) => m.type === 'videoDownloadState');
	assert.strictEqual(st.status.state, 'done');
	assert.strictEqual(st.status.filename, 'dash.mp4');
	console.log('13) DASH download  ->  init segment first, .mp4 kept  OK');
}

// 14) cancellation stops the segment fetch at the next check
{
	const env = makeBgEnv({ routes: fullRoutes(), gateUrls: [SEG0] });
	// Hold the first segment's read open until released.
	let release;
	const gate = new Promise((r) => { release = r; });
	env.addRoute(SEG0, {
		body: new Uint8Array([1, 2, 3, 4]),
		headers: { 'content-type': 'video/mp2t' },
		gate,
	});
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MASTER, variant: 'auto',
		filename: 'clip.mp4', videoId: 'v1', frameId: 3,
	}, (r) => { response = r; });

	// Wait until the first segment's read is pending.
	for (let i = 0; i < 200 && !env.gateHit; i++) await tick();
	assert(env.gateHit, 'the first segment read is in flight');
	assert.strictEqual(response, null, 'still downloading');

	// The user hits cancel.
	let cancelRes = null;
	env.callMessage({ type: 'cancelDownload', videoId: 'v1' }, (r) => { cancelRes = r; });
	assert(cancelRes && cancelRes.ok === true, 'cancel acknowledged');

	release();
	await flush(30);
	assert(response && response.ok === false, 'the download failed');
	assert.strictEqual(response.error, 'Download was canceled.', 'reported as canceled');
	assert(!env.downloadCalls.length, 'nothing was saved');
	const st = env.sent.find((m) => m.type === 'videoDownloadState');
	assert(st, 'the popup is told');
	assert.strictEqual(st.status.state, 'error');
	assert.strictEqual(st.status.error, 'Download was canceled.');
	// A deliberate stop stays quiet (no failure notification).
	assert(env.notificationCalls.every((n) => n.options.title !== 'Download failed'),
		'no failure notice for a canceled download');
	console.log('14) cancel mid-stream  ->  "Download was canceled.", nothing saved  OK');
}

// 15) without the host permission: a final error + a failure notice, no fetch
{
	const env = makeBgEnv({ routes: fullRoutes(), hostPermitted: false, requestGranted: false });
	let response = null;
	env.callMessage({
		type: 'downloadStream', manifestUrl: MASTER, variant: 'auto',
		filename: 'clip.mp4', videoId: 'v2', frameId: 3,
	}, (r) => { response = r; });
	await flush(30);
	assert(response && response.ok === false, 'a clean error response');
	assert.strictEqual(response.error, 'No permission to fetch the video from the extension.');
	assert.strictEqual(env.fetchCalls.length, 0, 'nothing was fetched');
	assert(!env.downloadCalls.length, 'nothing was saved');
	const notice = env.notificationCalls.find((n) => n.options.title === 'Download failed');
	assert(notice, 'a closed popup would hide the failure: it is notified');
	console.log('15) no host permission  ->  final error + failure notice  OK');
}

console.log('\nall stream tests passed');
