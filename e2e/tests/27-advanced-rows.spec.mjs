/* 27 — the "Show advanced options" setting (settings.showAdvanced, OFF by
   default): what the video row renders.
   OFF (the default): the row is minimal — thumbnail, title, the length,
   the download button (and pause/cancel while in flight). None of the
   extra badges or controls is rendered.
   ON: the full row — info badges, audio / full-capture toggles, source
   and quality pickers, rename / thumbnail / subtitle buttons, the
   Download-all select checkbox. */
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

const CONTROL_SELECTORS = [
	'.audio-toggle',      // per-row audio options
	'.also-toggle',
	'.fullcap-toggle',    // stream rows only (blob kind)
	'.row-select',        // Download-all include checkbox
	'.rename-open',       // inline rename button
	'.thumb-save',        // save-thumbnail button
	'.badge.filename',    // filename badge
	'.badge.size',        // size badge (probed async — absent even when ON sometimes)
];

test('rows are minimal by default: no advanced badges or controls', async ({ openVideo, openPopup }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	// The essentials ARE there: thumbnail, title, download button.
	await expect(row.locator('.thumb')).toBeVisible();
	await expect(row.locator('.title')).toBeVisible();
	await expect(row.locator('button.download')).toBeVisible();

	// …and none of the advanced chrome is rendered.
	for (const sel of CONTROL_SELECTORS) {
		await expect(row.locator(sel), `simple row must not render ${sel}`).toHaveCount(0);
	}
});

test('with the option on, the badges and controls come back', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true });

	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	await expect(row.locator('.title')).toBeVisible();
	await expect(row.locator('button.download')).toBeVisible();
	// The advanced chrome returns (a kind badge is always rendered; the
	// audio toggles ride every row that is not KNOWN to be silent).
	await expect(row.locator('.badge').first()).toBeVisible();
	await expect(row.locator('.audio-toggle')).toHaveCount(1);
	await expect(row.locator('.also-toggle')).toHaveCount(1);
	await expect(row.locator('.row-select')).toHaveCount(1);
	await expect(row.locator('.rename-open')).toHaveCount(1);
	await expect(row.locator('.thumb-save')).toHaveCount(1);
});

test('the options page exposes the toggle', async ({ ctx, extId }) => {
	// The settings page carries the checkbox (with its i18n label), and
	// toggling it saves through normalizeSettings like every other control.
	const page = await ctx.context.newPage();
	await page.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded' });
	const box = page.locator('#showAdvanced');
	await expect(box).toBeAttached();
	await expect(page.locator('label[for], .check-label').filter({ hasText: /advanced/i }).first()).toBeAttached();
	await box.check();
	await page.waitForTimeout(500); // the debounced save
	const st = await page.evaluate(() => new Promise((res) => chrome.storage.local.get('settings', res)));
	expect(st.settings.showAdvanced).toBe(true);
	await page.close();
});