/* Unit tests — shared/naming.js (the filename rules).
   Standalone Node script, no dependencies, no browser: loads the classic
   script into this realm with vm.runInThisContext and exercises the pure
   functions. Run directly:  node tools/test-naming.mjs
   Exit code 0 = all passed, 1 = at least one failure. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../shared/naming.js', import.meta.url);
vm.runInThisContext(readFileSync(SRC, 'utf8'), { filename: 'shared/naming.js' });
const N = globalThis.PageVideoDlNaming;

let pass = 0, fail = 0;
function ok(cond, label) {
	if (cond) { pass++; console.log('ok   ' + label); }
	else { fail++; console.log('FAIL ' + label); }
}
function eq(actual, expected, label) {
	const a = JSON.stringify(actual), e = JSON.stringify(expected);
	ok(a === e, label + (a === e ? '' : `  (got ${a}, want ${e})`));
}

/* ---------------- sanitizeFilename ---------------- */
eq(N.sanitizeFilename('bad/name'), 'bad_name', 'sanitize: slash -> underscore');
eq(N.sanitizeFilename('a?"b'), 'a_b', 'sanitize: adjacent forbidden chars collapse to one _');
eq(N.sanitizeFilename('a\\b/c:d*e?f<g>h|i'), 'a_b_c_d_e_f_g_h_i', 'sanitize: every Windows-forbidden char replaced');
eq(N.sanitizeFilename('  spaced   out  '), 'spaced out', 'sanitize: whitespace collapsed + trimmed');
eq(N.sanitizeFilename('name...   '), 'name', 'sanitize: trailing dots/spaces stripped (Windows)');
eq(N.sanitizeFilename('x'.repeat(200)).length, 150, 'sanitize: capped at 150 chars');
eq(N.sanitizeFilename(null), '', 'sanitize: null -> empty string');
eq(N.sanitizeFilename(''), '', 'sanitize: empty stays empty');
// Invisible spoofing characters are DROPPED (not renamed to '_'): a bidi
// override in a page title must not be able to make "gpj.exe" display as
// "exe.jpgp", and zero-width chars must not smuggle past the reserved check.
eq(N.sanitizeFilename('vid\u202Eexe.mp4'), 'videxe.mp4', 'sanitize: bidi override dropped');
eq(N.sanitizeFilename('vi\u200Bd\u200Fname.mp4'), 'vidname.mp4', 'sanitize: zero-width chars dropped');
eq(N.sanitizeFilename('\uFEFFtitle.mp4'), 'title.mp4', 'sanitize: BOM dropped');
eq(N.sanitizeFilename('so\u00AD' + 'd.mp4'), 'sod.mp4', 'sanitize: soft hyphen dropped');

/* ---------------- usableBase (forbidden + reserved names) ---------------- */
eq(N.usableBase('file'), null, 'usableBase: the name "file" is never used');
eq(N.usableBase('con.txt'), null, 'usableBase: reserved device name with extension rejected');
eq(N.usableBase('CON'), null, 'usableBase: reserved check is case-insensitive');
eq(N.usableBase('lpt1'), null, 'usableBase: LPT1 rejected');
eq(N.usableBase('com9'), null, 'usableBase: COM9 rejected');
eq(N.usableBase('com10'), 'com10', 'usableBase: com10 is NOT a reserved device name');
eq(N.usableBase('nul'), null, 'usableBase: NUL rejected');
// Windows rejects the DOS device names REGARDLESS of the extension — and
// multi-extension forms too ("con.mp4.txt" is as dead as "con"): EVERY
// trailing extension is stripped before the check.
eq(N.usableBase('con.mp4.txt'), null, 'usableBase: reserved base behind TWO extensions rejected');
eq(N.usableBase('NUL.tar.gz'), null, 'usableBase: NUL.tar.gz rejected (case + multi-ext)');
eq(N.usableBase('aux.mp4'), null, 'usableBase: AUX rejected with an extension');
eq(N.usableBase('good name.mp4'), 'good name.mp4', 'usableBase: ordinary name passes through');
eq(N.usableBase('   '), null, 'usableBase: whitespace-only -> null');

