/* Generate the test media once (idempotent — skips files that already
   exist) using ffmpeg:

   media/video-withaudio.mp4   small MP4 with a real AAC audio track
   media/video-silent.mp4      small MP4, NO audio track
   media/video-large.mp4       bigger MP4 (pause/resume window)
   hls/master.m3u8             master playlist, 2 variants
   hls/v720.m3u8 / v360.m3u8   media playlists with #EXTINF + .ts segments
   hls/seg-NN.ts               MPEG-TS segments
   dash/stream.mpd             DASH MPD: 2 video Representations, $Number$ + initialization
   dash/init.mp4               fMP4 initialization segment
   dash/seg-NN.m4s             fMP4 media segments
   mse/init.mp4                fMP4 init segment (muxed A/V, from the 440 Hz source)
   mse/seg-NN.m4s              fMP4 media segments — the MSE page appends
                               exactly these bytes to a MediaSource, so the
                               capture's expected output is their concatenation
   cmaf/master.m3u8            CMAF HLS master (1 variant)
   cmaf/media.m3u8             CMAF media playlist: #EXT-X-MAP init + the
                               MSE fixture's fMP4 segments (reused)

   The byte content of the DASH segments only needs to be fetchable — the
   product under test concatenates the fetched bytes; whether the result
   plays in a player is out of scope. We still generate real fMP4
   fragments where ffmpeg makes it easy. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';

function run(cmd, args) {
	execFileSync(cmd, args, { stdio: 'pipe' });
}

function makeMp4(file, { audio, duration, size = '640x360', rate = 15 }) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const args = [
		'-y',
		'-f', 'lavfi', '-i', `testsrc2=duration=${duration}:size=${size}:rate=${rate}`,
	];
	if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`);
	args.push(
		'-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p',
		'-preset', 'ultrafast',
		// One keyframe per second so the TS/fMP4 segmenters can split.
		'-g', String(rate), '-keyint_min', String(rate), '-sc_threshold', '0',
	);
	if (audio) {
		args.push('-c:a', 'aac', '-b:a', '96k', '-shortest');
	} else {
		args.push('-an');
	}
	args.push(file);
	run('ffmpeg', args);
}

function makeHls(dir, baseMp4) {
	fs.mkdirSync(dir, { recursive: true });
	// One source of TS segments: slice the base mp4 into 1s TS chunks.
	const tsDir = path.join(dir, '.ts');
	fs.mkdirSync(tsDir, { recursive: true });
	// Copy the (already keyframed every second) codecs into TS segments.
	run('ffmpeg', [
		'-y', '-i', baseMp4,
		'-c', 'copy',
		'-f', 'segment', '-segment_time', '1', '-segment_format', 'mpegts',
		'-segment_list', path.join(tsDir, 'list.m3u8'),
		path.join(tsDir, 'seg-%02d.ts'),
	]);
	const segs = fs.readdirSync(tsDir).filter((f) => /^seg-\d+\.ts$/.test(f)).sort();
	if (!segs.length) throw new Error('no TS segments generated');
	// Copy into hls/ with stable names + a master/media playlist pair.
	const segNames = segs.map((f) => {
		const name = f.replace('seg-', '');
		fs.copyFileSync(path.join(tsDir, f), path.join(dir, name));
		return name;
	});
	const dur = 1; // 1s chunks
	const playlist = (segsList) => [
		'#EXTM3U',
		'#EXT-X-VERSION:3',
		'#EXT-X-TARGETDURATION:' + dur,
		...segsList.map((s) => `#EXTINF:${dur},\n${s}`),
		'#EXT-X-ENDLIST',
		'',
	].join('\n');
	fs.writeFileSync(path.join(dir, 'v720.m3u8'), playlist(segNames));
	fs.writeFileSync(path.join(dir, 'v360.m3u8'), playlist(segNames));
	// A master with TWO variants: the parser must distinguish them by
	// BANDWIDTH/RESOLUTION and 'auto' picks the highest.
	fs.writeFileSync(path.join(dir, 'master.m3u8'), [
		'#EXTM3U',
		'#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS=avc1.4d001f,mp4a.40.2',
		'v720.m3u8',
		'#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,CODECS=avc1.4d001f,mp4a.40.2',
		'v360.m3u8',
		'',
	].join('\n'));
	fs.rmSync(tsDir, { recursive: true, force: true });
}

/* The MPEG-2 case: an HLS stream whose VIDEO is MPEG-2 (stream_type 0x2 —
   the codec WebCodecs cannot decode in Chromium, and the one Mediabunny's
   TS demuxer drops at demux time). The product's guarantee is that the
   download is never lost: the assembled TS is remuxed, the AUDIO track
   survives into the MP4, and the video track is dropped by the toolkit —
   the test pins that exact shape (see tests/18-mpeg2.spec.mjs). */
function makeMpeg2Hls(dir, baseMp4) {
	fs.mkdirSync(dir, { recursive: true });
	// Re-encode the base video to MPEG-2 video + AAC audio, sliced into
	// 1-second TS segments (the same shape as makeHls).
	const tsDir = path.join(dir, '.ts');
	fs.mkdirSync(tsDir, { recursive: true });
	run('ffmpeg', [
		'-y', '-i', baseMp4,
		'-c:v', 'mpeg2video', '-b:v', '1M',
		'-c:a', 'aac', '-b:a', '96k',
		'-f', 'segment', '-segment_time', '1', '-segment_format', 'mpegts',
		'-segment_list', path.join(tsDir, 'list.m3u8'),
		path.join(tsDir, 'seg-%02d.ts'),
	]);
	const segs = fs.readdirSync(tsDir).filter((f) => /^seg-\d+\.ts$/.test(f)).sort();
	if (!segs.length) throw new Error('no MPEG-2 TS segments generated');
	const segNames = segs.map((f) => {
		const name = f.replace('seg-', '');
		fs.copyFileSync(path.join(tsDir, f), path.join(dir, name));
		return name;
	});
	const dur = 1; // 1s chunks
	const playlist = (segsList) => [
		'#EXTM3U',
		'#EXT-X-VERSION:3',
		'#EXT-X-TARGETDURATION:' + dur,
		...segsList.map((s) => `#EXTINF:${dur},\n${s}`),
		'#EXT-X-ENDLIST',
		'',
	].join('\n');
	// One variant is enough for the transcode-fallback case (the point is
	// the codec shape, not variant selection).
	fs.writeFileSync(path.join(dir, 'media.m3u8'), playlist(segNames));
	fs.writeFileSync(path.join(dir, 'master.m3u8'), [
		'#EXTM3U',
		'#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS=m2v2,mp4a.40.2',
		'media.m3u8',
		'',
	].join('\n'));
	fs.rmSync(tsDir, { recursive: true, force: true });
}

