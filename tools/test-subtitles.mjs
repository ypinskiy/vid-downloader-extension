/* Unit tests — shared/subtitles.js (the WebVTT -> SubRip conversion).
   Standalone Node script, no dependencies, no browser: loads the classic
   script into this realm with vm.runInThisContext and exercises the pure
   functions. Run directly:  node tools/test-subtitles.mjs
   Exit code 0 = all passed, 1 = at least one failure. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../shared/subtitles.js', import.meta.url);
vm.runInThisContext(readFileSync(SRC, 'utf8'), { filename: 'shared/subtitles.js' });
const S = globalThis.PageVideoDlSubtitles;

let pass = 0, fail = 0;
function ok(cond, label) {
	if (cond) { pass++; console.log('ok   ' + label); }
	else { fail++; console.log('FAIL ' + label); }
}
function eq(actual, expected, label) {
	const a = JSON.stringify(actual), e = JSON.stringify(expected);
	ok(a === e, label + (a === e ? '' : `  (got ${a}, want ${e})`));
}

/* ---------------- vttTimeToMs ---------------- */
eq(S.vttTimeToMs('00:00:01.000'), 1000, 'time: h:m:s.mmm');
eq(S.vttTimeToMs('00:01.000'), 1000, 'time: m:s.mmm (no hours)');
eq(S.vttTimeToMs('01:02:03.456'), 3723456, 'time: hours carry');
eq(S.vttTimeToMs('00:00:00.5'), 500, 'time: 1-digit fraction is a decimal fraction (.5 = 500ms)');
eq(S.vttTimeToMs('00:00:00.50'), 500, 'time: 2-digit fraction');
eq(S.vttTimeToMs('00:00:01,250'), 1250, 'time: comma decimal separator (SRT style)');
eq(S.vttTimeToMs('0:00:02.000'), 2000, 'time: 1-digit hours');
eq(S.vttTimeToMs('garbage'), 0, 'time: garbage -> 0 (never throws)');
eq(S.vttTimeToMs(null), 0, 'time: null -> 0');

/* ---------------- vttToSrt: the serializeCuesToVTT shape ---------------- */
{
	// Exactly what content-download.js serializeCuesToVTT produces.
	const vtt = [
		'WEBVTT',
		'',
		'00:00:00.000 --> 00:00:02.000',
		'First line',
		'',
		'00:00:02.000 --> 00:00:04.500',
		'Second',
		'',
	].join('\n');
	eq(S.vttToSrt(vtt), [
		'1',
		'00:00:00,000 --> 00:00:02,000',
		'First line',
		'',
		'2',
		'00:00:02,000 --> 00:00:04,500',
		'Second',
		'',
	].join('\n'), 'srt: the serialized-cues shape converts exactly');
}

/* ---------------- vttToSrt: forgiving parse ---------------- */
{
	const vtt = [
		'WEBVTT',
		'kind: captions',
		'NOTE comment block',
		'',
		'cue-identifier',
		'00:00:01.000 --> 00:00:03.000 line:0 align:start position:10%',
		'text with <b>tags</b>',
		'',
		'NOTE another',
		'',
		'00:01:00.000 --> 01:00:00.000',
		'long',
		'',
	].join('\n');
	const srt = S.vttToSrt(vtt);
	ok(srt.startsWith('1\n00:00:01,000 --> 00:00:03,000\ntext with <b>tags</b>'),
		'srt: header / NOTE / cue identifier skipped, cue settings dropped');
	ok(srt.includes('2\n00:01:00,000 --> 01:00:00,000\nlong'),
		'srt: hours beyond 24 carry into the next component correctly');
}

/* ---------------- vttToSrt: multi-line cue text ---------------- */
{
	const vtt = 'WEBVTT\n\n00:00.000 --> 00:05.000\nline one\nline two\n';
	eq(S.vttToSrt(vtt), '1\n00:00:00,000 --> 00:00:05,000\nline one\nline two\n',
		'srt: multi-line cue text kept verbatim');
}

/* ---------------- vttToSrt: degenerate input ---------------- */
eq(S.vttToSrt(''), '', 'srt: empty string -> empty string');
eq(S.vttToSrt(null), '', 'srt: null -> empty string');
eq(S.vttToSrt('WEBVTT\n\n'), '', 'srt: header only -> empty string');
eq(S.vttToSrt('no timestamps at all\njust text'), '', 'srt: no cue -> empty string');

/* ---------------- vttToSrt: CRLF + blank-line cue ending ---------------- */
{
	const vtt = 'WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\na\r\n\r\n\r\n00:00:03.000 --> 00:00:04.000\r\nb\r\n';
	eq(S.vttToSrt(vtt), '1\n00:00:01,000 --> 00:00:02,000\na\n\n2\n00:00:03,000 --> 00:00:04,000\nb\n',
		'srt: CRLF input, blank line ends a cue');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