/* ---------------- extensionFor ---------------- */
eq(N.extensionFor('video/mp4'), 'mp4', 'extensionFor: video/mp4 -> mp4');
eq(N.extensionFor('VIDEO/MP4; codecs=avc1.42'), 'mp4', 'extensionFor: case + codec params ignored');
eq(N.extensionFor('video/webm'), 'webm', 'extensionFor: webm');
eq(N.extensionFor('application/json'), null, 'extensionFor: unknown mime -> null');
eq(N.extensionFor(null), null, 'extensionFor: null mime -> null');

/* ---------------- nameWithExt ---------------- */
eq(N.nameWithExt('movie', 'mp4'), 'movie.mp4', 'nameWithExt: appends the extension when missing');
eq(N.nameWithExt('movie.mkv', 'mp4'), 'movie.mkv', 'nameWithExt: keeps an existing extension');
eq(N.nameWithExt('con', 'mp4'), null, 'nameWithExt: reserved name -> null');
eq(N.nameWithExt('', 'mp4'), null, 'nameWithExt: empty name -> null');

/* ---------------- swapExtension ---------------- */
eq(N.swapExtension('movie.mp4', 'wav'), 'movie.wav', 'swapExtension: swaps the extension');
eq(N.swapExtension('no-ext', 'wav'), 'no-ext.wav', 'swapExtension: appends when missing');
eq(N.swapExtension('', 'mp3'), 'audio.mp3', 'swapExtension: empty stem -> "audio" by default');
eq(N.swapExtension('', 'ts', 'video'), 'video.ts', 'swapExtension: the fallback stem is configurable');

/* ---------------- fitRelativePath (the MAX_PATH budget) ---------------- */
{
	const short = 'folder/site/movie.mp4';
	eq(N.fitRelativePath(short), short, 'fitRelativePath: a short path passes through untouched');
	// Over-long names are truncated in their STEM; the extension survives.
	const longName = 'a'.repeat(300) + '.mp4';
	const fitted = N.fitRelativePath(longName);
	eq(fitted.length, N.MAX_RELATIVE_PATH, 'fitRelativePath: capped at MAX_RELATIVE_PATH');
	ok(fitted.endsWith('.mp4'), 'fitRelativePath: the extension survives the truncation');
	// Folder segments are never touched (user-configured, already sanitized).
	const deep = ('d/'.repeat(60)) + 'b'.repeat(300) + '.mp4';
	const fittedDeep = N.fitRelativePath(deep);
	ok(fittedDeep.startsWith('d/'.repeat(60)), 'fitRelativePath: the folder prefix is kept verbatim');
	eq(fittedDeep.length, Math.min(N.MAX_RELATIVE_PATH, deep.length), 'fitRelativePath: total length respects the budget');
	// A path with no extension keeps its (truncated) stem.
	const noExt = N.fitRelativePath('c'.repeat(300));
	eq(noExt.length, N.MAX_RELATIVE_PATH, 'fitRelativePath: an extension-less name is truncated too');
}

/* ---------------- baseNameFromUrl ---------------- */
eq(N.baseNameFromUrl('https://x.com/a%20b.mp4'), 'a b.mp4', 'baseNameFromUrl: percent-decoded');
eq(N.baseNameFromUrl('blob:https://x.com/abc'), null, 'baseNameFromUrl: blob: is not a source file name');
eq(N.baseNameFromUrl('data:video/mp4;base64,AAA'), null, 'baseNameFromUrl: data: -> null');
eq(N.baseNameFromUrl('https://x.com/stream'), null, 'baseNameFromUrl: no extension -> null');
eq(N.baseNameFromUrl('https://x.com/' + 'v'.repeat(130) + '.mp4'), null, 'baseNameFromUrl: over-long segment -> null');
eq(N.baseNameFromUrl('not a url'), null, 'baseNameFromUrl: invalid URL -> null');

/* ---------------- formatDuration / formatBytes ---------------- */
eq(N.formatDuration(65), '1:05', 'formatDuration: m:ss');
eq(N.formatDuration(3661), '1:01:01', 'formatDuration: h:mm:ss');
eq(N.formatDuration(59.6), '1:00', 'formatDuration: rounds');
eq(N.formatBytes(0), '0.0 B', 'formatBytes: zero');
eq(N.formatBytes(1023), '1023 B', 'formatBytes: bytes');
eq(N.formatBytes(1024), '1.0 KB', 'formatBytes: one decimal under 100');
eq(N.formatBytes(150 * 1024 * 1024), '150 MB', 'formatBytes: rounds at >= 100');