function makeDash(dir, baseMp4) {
	fs.mkdirSync(dir, { recursive: true });
	// Fragmented MP4: init + media fragments from the base video.
	const frag = path.join(dir, 'frag.mp4');
	run('ffmpeg', [
		'-y', '-i', baseMp4,
		'-c', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof',
		frag,
	]);
	const { init, frags } = splitFmp4(fs.readFileSync(frag));
	fs.writeFileSync(path.join(dir, 'init.mp4'), init);
	const half = Math.max(1, Math.ceil(frags.length / 2));
	segWrite(dir, 1, concat(frags.slice(0, half)));
	segWrite(dir, 2, concat(frags.slice(half)));

	const segCount = 2;
	const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT2S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <SegmentTemplate timescale="1" duration="1" startNumber="1" media="seg-$Number$.m4s" initialization="init.mp4"/>
      <Representation id="v360" bandwidth="400000" codecs="avc1.4d001f" width="320" height="180"/>
      <Representation id="v720" bandwidth="1200000" codecs="avc1.4d001f" width="640" height="360"/>
    </AdaptationSet>
  </Period>
</MPD>`;
	fs.writeFileSync(path.join(dir, 'stream.mpd'), mpd);
}

function makeMse(dir, baseMp4) {
	fs.mkdirSync(dir, { recursive: true });
	// Fragmented MP4 (muxed A/V) from the 440 Hz source — the MSE page
	// appends init + seg-1 + seg-2 to a MediaSource, so the capture's
	// expected output is exactly those bytes in that order.
	const frag = path.join(dir, 'frag.mp4');
	run('ffmpeg', [
		'-y', '-i', baseMp4,
		'-c', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof',
		frag,
	]);
	const { init, frags } = splitFmp4(fs.readFileSync(frag));
	fs.writeFileSync(path.join(dir, 'init.mp4'), init);
	const half = Math.max(1, Math.ceil(frags.length / 2));
	segWrite(dir, 1, concat(frags.slice(0, half)));
	segWrite(dir, 2, concat(frags.slice(half)));
}

/** The SEEK-HOLE player fixture (the field round-3 "does not play
    correctly" case): a ~96 s muxed A/V stream fragmented into ~1 s
    segments, plus the page's info.json (segment count + real duration).
    The PLAYER script models a real site: it appends only around its
    playhead, and a SEEK cancels any in-flight fetch — so a downloader that
    hops forward into unbuffered territory leaves holes; one that keeps
    playback contiguous covers the whole timeline. The 96 s length matters:
    the drive's blind forward hop scaled with the REMAINING timeline (5%),
    so on a field-length stream each hop abandoned a 60-100 s region —
    an 8 s toy would only ever hole ~3 s and hide the regression. */
function makeSeekhole(dir) {
	fs.mkdirSync(dir, { recursive: true });
	const src = path.join(dir, 'src.mp4');
	makeMp4(src, { audio: true, duration: 96, size: '640x360', rate: 15 });
	const frag = path.join(dir, 'frag.mp4');
	run('ffmpeg', [
		'-y', '-i', src,
		'-c', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof',
		frag,
	]);
	const { init, frags } = splitFmp4(fs.readFileSync(frag));
	fs.writeFileSync(path.join(dir, 'init.mp4'), init);
	frags.forEach((f, i) => fs.writeFileSync(path.join(dir, `seg-${i}.m4s`), f));
	// The page's declared timeline: the FRAGMENTS' real total (ffprobe on the
	// fragmented file, before it is deleted) — the drive checks coverage
	// against it.
	const probed = Number(execFileSync('ffprobe', [
		'-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', frag,
	]).toString().trim());
	fs.writeFileSync(path.join(dir, 'info.json'),
		JSON.stringify({ count: frags.length, duration: Math.floor(probed * 100) / 100 }));
	fs.rmSync(src);
	fs.rmSync(frag);
}

function segWrite(dir, n, buf) {
	fs.writeFileSync(path.join(dir, `seg-${n}.m4s`), buf);
}

/** Split a fragmented MP4 into its initialization segment (everything
    before the first moof) and its moof+mdat media fragments. */
function splitFmp4(buf) {
	const fragments = []; // [{ moof: Buffer, mdat: Buffer|null }]
	let i = 0;
	while (i + 8 <= buf.length) {
		let size = buf.readUInt32BE(i);
		const type = buf.toString('latin1', i + 4, i + 8);
		if (size === 1) size = buf.length - i; // 64-bit size marker (rare here)
		if (size < 8) break;
		if (type === 'moof') {
			fragments.push({ moof: buf.subarray(i, i + size), mdat: null });
		} else if (type === 'mdat' && fragments.length && !fragments[fragments.length - 1].mdat) {
			fragments[fragments.length - 1].mdat = buf.subarray(i, i + size);
		}
		i += size;
	}
	let initBuf;
	if (fragments.length) {
		initBuf = buf.subarray(0, fragments[0].moof.byteOffset);
	} else {
		initBuf = buf; // no mvex fragments — ship the whole file as the init
	}
	const frags = fragments.map((f) => concat([f.moof, f.mdat || Buffer.alloc(0)]))
		.filter((b) => b.length > 0);
	return { init: initBuf, frags: frags.length ? frags : [buf] };
}

function concat(parts) {
	const total = parts.reduce((a, p) => a + p.length, 0);
	const out = Buffer.alloc(total);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

/** Two SEPARATE fMP4 tracks — the shape a separate-buffer MSE player appends
    (the eporner field case): a VIDEO-only track and an AUDIO-only track, each
    its own init + media segments. The fixture page appends each track to its
    OWN SourceBuffer, so the capture records both into one byte stream — two
    fMP4 tracks concatenated into a single (malformed) file. This is the
    fixture the multi-track warning badge is pinned by. */
function makeMultiTrack(dir, baseMp4) {
	fs.mkdirSync(dir, { recursive: true });
	const vfrag = path.join(dir, 'vfrag.mp4');
	run('ffmpeg', [
		'-y', '-i', baseMp4, '-an', '-c:v', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof', vfrag,
	]);
	const afrag = path.join(dir, 'afrag.mp4');
	run('ffmpeg', [
		'-y', '-i', baseMp4, '-vn', '-c:a', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof', afrag,
	]);
	const v = splitFmp4(fs.readFileSync(vfrag));
	const a = splitFmp4(fs.readFileSync(afrag));
	fs.writeFileSync(path.join(dir, 'video-init.mp4'), v.init);
	const vhalf = Math.max(1, Math.ceil(v.frags.length / 2));
	fs.writeFileSync(path.join(dir, 'video-seg-1.m4s'), concat(v.frags.slice(0, vhalf)));
	fs.writeFileSync(path.join(dir, 'video-seg-2.m4s'), concat(v.frags.slice(vhalf)));
	fs.writeFileSync(path.join(dir, 'audio-init.mp4'), a.init);
	fs.writeFileSync(path.join(dir, 'audio-seg-1.m4s'), concat(a.frags));
	fs.rmSync(vfrag);
	fs.rmSync(afrag);
}

function makeCmaf(dir) {
	fs.mkdirSync(dir, { recursive: true });
	// CMAF HLS (fMP4 + #EXT-X-MAP init) — reuses the MSE fixture's muxed
	// A/V fragments (init = ftyp+moov with video AND audio tracks). The
	// playlists are the new thing: the media playlist's EXT-X-MAP names
	// the init segment, which the manifest downloader must prepend —
	// a CMAF save without it has no moov and will not play. (The TS
	// fixture never exposed this: TS segments are self-contained.)
	fs.writeFileSync(path.join(dir, 'master.m3u8'),
		'#EXTM3U\n' +
		'#EXT-X-VERSION:7\n' +
		'#EXT-X-INDEPENDENT-SEGMENTS\n' +
		'#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,CODECS="avc1.4d001f,mp4a.40.2"\n' +
		'media.m3u8\n');
	// The EXTINF values sum to the stream's REAL length (~3.02 s for the
	// current fragments): the product writes that total into the init's
	// moov durations, and the test asserts the saved file's reported
	// length matches it (a live muxer leaves those at zero -> "no length").
	fs.writeFileSync(path.join(dir, 'media.m3u8'),
		'#EXTM3U\n' +
		'#EXT-X-VERSION:7\n' +
		'#EXT-X-TARGETDURATION:4\n' +
		'#EXT-X-MEDIA-SEQUENCE:0\n' +
		'#EXT-X-MAP:URI="/mse/init.mp4"\n' +
		'#EXTINF:2.023242,\n' +
		'/mse/seg-1.m4s\n' +
		'#EXTINF:1.000000,\n' +
		'/mse/seg-2.m4s\n' +
		'#EXT-X-ENDLIST\n');
}

/** Copy an already-generated tree into a GATED one (same relative
    references, so the playlists need no rewriting): the /gated/ and
    /gatedhdr/ server gates refuse every request that is not the page's
    own, so these copies are the "server side" of the field cases. */
function copyTree(srcDir, dstDir) {
	fs.mkdirSync(dstDir, { recursive: true });
	for (const f of fs.readdirSync(srcDir)) {
		const s = path.join(srcDir, f);
		if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(dstDir, f));
	}
}

/* The "short-lived admission token expired mid-download" case: an HLS stream
   whose SEGMENT urls are root-relative /expire?file=... — the server's
   counter-gated endpoint serves them while the "token" is valid, then 403s.
   A download that outlives the token gets a PARTIAL file (the segments that
   arrived before the expiry), not a total loss — the graceful outcome the
   content script's segmentSlices now guarantees. The master + media playlists
   are served statically (the manifests themselves are not token-gated — the
   token gates the SEGMENTS, exactly as on the real site). */
function makeTokenExpiryHls(dir, hlsDir) {
	fs.mkdirSync(dir, { recursive: true });
	// Reuse the HLS fixture's TS segments (same bytes, same names).
	const segs = fs.readdirSync(hlsDir).filter((f) => /^\d+\.ts$/.test(f)).sort();
	if (!segs.length) throw new Error('no TS segments to copy for the token-expiry fixture');
	for (const f of segs) fs.copyFileSync(path.join(hlsDir, f), path.join(dir, f));
	// The media playlist's segment urls are ABSOLUTE /expire?file=... so the
	// server's counter gates each segment fetch. The playlists reference the
	// segments by their tokenexpiry/ path (the /expire endpoint resolves a
	// file param containing '/' relative to assetsDir).
	const dur = 1;
	const mediaPlaylist = [
		'#EXTM3U',
		'#EXT-X-VERSION:3',
		'#EXT-X-TARGETDURATION:' + dur,
		...segs.map((s) => `#EXTINF:${dur},\n/expire?file=tokenexpiry/${s}`),
		'#EXT-X-ENDLIST',
		'',
	].join('\n');
	fs.writeFileSync(path.join(dir, 'media.m3u8'), mediaPlaylist);
	fs.writeFileSync(path.join(dir, 'master.m3u8'), [
		'#EXTM3U',
		'#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS=avc1.4d001f,mp4a.40.2',
		'media.m3u8',
		'',
	].join('\n'));
}

/* The "popup reopened mid-download" case: an HLS stream whose SEGMENT
   urls route through the server's chunked, delayed /slow endpoint — the
   download takes several seconds, a wide window to close and REOPEN the
   popup while the manifest (worker-driven) path is still in flight. The
   master + media playlists are served statically; the segments are the
   HLS fixture's own TS bytes via /slow?file=hls/<seg>. */
function makeSlowHls(dir, hlsDir) {
	fs.mkdirSync(dir, { recursive: true });
	const segs = fs.readdirSync(hlsDir).filter((f) => /^\d+\.ts$/.test(f)).sort();
	if (!segs.length) throw new Error('no TS segments to reference for the slow-HLS fixture');
	// ~32 KiB chunks with a 400 ms delay: a ~170 KiB segment takes ~2 s,
	// the 3-segment stream ~7 s end to end — far past a popup reopen.
	const dur = 1;
	const mediaPlaylist = [
		'#EXTM3U',
		'#EXT-X-VERSION:3',
		'#EXT-X-TARGETDURATION:' + dur,
		...segs.map((s) => `#EXTINF:${dur},\n/slow?file=hls/${s}&chunk=32768&delay=400`),
		'#EXT-X-ENDLIST',
		'',
	].join('\n');
	fs.writeFileSync(path.join(dir, 'media.m3u8'), mediaPlaylist);
	fs.writeFileSync(path.join(dir, 'master.m3u8'), [
		'#EXTM3U',
		'#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS=avc1.4d001f,mp4a.40.2',
		'media.m3u8',
		'',
	].join('\n'));
}

