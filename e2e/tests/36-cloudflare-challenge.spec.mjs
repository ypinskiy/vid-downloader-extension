/* Cloudflare's INTERACTIVE challenge warning: the field gate is
   cf-mitigated=challenge — the "Just a moment..." browser check. It is
   satisfied only by EXECUTING the challenge's JavaScript, so no
   header/cookie/Referer injection (the DNR retry) can ever pass it and no
   strategy can save the download. The product's answer: the worker detects
   the gate (the cf-mitigated header, with the interstitial body as backup)
   and raises the stable ERR_CLOUDFLARE_CHALLENGE code, which the UI layer
   translates — the popup row shows the plain-language explanation and the
   raw machine code never leaks to the user.

   The fixture reproduces the gate exactly (the server's /cloudflare/
   endpoint: 403 + cf-mitigated: challenge + the interstitial body).

   Two tests: the challenge row shows the translated message (and nothing
   saves), and a PLAIN 403 (the /denied fixture) does NOT get the Cloudflare
   message — the detection must not false-positive on non-Cloudflare
   refusals (the 04-controls negative). */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { MEDIA_BASE } from '../helpers/paths.mjs';

/** The gate log entries for the Cloudflare challenge fixture (d='cloudflare'). */
async function cloudflareLog() {
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	return (Array.isArray(st.gatedLog) ? st.gatedLog : []).filter((h) => h && h.d === 'cloudflare');
}

/** The row's download button title (where applyStatusToButton surfaces the error). */
function rowButtonTitle(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('button.download').getAttribute('title');
}

/** The row's visible error line (the .row-error element under the content). */
function rowErrorLine(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('.row-error');
}

test('a Cloudflare-challenged row shows the plain-language warning, not a bare HTTP 403', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/cloudflare.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// The row settles ERROR (no strategy can pass the challenge).
	expect(await settledState(popup, 0)).toBe('error');

	// The row explains WHY in plain language: the translated
	// errCloudflareChallenge message names Cloudflare's browser check.
	// Pre-fix this was the cryptic aggregate ("Direct download failed
	// (...); the page fetch failed too (...); the background fetch failed
	// too: Fetch failed: HTTP 403").
	const title = await rowButtonTitle(popup, 0);
	// The en message names BOTH "Cloudflare" AND "browser check" — the
	// combination is distinctive: the pre-fix aggregate ("Direct download
	// failed (...); ... HTTP 403") names neither.
	expect(title, 'the row must carry the plain-language Cloudflare warning')
		.toMatch(/Cloudflare[\s\S]*browser check|browser check[\s\S]*Cloudflare/i);
	// The raw machine code is a cross-realm signal, never user prose.
	expect(title || '', 'the raw ERR_ code must not leak to the user')
		.not.toMatch(/ERR_CLOUDFLARE_CHALLENGE/);

	// The reason is VISIBLE on the row (not only as a tooltip): the error
	// line carries the same plain-language text.
	const errLine = rowErrorLine(popup, 0);
	await expect(errLine).toBeVisible();
	expect(await errLine.textContent(), 'the row error line must name the challenge')
		.toMatch(/Cloudflare[\s\S]*browser check|browser check[\s\S]*Cloudflare/i);

	// NO Retry button: no retry can ever pass an interactive challenge, so
	// the button is a DISABLED "Failed" label — never an enabled Retry.
	const btn = popup.locator('#list .row').nth(0).locator('button.download');
	expect(await btn.isDisabled(), 'a Cloudflare-challenged row must not offer Retry').toBe(true);
	expect(await btn.textContent(), 'the disabled label is "Failed", not "Retry"')
		.not.toMatch(/Retry/i);

	// Nothing saved: the gate is a wall for every strategy.
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s|wav|webm|mkv)$/i.test(f.name));
	expect(media, 'no media file may be saved -> ' + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(0);

	// The fixture gate really fired (non-vacuous): the extension's attempts
	// were challenged by the /cloudflare/ endpoint.
	const log = await cloudflareLog();
	expect(log.length, 'the /cloudflare/ gate must have been hit').toBeGreaterThan(0);
});

test('a plain 403 (non-Cloudflare) does NOT get the Cloudflare warning', async ({ openVideo, openPopup }) => {
	// Negative control: the /denied fixture is a bare 403 with NO
	// cf-mitigated header and NO challenge body — it must keep the generic
	// error. Without this, a detection bug could paint every refusal as a
	// Cloudflare challenge.
	const videoPage = await openVideo('/pages/denied.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	expect(await settledState(popup, 0)).toBe('error');
	const title = await rowButtonTitle(popup, 0);
	expect(title || '', 'a plain 403 must not be dressed as a Cloudflare challenge')
		.not.toMatch(/Cloudflare/i);

	// The ordinary-error shape is unchanged: the error line shows the
	// reason visibly and Retry stays ENABLED (an ordinary 403 may pass on
	// a retry — a fresh page, a different source).
	const errLine = rowErrorLine(popup, 0);
	await expect(errLine).toBeVisible();
	expect((await errLine.textContent() || '').length, 'the row error line must carry the failure reason')
		.toBeGreaterThan(0);
	const btn = popup.locator('#list .row').nth(0).locator('button.download');
	expect(await btn.isDisabled(), 'an ordinary error keeps the Retry button').toBe(false);
	expect(await btn.textContent()).toMatch(/Retry/i);
});