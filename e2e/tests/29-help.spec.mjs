// The help page: the popup's "?" button opens it as a tab, and the page
// carries the keyboard shortcuts and the edge cases worth knowing — the
// expiring-token "stay on the page" rule first among them. Every string is
// i18n'd: the fr pass proves the page translates like the rest of the UI.
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

test('the popup has a Help button that opens the help page', async ({ openVideo, openPopup, ctx }) => {
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const helpBtn = popup.locator('#help');
	await expect(helpBtn).toBeVisible();
	// The tooltip is the label — the glyph is decoration (DESIGN.md).
	await expect(helpBtn).toHaveAttribute('title', 'Help');
	// The help button carries the SAME icon-button treatment as the other
	// header buttons (30×30 glyph square) — it was once missing from the
	// ID selector list that applies it, and fell through to the generic
	// (wide, padded) button rule. Pin the computed size against #settings.
	const sizes = await popup.evaluate(() => {
		const a = document.getElementById('help').getBoundingClientRect();
		const b = document.getElementById('settings').getBoundingClientRect();
		return [a.width, a.height, b.width, b.height];
	});
	expect(sizes[0]).toBeCloseTo(sizes[2], 0);
	expect(sizes[1]).toBeCloseTo(sizes[3], 0);

	const [helpPage] = await Promise.all([
		ctx.context.waitForEvent('page'),
		helpBtn.click()
	]);
	await helpPage.waitForLoadState('domcontentloaded');
	expect(helpPage.url()).toContain('/help/help.html');

	// The shortcuts.
	await expect(helpPage.locator('h1')).toHaveText('Help');
	await expect(helpPage.getByText('Download every video in the list')).toBeVisible();
	await expect(helpPage.getByText('Download the first video in the list')).toBeVisible();
	await expect(helpPage.getByText('Open the popup from any page')).toBeVisible();
	// The key caps render as code chips.
	await expect(helpPage.locator('.key-row code').first()).toHaveText('Ctrl');

	// The edge cases — the expiring-token rule by name.
	await expect(helpPage.getByText('Stay on the page until a download finishes')).toBeVisible();
	await expect(helpPage.getByText(/short-lived token/)).toBeVisible();
	await expect(helpPage.getByText('DRM-protected videos can’t be saved')).toBeVisible();
	await expect(helpPage.getByText('Some players can’t be seen')).toBeVisible();
	await expect(helpPage.getByText('If a download is refused')).toBeVisible();
});

test('the help page follows the interface language (fr)', async ({ openVideo, openPopup, worker, ctx }) => {
	await setSettings(worker, { language: 'fr' });
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const [helpPage] = await Promise.all([
		ctx.context.waitForEvent('page'),
		popup.locator('#help').click()
	]);
	await helpPage.waitForLoadState('domcontentloaded');

	await expect(helpPage.locator('h1')).toHaveText('Aide');
	await expect(helpPage.getByText('Raccourcis clavier')).toBeVisible();
	await expect(helpPage.getByText('Télécharger toutes les vidéos de la liste')).toBeVisible();
	await expect(helpPage.getByText('Restez sur la page jusqu’à la fin du téléchargement')).toBeVisible();
});