/* The token-ADMISSION fixture (26-token-expiry accumulation test): a
   ~31.5 s walk across MANY token lifetimes — the stream the accumulation
   resume must walk to completion across 2-3 token expiries. A dedicated
   20 s A/V source (the shared 3 s clip is too short: the walk alone takes
   ~31.5 s with the server's 1.5 s admission delay per segment), fragmented
   into ~1 s fMP4 fragments. The /tokenadmit endpoint serves these with a
   JWT admission token that expires every ~10 s, echoing the token into
   the init + segment URLs and pausing each response by 1.5 s. The page
   (tokenadmit.html) re-admits and re-fetches the manifest URL with the
   fresh token on an interval, which is what the hook observes as the
   token refresh and the resume keys off. */
function makeTokenAdmit(dir) {
	fs.mkdirSync(dir, { recursive: true });
	// A dedicated 20 s A/V source — the shared 3 s clip is too short: the
	// walk alone takes ~31.5 s (init + ~20 segments x the server's 1.5 s
	// admission delay), so the token (10 s lifetime) MUST expire 2-3 times
	// mid-walk. rate 15 with -g 15 (one keyframe per second) yields ~20
	// fragments of ~1 s each from the makeMse pattern's fragmenting flags.
	const src = path.join(dir, 'src20.mp4');
	makeMp4(src, { audio: true, duration: 20, size: '640x360', rate: 15 });
	// Fragmented MP4 (muxed A/V) — the makeMse pattern: the accumulation
	// walk's expected output is exactly init + every segment, in order.
	const frag = path.join(dir, 'frag.mp4');
	run('ffmpeg', [
		'-y', '-i', src,
		'-c', 'copy',
		'-movflags', 'frag_keyframe+empty_moov+default_base_moof',
		frag,
	]);
	const { init, frags } = splitFmp4(fs.readFileSync(frag));
	fs.writeFileSync(path.join(dir, 'init.mp4'), init);
	// The server maps /tokenadmit/seg/<i> -> seg<i>.m4s and counts the
	// playlist's segments from the /^seg\d+\.m4s$/ files on disk — NO
	// hyphen, and the manifest is dynamic (NOT a fixture file).
	frags.forEach((f, i) => fs.writeFileSync(path.join(dir, `seg${i}.m4s`), f));
	fs.rmSync(src);
	fs.rmSync(frag);
}

