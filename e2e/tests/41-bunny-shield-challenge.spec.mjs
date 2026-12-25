/* Bunny Shield's INTERACTIVE challenge warning: the field gate is the
   "Establishing a secure connection ..." interstitial (/.bunny-shield/
   assets) served with a 403 and NO cf-mitigated header — so detection
   must be body-based, unlike the Cloudflare header check. It is satisfied
   only by EXECUTING the challenge's JavaScript, so no Referer/Origin/cookie
   injection (the DNR retry, which the field log shows injecting the page's
   Referer AND its bunny_shield_id cookie) can ever pass it. The product's
   answer: the worker detects the gate from the refusal body and raises the
   stable ERR_SHIELD_CHALLENGE code, which the UI layer translates — the
   popup row shows the plain-language explanation and the raw machine code
   never leaks to the user.

   The fixture reproduces the gate exactly (the server's /bunny-shield/
   endpoint: 403 + server PB-UK1-1312 + the interstitial body). */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';
import { MEDIA_BASE } from '../helpers/paths.mjs';

/** The gate log entries for the Bunny Shield fixture (d='bunny-shield'). */
async function shieldLog() {
	const st = await (await fetch(MEDIA_BASE + '/status')).json();
	return (Array.isArray(st.gatedLog) ? st.gatedLog : []).filter((h) => h && h.d === 'bunny-shield');
}

/** The row's download button title (where applyStatusToButton surfaces the error). */
function rowButtonTitle(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('button.download').getAttribute('title');
}

/** The row's visible error line (the .row-error element under the content). */
function rowErrorLine(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('.row-error');
}

test('a Bunny Shield-challenged row shows the plain-language warning, not a bare HTTP 403', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/bunny-shield.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// The row settles ERROR (no strategy can pass the challenge).
	expect(await settledState(popup, 0)).toBe('error');

	// The row explains WHY in plain language: the translated
	// errShieldChallenge message names an anti-bot browser check. Pre-fix
	// this was the cryptic aggregate ("Direct download failed (...); the
	// page fetch failed too (...); the background fetch failed too:
	// Fetch failed: HTTP 403").
	const title = await rowButtonTitle(popup, 0);
	expect(title, 'the row must carry the plain-language anti-bot warning')
		.toMatch(/anti-bot/i);
	// The raw machine code is a cross-realm signal, never user prose.
	expect(title || '', 'the raw ERR_ code must not leak to the user')
		.not.toMatch(/ERR_SHIELD_CHALLENGE/);
	// ...and it must not be mislabelled as the Cloudflare gate.
	expect(title || '', 'a Bunny Shield row must not be dressed as Cloudflare')
		.not.toMatch(/Cloudflare/i);

	// The reason is VISIBLE on the row (not only as a tooltip): the error
	// line carries the same plain-language text.
	const errLine = rowErrorLine(popup, 0);
	await expect(errLine).toBeVisible();
	expect(await errLine.textContent(), 'the row error line must name the challenge')
		.toMatch(/anti-bot/i);

	// NO Retry button: no retry can ever pass an interactive challenge, so
	// the button is a DISABLED "Failed" label — never an enabled Retry.
	const btn = popup.locator('#list .row').nth(0).locator('button.download');
	expect(await btn.isDisabled(), 'a Bunny Shield-challenged row must not offer Retry').toBe(true);
	expect(await btn.textContent(), 'the disabled label is "Failed", not "Retry"')
		.not.toMatch(/Retry/i);

	// Nothing saved: the gate is a wall for every strategy.
	const saved = await collectDownloads(worker, downloads);
	const media = saved.filter((f) => /\.(mp4|ts|m4s|wav|webm|mkv)$/i.test(f.name));
	expect(media, 'no media file may be saved -> ' + JSON.stringify(saved.map((f) => f.name)))
		.toHaveLength(0);

	// The fixture gate really fired (non-vacuous): the extension's attempts
	// were challenged by the /bunny-shield/ endpoint.
	const log = await shieldLog();
	expect(log.length, 'the /bunny-shield/ gate must have been hit').toBeGreaterThan(0);
});