/* ---------------- buildFilename (the four built-in rules, in order) ---------------- */
const ctxEmpty = {};
eq(N.buildFilename({ titleFromPage: true, title: 'Real Title', mime: 'video/mp4' }, ctxEmpty),
	'Real Title.mp4', 'buildFilename rule 1: the page title wins');
eq(N.buildFilename({ titleFromPage: true, title: 'con', kind: 'blob' }, { tabTitle: 'Tab' }),
	'Tab.mp4', 'buildFilename: a forbidden page title falls through to the next rule');
eq(N.buildFilename({ kind: 'url', src: 'https://h.com/movie.mkv', mime: null }, { tabTitle: 'Tab' }),
	'movie.mkv', 'buildFilename rule 2: the source file name (linked files only)');
eq(N.buildFilename({ kind: 'blob', src: 'blob:https://h.com/x', mime: 'video/mp4' }, { tabTitle: 'Tab Title' }),
	'Tab Title.mp4', 'buildFilename rule 3: the tab title (a blob: stream has no file name)');
// Rule 4: hostname + timestamp — assert the shape, not the clock.
{
	const name = N.buildFilename({ mime: 'video/mp4' }, { tabHostname: 'Example.com' });
	ok(/^Example\.com-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.mp4$/.test(name), 'buildFilename rule 4: hostname-timestamp.' + name);
	const noHost = N.buildFilename({}, {});
	ok(/^video-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.mp4$/.test(noHost), 'buildFilename rule 4: "video" fallback when there is no host');
}

/* ---------------- expandFilenamePattern ---------------- */
eq(N.expandFilenamePattern({ title: 'My Video', index: 7 }, 'mp4', '{title}-{index}.{ext}', { tabHostname: 'example.com' }),
	'My Video-7.mp4', 'pattern: {title}/{index}/{ext}');
// Each token on its own (sanitization touches some expansions — e.g. ":" in a duration).
eq(N.expandFilenamePattern({ title: 'T' }, 'mp4', '{title}', {}), 'T.mp4', 'pattern: {title}');
eq(N.expandFilenamePattern({}, 'mp4', '{host}', {}), 'video.mp4', 'pattern: {host} falls back to "video"');
eq(N.expandFilenamePattern({ frameHost: 'embed.example.org' }, 'mp4', '{frame}', {}), 'embed.example.org', 'pattern: {frame} — a host that already looks like it has an extension keeps it');
eq(N.expandFilenamePattern({ resolution: '1920x1080' }, 'mp4', '{resolution}', {}), '1920x1080.mp4', 'pattern: {resolution}');
eq(N.expandFilenamePattern({ duration: 65 }, 'mp4', '{duration}', {}), '1_05.mp4', 'pattern: {duration} (the ":" is sanitized to "_")');
eq(N.expandFilenamePattern({ size: 2048 }, 'mp4', '{size}', {}), '2.0 KB.mp4', 'pattern: {size}');
{
	const date = N.expandFilenamePattern({}, 'mp4', '{date}', {});
	const time = N.expandFilenamePattern({}, 'mp4', '{time}', {});
	ok(/^\d{4}-\d{2}-\d{2}\.mp4$/.test(date), 'pattern: {date} shape (' + date + ')');
	ok(/^\d{2}-\d{2}-\d{2}\.mp4$/.test(time), 'pattern: {time} shape (' + time + ')');
}
eq(N.expandFilenamePattern({ title: 'ok' }, 'mp4', '{nope}-{title}', {}), '{nope}-ok.mp4', 'pattern: unknown tokens are kept verbatim');
eq(N.expandFilenamePattern({}, 'webm', '', {}), 'video.webm', 'pattern: an empty pattern falls back to video.<ext>');
eq(N.expandFilenamePattern({ title: 'bad/name' }, 'mp4', '{title}', {}), 'bad_name.mp4', 'pattern: the result is sanitized like the built-in rules');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