function makePages(A) {
	const pages = path.join(A, 'pages');
	fs.mkdirSync(pages, { recursive: true });
	const base = { head: '<meta charset="utf-8"><title>%TITLE%</title>' };
	const write = (name, title, body) =>
		fs.writeFileSync(path.join(pages, name),
			`<!doctype html><html><head>${base.head.replace('%TITLE%', title)}</head><body>${body}</body></html>\n`);

	write('direct.html', 'Direct video page', `
		<h1>Direct MP4</h1>
		<video id="v1" controls src="/media/video-withaudio.mp4" width="360"></video>`);

	// NO heading, label or link: the title-candidate list is empty, so the
	// built-in naming rules fall past the tab title to the URL's own file
	// name (the "server-side name" case — the rename control and the
	// filename pattern are the user's way out of it).
	write('plain.html', 'Plain video page', `
		<video id="v1" controls src="/media/video-silent.mp4" width="360"></video>`);

	write('silent.html', 'Silent video page', `
		<h1>Silent MP4 (no audio track)</h1>
		<video id="v1" controls src="/media/video-silent.mp4" width="360"></video>`);

	write('multi.html', 'Multiple videos', `
		<h1>Two videos</h1>
		<video id="v1" controls src="/media/video-withaudio.mp4" width="360"></video>
		<video id="v2" controls src="/media/video-silent.mp4" width="360"></video>`);

	// Two players: v1 has a source, v2 does NOT (the page never set one).
	// v2 is a real, visible player with nothing to download yet — the
	// "hide hidden videos" filter is what hides it (a source the test
	// assigns later brings it back). Both sit at a non-zero box, so this
	// isolates the no-source rule from the zero-size rule.
	write('nosource.html', 'No-source video page', `
		<h1>One sourced, one not</h1>
		<video id="v1" controls src="/media/video-withaudio.mp4" width="360"></video>
		<video id="v2" controls width="360"></video>`);

	write('hls.html', 'HLS page', `
		<h1>HLS stream</h1>
		<video id="v1" controls width="360">
			<source src="/hls/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>`);

	write('dash.html', 'DASH page', `
		<h1>DASH stream</h1>
		<video id="v1" controls width="360">
			<source src="/dash/stream.mpd" type="application/dash+xml">
		</video>`);

	// CMAF HLS (fMP4 + #EXT-X-MAP): the shape of the real-world bug —
	// the row's manifestUrl routes the download through the background's
	// manifest path, and the saved file must still be a playable stream:
	// the init segment (moov) has to lead the concatenated segments.
	write('cmaf.html', 'CMAF HLS page', `
		<h1>CMAF HLS (fMP4 + init segment)</h1>
		<video id="v1" controls width="360">
			<source src="/cmaf/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>`);

	// MPEG-2 video in an HLS stream: the codec WebCodecs cannot decode in
	// Chromium (and the one Mediabunny's TS demuxer drops at demux time).
	// The download must never be lost — the audio track survives into the
	// remuxed MP4, the video track is dropped by the toolkit (see
	// tests/18-mpeg2.spec.mjs).
	write('mpeg2-hls.html', 'MPEG-2 HLS page', `
		<h1>MPEG-2 HLS stream</h1>
		<video id="v1" controls width="360">
			<source src="/mpeg2/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>`);

	// HOTLINK GATE (the "plays fine, downloads 403" field case): the
	// manifest AND the segments are served only to requests whose
	// Referer carries this server's host. The page's own fetches pass;
	// a bare extension-context (worker) fetch has no page Referer and is
	// refused. The extension's download must therefore fetch the
	// manifest and segments in the PAGE's context — the only identity
	// the gate accepts.
	write('gated-hls.html', 'Gated HLS page', `
		<h1>Gated HLS stream</h1>
		<video id="v1" controls width="360">
			<source src="/gated/hls/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>`);

	// HEADER GATE (the capture-only case): the player fetches its
	// segments with a custom token header, so the stream plays — and the
	// extension's hook captures those appended bytes — but NO plain
	// re-fetch (page or worker) can work: they lack the token. A row on
	// this gate (it also lists a gated manifest, so the download is
	// routed through the manifest path first) is downloadable ONLY via
	// the capture: the extension must fall back to capturing what the
	// player itself fetched.
	// The NO-CORS referer gate (32-gated-noacao): the page loads from
	// http://localhost:<port>/ and the media lives under the OTHER loopback
	// name (http://127.0.0.1:<port>/gatednoacao/) — CROSS-ORIGIN, so a
	// page-context fetch of the media is CORS-blocked (the gate sends NO
	// Access-Control-Allow-Origin), exactly like the real referer-gated
	// CDN (a www.erome.com page vs a v98-sbg.erome.com media host). The
	// <video> element still plays it (media requests carry the page's
	// Referer and are not CORS-checked) — the "plays fine, downloads 403"
	// field report, reproduced deterministically.
	write('gatednoacao.html', 'Referer-gated stream (no CORS)', `
		<h1>Referer-gated stream (no CORS)</h1>
		<video id="v1" controls width="360"></video>
		<script>
			document.getElementById('v1').src = 'http://127.0.0.1:' + location.port + '/gatednoacao/video.mp4';
		</script>`);

	// The gated-STREAM twins (33-gated-stream-noacao): the SAME no-CORS
	// referer gate, but the row is a MANIFEST (.m3u8 / .mpd) — the
	// page-context manifest read is CORS-blocked (no ACAO), so the
	// download can only land through the worker's Referer-injected
	// fetches (the makeRefererGate DNR rule). Cross-origin (localhost
	// page vs 127.0.0.1 media), like the direct-URL fixture above.
	write('gated-stream-noacao.html', 'Referer-gated HLS stream (no CORS)', `
		<h1>Referer-gated HLS stream (no CORS)</h1>
		<video id="v1" controls width="360"></video>
		<script>
			document.getElementById('v1').src = 'http://127.0.0.1:' + location.port + '/gatednoacao/hls/master.m3u8';
		</script>`);

	write('gated-dash-noacao.html', 'Referer-gated DASH stream (no CORS)', `
		<h1>Referer-gated DASH stream (no CORS)</h1>
		<video id="v1" controls width="360"></video>
		<script>
			document.getElementById('v1').src = 'http://127.0.0.1:' + location.port + '/gatednoacao/dash/stream.mpd';
		</script>`);

	write('gatedhdr-mse.html', 'Gated header MSE page', `
		<h1>Gated header MSE stream</h1>
		<video id="v1" controls muted width="360">
			<source src="/gatedhdr/hls/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var urls = ['/gatedhdr/mse/init.mp4', '/gatedhdr/mse/seg-1.m4s', '/gatedhdr/mse/seg-2.m4s'];
			function attach(sb) {
				var i = 0;
				function next() {
					if (i >= urls.length) { v.play().catch(function () {}); return; }
					fetch(urls[i++], { headers: { 'x-stream-token': 'test-token' } })
						.then(function (r) { return r.arrayBuffer(); })
						.then(function (b) { sb.appendBuffer(b); })
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			function openWith(mime) {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try { attach(ms.addSourceBuffer(mime)); }
					catch (e) { if (mime.indexOf('codecs=') !== -1) openWith('video/mp4'); }
				});
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else {
					setTimeout(fn, 500);
				}
			}
			whenIdle(function () { openWith('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); });
		})();
		</script>`);

	// A MediaSource player: the page appends the /mse segments to a
	// video/mp4 SourceBuffer (muxed A/V — the codecs string carries the
	// AAC track, so the row's audio options appear). The extension's
	// capture is exactly those appended bytes, so the saved file must be
	// their concatenation — a byte-exact end-to-end check of the disk
	// capture. `duration` (optional) declares a longer timeline than the
	// appended data (a live-edge shape).
	//
	// Timing: the video's blob: src is set immediately (the row appears
	// right away), but the appends are DEFERRED until the page is idle
	// (DOMContentLoaded + a beat). Real players append well after page
	// load (manifest fetch, user gesture) — and the extension's
	// main-world hook posts each append to a content-script listener
	// that registers at document_idle, so an append racing ahead of it
	// would be invisible to the capture. The defer mirrors reality.
	const msePage = (title, urls, duration) => `
		<h1>${title}</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var urls = ${JSON.stringify(urls)};
			function attach(sb) {
				var i = 0;
				function next() {
					if (i >= urls.length) { v.play().catch(function () {}); return; }
					fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
						.then(function (b) { sb.appendBuffer(b); })
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			function openWith(mime) {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try {
						${duration ? 'ms.duration = ' + duration + ';' : ''}
						attach(ms.addSourceBuffer(mime));
					} catch (e) {
						if (mime.indexOf('codecs=') !== -1) openWith('video/mp4');
					}
				});
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else {
					setTimeout(fn, 500);
				}
			}
			whenIdle(function () { openWith('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); });
		})();
		</script>`;
	write('mse.html', 'MSE video page', msePage('MSE stream (MediaSource capture)', ['/mse/init.mp4', '/mse/seg-1.m4s', '/mse/seg-2.m4s'], null));
	write('mse-live.html', 'MSE live-edge page', msePage('MSE stream (live edge)', ['/mse/init.mp4', '/mse/seg-1.m4s'], 60));

	// The MULTI-TRACK MSE capture: a player that appends video and audio as
	// SEPARATE SourceBuffers (the common separate-buffer MSE shape — and the
	// eporner field case behind the "13-hour file" report). The capture records
	// BOTH SourceBuffers' appends into one byte stream — two fMP4 tracks
	// concatenated — so the row must carry the multi-track warning badge. The
	// video track goes to a video SourceBuffer, the audio track to an audio
	// SourceBuffer (full codec strings — this harness rejects bare container
	// types). The appends are deferred to idle exactly like mse.html, so the
	// hook's ready handshake keeps the early posts.
	write('multitrack.html', 'Multi-track MSE page', `
		<h1>Multi-track MSE (separate video + audio buffers)</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var videoUrls = ['/mt/video-init.mp4', '/mt/video-seg-1.m4s', '/mt/video-seg-2.m4s'];
			var audioUrls = ['/mt/audio-init.mp4', '/mt/audio-seg-1.m4s'];
			function attach(sb, urls, done) {
				var i = 0;
				function next() {
					if (i >= urls.length) { if (done) done(); return; }
					fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
						.then(function (b) { sb.appendBuffer(b); })
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else { setTimeout(fn, 500); }
			}
			whenIdle(function () {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try {
						var vsb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f');
						var asb = ms.addSourceBuffer('audio/mp4;codecs=mp4a.40.2');
						attach(vsb, videoUrls, function () { v.play().catch(function () {}); });
						attach(asb, audioUrls, null);
					} catch (e) {
						// Degraded fallback: one muxed buffer (the badge would
						// then be absent — the spec fails loudly, never silently).
						try {
							var msb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2');
							attach(msb, videoUrls, function () { v.play().catch(function () {}); });
						} catch (e2) {}
					}
				});
			});
		})();
		</script>`);

	// The SCRAMBLED multi-track MSE page: the same separate video+audio
	// SourceBuffers as multitrack.html, but the player appends its segments
	// OUT OF ORDER and RE-APPENDS a window (the thotsauce field case behind
	// the "13-hour file" report: seek-driven re-buffering). The video track
	// goes seg-2 BEFORE seg-1 (its baseMediaDecodeTime jumps back), then
	// seg-2 is appended AGAIN (the re-append) — a capture of that shape breaks
	// any packet-order muxer ("Timestamps cannot be smaller than the largest
	// timestamp of the previous GOP") unless the merge repairs the fragment
	// order first (shared/fmp4.js repairFragmentOrder). Pre-fix this save was
	// the raw interleaved fallback: unparseable, garbage duration.
	write('multitrack-scramble.html', 'Scrambled multi-track MSE page', `
		<h1>Multi-track MSE with scrambled appends</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			// SCRAMBLED on purpose: init, seg-2 (later timeline), seg-1, then
			// seg-2 again (the re-append a seeking player does).
			var videoUrls = ['/mt/video-init.mp4', '/mt/video-seg-2.m4s', '/mt/video-seg-1.m4s', '/mt/video-seg-2.m4s'];
			var audioUrls = ['/mt/audio-init.mp4', '/mt/audio-seg-1.m4s'];
			function attach(sb, urls, done) {
				var i = 0;
				function next() {
					if (i >= urls.length) { if (done) done(); return; }
					fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
						.then(function (b) {
							try { sb.appendBuffer(b); } catch (e) {}
						})
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else { setTimeout(fn, 500); }
			}
			whenIdle(function () {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try {
						var vsb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f');
						var asb = ms.addSourceBuffer('audio/mp4;codecs=mp4a.40.2');
						attach(vsb, videoUrls, null);
						attach(asb, audioUrls, null);
					} catch (e) {
						// Degraded fallback: one muxed buffer (the merge would
						// then never run — the spec fails loudly, never silently).
						try {
							var msb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2');
							attach(msb, videoUrls, null);
						} catch (e2) {}
					}
				});
			});
		})();
		</script>`);

	// The HIJACKED-appendBuffer MSE page (the eporner "capture is empty"
	// field case, pinned by 37-hook-hijack): the player script REPLACES
	// SourceBuffer.prototype.appendBuffer AFTER the extension's document_start
	// hook is installed — saving the native reference and calling it through,
	// exactly what a bundled player library does. The extension's capture must
	// survive: mse-hook.js sets an instance-level OWN-property appendBuffer in
	// its addSourceBuffer hook, and an own property shadows any prototype-
	// level replacement in JS property lookup. Pre-fix the capture went blind
	// here (mse-type still arrived — the row looked like a healthy MSE row —
	// but no bytes were captured, and the download died with errCaptureEmpty).
	// One MUXED buffer, so the expected save is byte-exact (init + segments).
	write('hijack-mse.html', 'Hijacked appendBuffer MSE page', `
		<h1>MSE stream with a replaced appendBuffer prototype</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			// Simulate the player library: it saved a reference to the NATIVE
			// appendBuffer (before any hooking) and OVERWRITES the prototype with
			// a wrapper that calls the native directly — the eporner shape. Our
			// prototype-level capture hook is destroyed by this overwrite; the
			// capture must survive via the extension's instance-level own-property
			// hook (mse-hook.js). The NATIVE reference comes from a fresh iframe
			// realm — its SourceBuffer.prototype.appendBuffer has never been
			// touched by anyone, which is exactly what a library that captured it
			// before injection would hold. (Pre-fix the capture went blind here:
			// playback still worked — the page appends through the wrapper — but
			// zero bytes were captured and the download died errCaptureEmpty.)
			var nativeRef = null;
			try {
				var f = document.createElement('iframe');
				f.style.display = 'none';
				document.documentElement.appendChild(f);
				nativeRef = f.contentWindow.SourceBuffer.prototype.appendBuffer;
				f.remove();
			} catch (e) { }
			window.__pvProtoCalls = 0;
			SourceBuffer.prototype.appendBuffer = function (chunk) {
				window.__pvProtoCalls++;
				if (nativeRef) return nativeRef.call(this, chunk);
				throw new Error('appendBuffer prototype was hijacked and no native ref survived');
			};
		})();
		</script>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var urls = ['/mse/init.mp4', '/mse/seg-1.m4s', '/mse/seg-2.m4s'];
			function attach(sb) {
				var i = 0;
				function next() {
					if (i >= urls.length) { v.play().catch(function () {}); return; }
					fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
						.then(function (b) { sb.appendBuffer(b); })
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			function openWith(mime) {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try {
						attach(ms.addSourceBuffer(mime));
					} catch (e) {
						if (mime.indexOf('codecs=') !== -1) openWith('video/mp4');
					}
				});
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else {
					setTimeout(fn, 500);
				}
			}
			whenIdle(function () { openWith('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); });
		})();
		</script>`);

	// The LATE-AUDIO row-metadata race: the VIDEO SourceBuffer is added
	// first (informative codec string — so the row's "has audio" check
	// infers "no" from it alone), and the AUDIO buffer arrives ~8 s later
	// — the field race that painted a false "no audio" badge on .m3u8
	// rows before the videosMetaChanged push existed. Nothing is appended:
	// the hook records a buffer's TYPE at addSourceBuffer time, which is
	// all the badges read — and appending a MUXED init into a video-only
	// buffer is what killed an earlier draft of this fixture (the failed
	// append closed the MediaSource, so the late addSourceBuffer threw
	// InvalidStateError and the late type never arrived).
	write('lateaudio.html', 'Late audio-buffer MSE page', `
		<h1>Late audio buffer</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			function whenIdle(fn, delay) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, delay); });
				} else { setTimeout(fn, delay); }
			}
			whenIdle(function () {
				var ms = new MediaSource();
				v.src = URL.createObjectURL(ms);
				ms.addEventListener('sourceopen', function () {
					try { ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f'); } catch (e) {}
					// The audio buffer arrives LATE (8 s — a wide window for the
					// interim "no audio" badge to be observed): the popup must
					// correct its badge when it does, without a manual refresh.
					setTimeout(function () {
						try { ms.addSourceBuffer('audio/mp4;codecs=mp4a.40.2'); } catch (e) {}
					}, 8000);
				});
			}, 300);
		})();
		</script>`);

	// The PARTIAL-BUFFER MSE page (the eporner field case behind the
	// "44 s of a 74-minute video" report): the player declares a 3.5 s
	// timeline but appends only the opening (init + seg-1 ≈ 2 s of the
	// 3 s media) when idle — and appends the NEXT segment whenever the
	// video is SEEKED (a player fetching toward the seek target). Saved
	// as-is, the capture is the ~2 s prefix; the downloader's AUTO
	// full-capture drive must fill the rest (35-partial-capture). The
	// declared timeline must EXCEED prefix + 1 s or bufferedCovers() would
	// call the prefix whole. `partialReady` marks the prefix as appended
	// so a test can click download on a known state.
	write('partial.html', 'Partial-buffer MSE page', `
		<h1>Partial-buffer MSE (timeline longer than the buffer)</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var queue = ['/mse/init.mp4', '/mse/seg-1.m4s', '/mse/seg-2.m4s'];
			var appended = 0, appending = false, stopped = false, ready = false;
			var sb = null;
			function step() {
				if (appending || stopped || !queue.length) return;
				appending = true;
				fetch(queue.shift()).then(function (r) { return r.arrayBuffer(); })
					.then(function (b) { appended++; sb.appendBuffer(b); })
					.catch(function () { appending = false; });
			}
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else { setTimeout(fn, 500); }
			}
			var ms = new MediaSource();
			v.src = URL.createObjectURL(ms);
			ms.addEventListener('sourceopen', function () {
				try { sb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); }
				catch (e) { sb = ms.addSourceBuffer('video/mp4'); }
				try { ms.duration = 3.5; } catch (e) { }
				sb.addEventListener('updateend', function () {
					appending = false;
					if (appended >= 2) {
						// The initial prefix is in: STOP appending until a seek
						// (the buffered-prefix state the field report hit).
						stopped = true;
						if (!ready) { ready = true; document.documentElement.dataset.partialReady = '1'; }
					}
					step();
				});
				v.addEventListener('seeking', function () {
					// A player fetching toward the seek target: append the
					// next segment so the drive's hop lands on buffered data.
					if (stopped) { stopped = false; step(); }
				});
				whenIdle(step);
			});
		})();
		</script>`);

	// The NOT-STARTED MSE page: the player opens the MediaSource and adds a
	// SourceBuffer (the hook records the TYPE — the capture record exists
	// with 0 bytes) but NEVER appends. A download must fail with the
	// actionable "play the video briefly" message, NOT the strategy chain's
	// bare "Failed to fetch" (a MediaSource blob: URL is not a fetchable
	// resource — every fetch of it dies that way).
	write('nostart.html', 'Not-started MSE page', `
		<h1>MSE opened, nothing appended</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var ms = new MediaSource();
			v.src = URL.createObjectURL(ms);
			ms.addEventListener('sourceopen', function () {
				try { ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); }
				catch (e) { try { ms.addSourceBuffer('video/mp4'); } catch (e2) {} }
			});
		})();
		</script>`);

	// The COLD-PLAYER capture case (the thotsauce retry field case): a player
	// that appends NOTHING until playback starts — click download without ever
	// playing and the capture is empty. The extension must drive it ITSELF:
	// muted play() (no gesture needed) starts the 'play' event, which releases
	// the appends, the warm-up sees bytes land, and the save completes WITHOUT
	// any user interaction beyond the download click itself.
	write('coldstart.html', 'Cold-player MSE page', `
		<h1>MSE player that only appends once played</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var urls = ['/mse/init.mp4', '/mse/seg-1.m4s', '/mse/seg-2.m4s'];
			var started = false;
			var ms = new MediaSource();
			v.src = URL.createObjectURL(ms);
			ms.addEventListener('sourceopen', function () {
				try {
					var sb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2');
					v.addEventListener('play', function () {
						if (started) return;
						started = true;
						var i = 0;
						(function next() {
							if (i >= urls.length) return;
							fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
								.then(function (b) { try { sb.appendBuffer(b); } catch (e) {} })
								.then(next)
								.catch(function () {});
						})();
					});
				} catch (e) { try { ms.addSourceBuffer('video/mp4'); } catch (e2) {} }
			});
		})();
		</script>`);

	// The SEEK-HOLE player (the field round-3 "downloaded but does not play
	// correctly" case): a player that appends ONLY around its playhead and
	// CANCELS any in-flight fetch on a seek — what a real site player does
	// over a network. A downloader that hops forward into unbuffered territory
	// leaves holes (47+ in the field file); one that keeps playback contiguous
	// at the buffered edge covers the whole ~8 s timeline. Single muxed
	// SourceBuffer; the page never plays on its own (the prefix stays paused —
	// the user's shape at download time).
	write('seekhole.html', 'Seek-hole MSE player page', `
		<h1>MSE player that fetches only around its playhead</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var appended = {};
			var gen = 0;            // bump on every seek: in-flight fetches of older gens are discarded
			var pendingGen = -1;    // the generation whose fetch is in flight (if any)
			var sb = null;
			var count = 0, timeline = 0;
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else { setTimeout(fn, 500); }
			}
			function fill() {
				if (!sb || sb.updating) return;
				if (pendingGen >= 0 && pendingGen === gen) return; // one fetch in flight for this generation
				var t = v.currentTime || 0;
				var idx = Math.max(0, Math.min(count - 1, Math.floor(t)));
				// The segment under the playhead plus a LOOK-AHEAD window: a real
				// player buffers several seconds around its playhead — nothing
				// BEHIND it. A +1-only window starves fast playback (the element
				// pins at the buffered edge in a waiting↔playing loop, readyState 2,
				// and the chain only advances one segment per external seek). A
				// downloader that skipped regions FORWARD still leaves them unfetchable
				// (the field file's holes) — the window never reaches behind the
				// playhead, which is the property this fixture exists to pin.
				for (var k = idx; k <= Math.min(count - 1, idx + 6); k++) {
					if (!appended[k]) { fetchSeg(k); return; }
				}
			}
			function fetchSeg(k) {
				var myGen = gen;
				pendingGen = myGen;
				fetch('/seekhole/seg-' + k + '.m4s')
					.then(function (r) { return r.arrayBuffer(); })
					// A small network delay: playback must be able to outrun fetches.
					.then(function (b) { return new Promise(function (res) { setTimeout(res, 80); }).then(function () { return b; }); })
					.then(function (b) {
						if (pendingGen === myGen) pendingGen = -1;
						if (myGen !== gen) return; // the seek cancelled this fetch — discard it
						appended[k] = true;
						try { sb.appendBuffer(b); } catch (e) {}
						if (k === 0) document.documentElement.dataset.seekholeReady = '1';
					})
					.catch(function () { if (pendingGen === myGen) pendingGen = -1; });
			}
			fetch('/seekhole/info.json').then(function (r) { return r.json(); }).then(function (info) {
				count = info.count; timeline = info.duration;
				whenIdle(function () {
					var ms = new MediaSource();
					v.src = URL.createObjectURL(ms);
					ms.addEventListener('sourceopen', function () {
						try { sb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); }
						catch (e) { try { sb = ms.addSourceBuffer('video/mp4'); } catch (e2) {} }
						try { ms.duration = timeline; } catch (e) {}
						sb.addEventListener('updateend', fill);
						v.addEventListener('timeupdate', fill);
						// A real player POLLS ahead of its playhead in a loop — an
						// event-only chain deadlocks under underrun (fetch window full,
						// playhead pinned at the buffered edge: timeupdate stops firing
						// and nothing re-arms fill until an external seek). The poll keeps
						// the fetch chain alive exactly like hls.js's buffer keeper.
						setInterval(fill, 700);
						// A real player cancels in-flight fetches on seek AND restarts fetching
						// around the new playhead (without the fill() the buffer would deadlock
						// at an underrun: no append completes, playback stalls, no timeupdate).
						v.addEventListener('seeking', function () { gen++; fill(); });
						// The initial prefix: init, then fill() pulls seg-0 through the
						// same window path (appended[0] marks SEG-0 — the ready flag it
						// sets is what the test waits for). The page never plays on its own.
						var myGen = gen;
						pendingGen = myGen;
						fetch('/seekhole/init.mp4').then(function (r) { return r.arrayBuffer(); })
							.then(function (b) {
								if (pendingGen === myGen) pendingGen = -1;
								try { sb.appendBuffer(b); } catch (e) {}
								sb.addEventListener('updateend', function onInit() {
									sb.removeEventListener('updateend', onInit);
									fill();
								});
							})
							.catch(function () { if (pendingGen === myGen) pendingGen = -1; });
					});
				});
			}).catch(function () {});
		})();
		</script>`);

	// The SCRUBBED player (the field round-4 "playhead jumps minutes ahead" case):
	// the SAME player model as seekhole.html, but the user scrubbed before
	// clicking download — the page's prefix appends only a MIDDLE SLICE of the
	// stream (segments 10-13 and 16-19), so the buffer has holes BOTH in front
	// of and behind its end. The old drive filled only FORWARD from the buffered
	// end and never backfilled: the save lost [0, 10 s) plus every middle gap.
	// Reuses the seekhole/ media assets (no new generation).
	write('scrubbed.html', 'Scrubbed MSE player page', `
		<h1>MSE player — user scrubbed before download</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var appended = {};
			var gen = 0;            // bump on every seek: in-flight fetches of older gens are discarded
			var pendingGen = -1;    // the generation whose fetch is in flight (if any)
			var sb = null;
			var count = 0, timeline = 0;
			var prefixDone = false;
			function whenIdle(fn) {
				if (document.readyState === 'loading') {
					document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 500); });
				} else { setTimeout(fn, 500); }
			}
			function fill() {
				if (!sb || sb.updating) return;
				if (!prefixDone) return; // the scrubbed prefix owns the SourceBuffer until it finishes
				if (pendingGen >= 0 && pendingGen === gen) return; // one fetch in flight for this generation
				var t = v.currentTime || 0;
				var idx = Math.max(0, Math.min(count - 1, Math.floor(t)));
				// The segment under the playhead plus a LOOK-AHEAD window: a real
				// player buffers many seconds around its playhead — nothing BEHIND
				// it. (A +1-only window deadlocks under underrun: with the window
				// full, timeupdate stops firing once the element stalls, so no
				// event ever re-arms fill and the chain dies until an external
				// seek — measured at ~6.3 s per segment during the drive.)
				for (var k = idx; k <= Math.min(count - 1, idx + 6); k++) {
					if (!appended[k]) { fetchSeg(k); return; }
				}
			}
			function fetchSeg(k) {
				var myGen = gen;
				pendingGen = myGen;
				fetch('/seekhole/seg-' + k + '.m4s')
					.then(function (r) { return r.arrayBuffer(); })
					.then(function (b) {
						if (pendingGen === myGen) pendingGen = -1;
						if (myGen !== gen) return; // the seek cancelled this fetch — discard it
						appended[k] = true;
						try { sb.appendBuffer(b); } catch (e) {}
					})
					.catch(function () { if (pendingGen === myGen) pendingGen = -1; });
			}
			// (No artificial network delay here: in a HIDDEN headless page the
			// fill chain's timers get throttled to ~seconds per segment and the
			// drive cannot finish inside any sane timeout. The seek-cancel
			// semantics this fixture exists for are timer-independent.)
			// The scrubbed prefix: a middle slice only — [0,10) and every gap between
			// and past the slice stay missing until a drive backfills them.
			var prefix = [10, 11, 12, 13, 16, 17, 18, 19];
			function loadPrefix(i) {
				if (i >= prefix.length) {
					prefixDone = true;
					document.documentElement.dataset.scrubbedReady = '1';
					return;
				}
				var k = prefix[i];
				var myGen = gen;
				pendingGen = myGen;
				fetch('/seekhole/seg-' + k + '.m4s')
					.then(function (r) { return r.arrayBuffer(); })
					.then(function (b) {
						if (pendingGen === myGen) pendingGen = -1;
						appended[k] = true;
						try { sb.appendBuffer(b); } catch (e) {}
						sb.addEventListener('updateend', function once() {
							sb.removeEventListener('updateend', once);
							loadPrefix(i + 1);
						});
					})
					.catch(function () { if (pendingGen === myGen) pendingGen = -1; loadPrefix(i + 1); });
			}
			fetch('/seekhole/info.json').then(function (r) { return r.json(); }).then(function (info) {
				count = info.count; timeline = info.duration;
				whenIdle(function () {
					var ms = new MediaSource();
					v.src = URL.createObjectURL(ms);
					ms.addEventListener('sourceopen', function () {
						try { sb = ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2'); }
						catch (e) { try { sb = ms.addSourceBuffer('video/mp4'); } catch (e2) {} }
						try { ms.duration = timeline; } catch (e) {}
						sb.addEventListener('updateend', fill);
						v.addEventListener('timeupdate', fill);
						// A real player cancels in-flight fetches on seek AND restarts
						// fetching around the new playhead.
						v.addEventListener('seeking', function () { gen++; fill(); });
						var myGen = gen;
						pendingGen = myGen;
						fetch('/seekhole/init.mp4').then(function (r) { return r.arrayBuffer(); })
							.then(function (b) {
								if (pendingGen === myGen) pendingGen = -1;
								try { sb.appendBuffer(b); } catch (e) {}
								sb.addEventListener('updateend', function onInit() {
									sb.removeEventListener('updateend', onInit);
									loadPrefix(0);
								});
							})
							.catch(function () { if (pendingGen === myGen) pendingGen = -1; });
					});
				});
			}).catch(function () {});
		})();
		</script>`);

	// A manifest-as-src row: <video src> pointing straight at the .m3u8
	// (kind 'url'). Its Content-Length is the PLAYLIST's bytes — the
	// field's "incorrect filesize" report. The row must show NO size
	// badge for it (a wrong size is worse than no size).
	write('manifestsrc.html', 'Manifest-as-src page', `
		<h1>Video with a manifest src</h1>
		<video id="v1" controls muted width="360" src="/hls/master.m3u8"></video>`);

	// The EARLY-APPEND capture race, made deterministic: a fast real
	// player (hls.js on a CDN) appends the init segment and the first
	// segments within milliseconds of page load. Here the appends start
	// at parse time, and a SLOW blocking subresource holds the load
	// event — and with it the content script's document_idle injection
	// — for a second or more. The hook's early posts (the SourceBuffer
	// type, the init append, the first segments) are therefore delivered
	// to a listener that is not up yet, exactly like in the field. The
	// hook must hold them until the content script announces itself:
	// the capture must still be byte-exact and the row must still show
	// its audio badge.
	write('early-mse.html', 'Early-append MSE page', `
		<h1>Early-append capture (init before the content script is ready)</h1>
		<video id="v1" controls muted width="360"></video>
		<script>
		(function () {
			var v = document.getElementById('v1');
			var urls = ['/mse/init.mp4', '/mse/seg-1.m4s', '/mse/seg-2.m4s'];
			function attach(sb) {
				var i = 0;
				function next() {
					if (i >= urls.length) return;
					fetch(urls[i++]).then(function (r) { return r.arrayBuffer(); })
						.then(function (b) { sb.appendBuffer(b); })
						.catch(function () {});
				}
				sb.addEventListener('updateend', next);
				next();
			}
			var ms = new MediaSource();
			v.src = URL.createObjectURL(ms);
			ms.addEventListener('sourceopen', function () {
				try { attach(ms.addSourceBuffer('video/mp4;codecs=avc1.4d001f,mp4a.40.2')); }
				catch (e) { attach(ms.addSourceBuffer('video/mp4')); }
			});
		})();
		</script>
		<!-- Blocks the load event (and thus the content script's
		     document_idle injection) until the appends above have long
		     finished: the race window, deterministic. -->
		<script src="/slow?file=video-withaudio.mp4&chunk=262144&delay=500"></script>`);

	write('flaky.html', 'Flaky video page', `
		<h1>Flaky server (drops full-GET requests while armed)</h1>
		<video id="v1" controls src="/flaky?file=video-withaudio.mp4" width="360"></video>`);

	write('slow.html', 'Slow video page', `
		<h1>Slow server (chunked, delayed — pause/resume window)</h1>
		<video id="v1" controls src="/slow?file=video-large.mp4&chunk=131072&delay=800" width="360"></video>`);

	// preload="none": the player must not fetch /denied itself — the
	// /denied hit counter exists to count the EXTENSION's strategy
	// attempts (a 403 gets exactly one per strategy, never a retry), and
	// the player's own load retries would pollute it.
	// The slow-HLS page (popup-reopen-mid-download case): preload="none"
	// keeps the PLAYER from walking the /slow segments itself — only the
	// extension's download draws on the delayed endpoint.
	write('slowhls.html', 'Slow HLS page', `
		<h1>Slow HLS stream (worker-driven manifest path)</h1>
		<video id="v1" controls preload="none" width="360">
			<source src="/slowhls/master.m3u8" type="application/vnd.apple.mpegurl">
		</video>`);

	write('denied.html', 'Denied video page', `
		<h1>Server that refuses (403)</h1>
		<video id="v1" controls preload="none" src="/denied" width="360"></video>`);

	// The Cloudflare interactive-challenge gate (the server's /cloudflare/
	// endpoint answers 403 + cf-mitigated: challenge): a gate no request-
	// shaping can pass, so the row must show the plain-language explanation
	// instead of a cryptic HTTP 403 (36-cloudflare-challenge).
	// preload="none" keeps the PLAYER from hitting the gate itself.
	write('cloudflare.html', 'Cloudflare-protected video', `
		<h1>Cloudflare-protected video</h1>
		<video id="v1" controls preload="none" src="/cloudflare/video.mp4" width="360"></video>`);

	// The Bunny Shield anti-bot interstitial field case (pimpbunny.com):
	// the page's < video> plays, but every extension fetch gets the
	// "Establishing a secure connection ..." challenge page (41).
	write('bunny-shield.html', 'Bunny Shield-protected video', `
		<h1>Bunny Shield-protected video</h1>
		<video id="v1" controls preload="none" src="/bunny-shield/video.mp4" width="360"></video>`);

	// The "short-lived admission token expired mid-download" case: the HLS
	// stream's SEGMENT urls route through the server's counter-gated /expire
	// endpoint. preload="none" keeps the PLAYER from fetching the segments
	// itself (it would consume the budget and pollute the assertion) — only
	// the EXTENSION's download draws on it.
	write('tokenexpiry.html', 'Token expiry video page', `
		<h1>Short-lived token stream</h1>
		<video id="v1" controls preload="none" src="/tokenexpiry/master.m3u8" width="360"></video>`);

	// The "JWT admission token expires mid-download" case: a fMP4-over-HLS
	// stream whose URL carries a short-lived JWT admission token (?tk=...).
	// The token expires ~10 s after each admission; the server then 403s
	// every gated request (manifest AND segments) until the page RE-ADMITs
	// (~14 s) and the fresh token is minted. The extension's token-family
	// accumulation must ride out 2-3 expiries and still land ONE complete
	// file.
	//
	// The page drives the token lifecycle itself (a real player re-admits
	// on a timer): admit -> fetch the manifest with ?tk=<token> -> the
	// <video> src is set ONCE (the popup reads video.src for the manifest
	// URL) -> every ~14 s re-admit and re-fetch the manifest so the MAIN-
	// world hook sees a FRESH token (exp changed) and the worker resumes
	// the family. The manifest fetch MUST use an ABSOLUTE URL: the hook's
	// family key resolves relative URLs against a placeholder origin, so
	// a relative fetch would key differently from the popup's absolute
	// video.src and the resume would find no entry.
	// The cadence is PARAMETERIZED (?ttl=, ?reAdmit=) so a test can drive the
	// field race: two re-admissions ~4 s apart arriving while the original
	// page-context walk is still in flight (?reAdmit=4000&ttl=10).
	write('tokenadmit.html', 'Token admission video page', `
		<h1>Short-lived JWT admission stream</h1>
		<video id="v1" controls preload="none" width="360"></video>
		<script>
			const v = document.getElementById('v1');
			const Q = new URLSearchParams(location.search);
			const TTL = Number(Q.get('ttl') || 10);
			const RE_ADMIT = Number(Q.get('reAdmit') || 14000);
			let admitted = false;
			async function admit() {
				const res = await fetch('/tokenadmit/admit?ttl=' + TTL);
				return (await res.json()).token;
			}
			async function manifestUrl(tk) {
				// ABSOLUTE origin + path: the family key is derived from the
				// popup's video.src (absolute) and must match.
				return location.origin + '/tokenadmit/master.m3u8?tk=' + encodeURIComponent(tk);
			}
			async function refreshManifest() {
				const tk = await admit();
				// A plain fetch (not a Request object) with an absolute URL:
				// the MAIN-world hook observes it, sees the fresh exp, and
				// posts the refresh the worker needs to resume.
				await fetch(await manifestUrl(tk));
			}
			admit().then(async (tk) => {
				// The <video> src: the ABSOLUTE manifest URL with the CURRENT
				// token. The player has preload="none" and never fetches it —
				// the popup reads it as the row's manifest source.
				v.src = await manifestUrl(tk);
				admitted = true;
				// The re-admit timer: a real player re-admits while the page
				// is open; each re-admit mints a fresh exp, which is what
				// triggers the extension's family resume.
				setInterval(() => { refreshManifest().catch(() => {}); }, RE_ADMIT);
			}).catch(() => {});
		</script>`);

	// The RENDITION-ONLY token rotation (the field case that hung the walk):
	// the player sets the manifest src ONCE and NEVER re-fetches the master
	// playlist — every re-admit rides a rendition-shaped URL (/tokenadmit/rend/
	// 0, a DIFFERENT token family key) carrying a fresh token with the SAME
	// stable identity claims (admission_epoch + members[0].video_id). Only
	// identity-based cross-shape matching can re-arm the download family
	// from these observations. ?ttl= shortens the token; ?reAdmit= the
	// rotation cadence. A stale-src variant: open with a ttl shorter than the
	// test's pre-click wait, so the download starts on a DEAD token and the
	// admission ledger's fresh rendition token is the only way through.
	write('tokenrendition.html', 'Rendition token rotation page', `
		<h1>Rendition-only token rotation</h1>
		<video id="v1" controls preload="none" width="360"></video>
		<script>
			const v = document.getElementById('v1');
			const Q = new URLSearchParams(location.search);
			const TTL = Number(Q.get('ttl') || 10);
			const RE_ADMIT = Number(Q.get('reAdmit') || 5000);
			async function admit() {
				const res = await fetch('/tokenadmit/admit?ttl=' + TTL);
				return (await res.json()).token;
			}
			admit().then(async (tk) => {
				// The row's manifest source with the INITIAL token — fetched
				// ONCE, never again by this page.
				v.src = location.origin + '/tokenadmit/master.m3u8?tk=' + encodeURIComponent(tk);
				// The re-admit timer: a rendition-shaped fetch with a fresh
				// token (same identity claims, different URL family key).
				setInterval(async () => {
					try {
						const fresh = await admit();
						await fetch(location.origin + '/tokenadmit/rend/0?tk=' + encodeURIComponent(fresh));
					} catch { /* the page must never break the test */ }
				}, RE_ADMIT);
			}).catch(() => {});
		</script>`);

	// The server FORCES its own name: /cd serves the file's bytes under a
	// Content-Disposition header ("server-forced-name.mp4"). The page's
	// own title is the name the extension must pin and land on disk
	// instead.
	write('cd.html', 'Content-Disposition video page', `
		<h1>Forced Name CD</h1>
		<video id="v1" controls preload="none" src="/cd?file=video-silent.mp4" width="360"></video>`);

	// The "title-token" candidate level: the player is labelled by an
	// element whose class names a title (the "video-title" family) —
	// scored EXACTLY like an h1 heading, so the label above the player
	// inside the player's own wrapper must beat the page's h1.
	// titletoken.html is the positive case; subtitle.html is the negative
	// control ("subtitle" contains the substring "title" but is not a
	// title element — word-level matching must reject it).
	write('titletoken.html', 'Title token page', `
		<h1>Library of clips</h1>
		<div class="player-wrap">
			<div class="video-title">Sunset Timelapse over the Bay</div>
			<video id="v1" controls src="/media/video-withaudio.mp4" width="360"></video>
		</div>`);

	write('subtitle.html', 'Subtitle decoy page', `
		<h1>Documentary about birds</h1>
		<div class="subtitle">A very misleading label</div>
		<video id="v1" controls src="/media/video-withaudio.mp4" width="360"></video>`);

	// A video with actual WebVTT subtitles (for the subtitle save feature)
	write('subs.html', 'Video with subtitles', `
		<h1>Subtitled video</h1>
		<video id="v1" controls src="/media/video-withaudio.mp4" width="360">
			<track kind="subtitles" src="/media/subs-en.vtt" srclang="en" label="English" default>
		</video>`);

	// Shadow-DOM players (the extension must discover <video> elements in
	// OPEN shadow roots, not just the light DOM):
	//   host1 — the player's <video> lives in an open shadow root present
	//           from page load (the content script's initial walk finds it),
	//           labelled by a .player-title INSIDE the shadow tree;
	//   host2 — bare at load; the TEST attaches its shadow root + player
	//           AFTER the first scan (attachShadow changes no light-DOM
	//           node, so only the periodic shadow re-walk can find it);
	//   host3 — the shadow root exists from load but is EMPTY; the TEST
	//           appends the player into it later (the shadow root's own
	//           MutationObserver must catch the addition).
	// Closed shadow roots are sealed away from scripts by design — no
	// extension can see them — so they are not part of the fixtures.
	write('shadow.html', 'Shadow DOM video page', `
		<h1>Shadow DOM players</h1>
		<div id="host1"></div>
		<div id="host2"></div>
		<div id="host3"></div>
		<script>
		(function () {
			function player() {
				return '<div class="player-wrap">' +
					'<div class="player-title">Shadow Stream One</div>' +
					'<video controls width="360" src="/media/video-withaudio.mp4"></video>' +
					'</div>';
			}
			var sr1 = document.getElementById('host1').attachShadow({ mode: 'open' });
			sr1.innerHTML = player();
			var sr3 = document.getElementById('host3').attachShadow({ mode: 'open' });
			sr3.innerHTML = '<div class="player-wrap"></div>';
		})();
		</script>`);

	/* Site-specific extractor fixtures: pages that mimic YouTube's and
	   Vimeo's player global shapes, so the extractor scripts can be tested
	   end-to-end. These are NOT the real platforms — they are minimal
	   facsimiles that expose the same globals the extractors read. (Twitch
	   has no fixture: no extractor, no stable global — see the note below.) */

	// YouTube: window.ytInitialPlayerResponse with streamingData.formats and
	// streamingData.adaptiveFormats (direct googlevideo.com URLs).
	write('youtube.html', 'YouTube-like page', `
		<h1>YouTube extractor fixture</h1>
		<video id="v1" controls width="360"></video>
		<script>
		(function () {
			// Mimic YouTube's player response shape.
			window.ytInitialPlayerResponse = {
				videoDetails: {
					videoId: 'test123',
					title: 'Test Video Title',
					author: 'Test Channel',
					lengthSeconds: '180',
					shortDescription: 'A test video description.'
				},
				streamingData: {
					formats: [
						{
							url: '/media/video-withaudio.mp4',
							mimeType: 'video/mp4; codecs="avc1.4d001f, mp4a.40.2"',
							bitrate: 1200000,
							qualityLabel: '720p',
							contentLength: '12345678',
							audioQuality: 'AUDIO_QUALITY_MEDIUM'
						}
					],
					adaptiveFormats: [
						{
							url: '/media/video-silent.mp4',
							mimeType: 'video/mp4; codecs="avc1.4d001f"',
							bitrate: 800000,
							qualityLabel: '480p',
							contentLength: '8765432',
							audioQuality: 'AUDIO_QUALITY_NONE'
						},
						{
							url: '/media/video-withaudio.mp4',
							mimeType: 'audio/mp4; codecs="mp4a.40.2"',
							bitrate: 128000,
							qualityLabel: 'AUDIO_QUALITY_MEDIUM',
							contentLength: '1234567',
							audioQuality: 'AUDIO_QUALITY_MEDIUM'
						}
					]
				}
			};
			// Also set the video's src so the generic scan finds it too.
			document.getElementById('v1').src = '/media/video-withaudio.mp4';
		})();
		</script>`);

	// Vimeo: window.player.config with files.progressive, files.dash, files.hls.
	write('vimeo.html', 'Vimeo-like page', `
		<h1>Vimeo extractor fixture</h1>
		<video id="v1" controls width="360"></video>
		<script>
		(function () {
			// Mimic Vimeo's player config shape.
			window.player = {
				config: {
					video: {
						id: 456789,
						title: 'Vimeo Test Video',
						owner: { name: 'Vimeo Test Owner' },
						duration: 240
					},
					files: {
						progressive: [
							{
								url: '/media/video-withaudio.mp4',
								mime: 'video/mp4',
								quality: '720p',
								size: 12345678
							}
						],
						dash: {
							url: '/dash/stream.mpd',
							codecs: 'avc1.4d001f'
						},
						hls: {
							url: '/hls/master.m3u8'
						}
					}
				}
			};
			document.getElementById('v1').src = '/media/video-withaudio.mp4';
		})();
		</script>`);

	// Twitch gets NO fixture page and no extractor: it exposes no stable
	// global for the stream URLs (the player fetches them through its own
	// signed, expiring API calls), and its MSE streams are recorded by the
	// generic MediaSource capture path — pinned end-to-end by
	// 10-mse-disk / 16-cmaf on the plain MSE fixture pages.
}

/** Generate every media asset; returns the assets dir. */
export function generateMedia({ force = false } = {}) {
	const A = paths.assetsDir;
	const media = path.join(A, 'media');
	const hls = path.join(A, 'hls');
	const dash = path.join(A, 'dash');
	const mse = path.join(A, 'mse');
	const cmaf = path.join(A, 'cmaf');
	const mpeg2 = path.join(A, 'mpeg2');

	const withAudio = path.join(media, 'video-withaudio.mp4');
	const silent = path.join(media, 'video-silent.mp4');
	const large = path.join(media, 'video-large.mp4');

	if (force) fs.rmSync(A, { recursive: true, force: true });

	const need = (f) => !(fs.existsSync(f) && fs.statSync(f).size > 0);
	if (need(withAudio)) makeMp4(withAudio, { audio: true, duration: 3, size: '640x360' });
	if (need(silent)) makeMp4(silent, { audio: false, duration: 2, size: '640x360' });
	if (need(large)) makeMp4(large, { audio: true, duration: 15, size: '640x360', rate: 10 });

	if (force || need(path.join(hls, 'master.m3u8')) || !fs.existsSync(path.join(hls, 'seg-01.ts'))) {
		fs.rmSync(hls, { recursive: true, force: true });
		makeHls(hls, withAudio);
	}
	if (force || need(path.join(dash, 'stream.mpd'))) {
		fs.rmSync(dash, { recursive: true, force: true });
		makeDash(dash, silent);
	}
	if (force || need(path.join(mse, 'init.mp4')) || !fs.existsSync(path.join(mse, 'seg-1.m4s'))) {
		fs.rmSync(mse, { recursive: true, force: true });
		makeMse(mse, withAudio);
	}
	// The SEEK-HOLE player case (field round 3): ~8 s fragmented A/V stream + info.json.
	const seekhole = path.join(A, 'seekhole');
	if (force || need(path.join(seekhole, 'init.mp4')) || !fs.existsSync(path.join(seekhole, 'seg-0.m4s'))) {
		fs.rmSync(seekhole, { recursive: true, force: true });
		makeSeekhole(seekhole);
	}
	// The MULTI-TRACK case: separate video + audio fMP4 tracks (the
	// separate-buffer MSE shape the multi-track badge is pinned by).
	const mt = path.join(A, 'mt');
	if (force || need(path.join(mt, 'video-init.mp4')) || !fs.existsSync(path.join(mt, 'audio-seg-1.m4s'))) {
		fs.rmSync(mt, { recursive: true, force: true });
		makeMultiTrack(mt, withAudio);
	}
	if (force || need(path.join(cmaf, 'master.m3u8'))) {
		fs.rmSync(cmaf, { recursive: true, force: true });
		makeCmaf(cmaf);
	}
	if (force || need(path.join(mpeg2, 'master.m3u8'))) {
		fs.rmSync(mpeg2, { recursive: true, force: true });
		makeMpeg2Hls(mpeg2, withAudio);
	}
	// The token-expiry case: an HLS stream whose SEGMENT urls route through
	// the server's counter-gated /expire endpoint (the "short-lived admission
	// token expired mid-download" field case). Reuses the HLS fixture's TS
	// segments; the playlists are rewritten to point the segments at /expire.
	const tokenExpiry = path.join(A, 'tokenexpiry');
	if (force || need(path.join(tokenExpiry, 'master.m3u8'))) {
		fs.rmSync(tokenExpiry, { recursive: true, force: true });
		makeTokenExpiryHls(tokenExpiry, hls);
	}
	// The slow-HLS case: playlists whose segments route through /slow — the
	// wide in-flight window the popup-reopen spec needs.
	const slowHls = path.join(A, 'slowhls');
	if (force || need(path.join(slowHls, 'master.m3u8'))) {
		fs.rmSync(slowHls, { recursive: true, force: true });
		makeSlowHls(slowHls, hls);
	}
	// The token-ADMISSION case (26-token-expiry accumulation test): a
	// dedicated ~31.5 s walk across many 10 s token lifetimes. init.mp4 +
	// seg<i>.m4s on disk; the /tokenadmit endpoint serves them with the
	// JWT admission token (the manifest itself is DYNAMIC — not a file).
	const tokenAdmit = path.join(A, 'tokenadmit');
	if (force || need(path.join(tokenAdmit, 'init.mp4')) || !fs.existsSync(path.join(tokenAdmit, 'seg0.m4s'))) {
		fs.rmSync(tokenAdmit, { recursive: true, force: true });
		makeTokenAdmit(tokenAdmit);
	}
	// Gated copies (the hotlink / header gates): the same bytes under the
	// gated paths — the pages reference only the gated URLs.
	const gatedHls = path.join(A, 'gated', 'hls');
	const gatedHdr = path.join(A, 'gatedhdr');
	if (force || need(path.join(gatedHls, 'master.m3u8'))) {
		fs.rmSync(path.join(A, 'gated'), { recursive: true, force: true });
		copyTree(hls, gatedHls);
	}
	if (force || !fs.existsSync(path.join(gatedHdr, 'hls', 'master.m3u8'))
			|| !fs.existsSync(path.join(gatedHdr, 'mse', 'init.mp4'))) {
		fs.rmSync(gatedHdr, { recursive: true, force: true });
		copyTree(hls, path.join(gatedHdr, 'hls'));
		copyTree(mse, path.join(gatedHdr, 'mse'));
	}
	// The NO-CORS referer gate's files (32-gated-noacao + the
	// gated-STREAM twin 33-gated-stream-noacao): a plain MP4 (the
	// direct-URL field case — erome: the video plays, every
	// extension-identity download 403s) AND the HLS/DASH trees (the
	// page-context manifest read is CORS-blocked there too, so only the
	// worker's Referer-injected fetches can pass).
	const gatedNoAcao = path.join(A, 'gatednoacao');
	if (force || !fs.existsSync(path.join(gatedNoAcao, 'video.mp4'))
			|| !fs.existsSync(path.join(gatedNoAcao, 'hls', 'master.m3u8'))
			|| !fs.existsSync(path.join(gatedNoAcao, 'dash', 'stream.mpd'))) {
		fs.rmSync(gatedNoAcao, { recursive: true, force: true });
		fs.mkdirSync(gatedNoAcao, { recursive: true });
		fs.copyFileSync(path.join(media, 'video-withaudio.mp4'), path.join(gatedNoAcao, 'video.mp4'));
		copyTree(hls, path.join(gatedNoAcao, 'hls'));
		copyTree(dash, path.join(gatedNoAcao, 'dash'));
	}
	// Generate a simple WebVTT subtitle file for the subs.html fixture
	const subsDir = path.join(A, 'media');
	const subsFile = path.join(subsDir, 'subs-en.vtt');
	if (need(subsFile)) {
		fs.writeFileSync(subsFile, [
			'WEBVTT',
			'',
			'00:00:00.000 --> 00:00:01.000',
			'Hello, this is a test subtitle.',
			'',
			'00:00:01.000 --> 00:00:02.000',
			'This is the second line.',
			'',
			'00:00:02.000 --> 00:00:03.000',
			'Thank you for watching.',
			'',
		].join('\n'), 'utf8');
	}

	makePages(A);
	return A;
}
