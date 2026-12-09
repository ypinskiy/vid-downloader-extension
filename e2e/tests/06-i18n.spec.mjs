/* i18n: the stored language drives the popup's strings (the dictionaries
   are the real _locales files — this is the live translation, not a stub). */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

const dict = (lang) => JSON.parse(
	fs.readFileSync(path.join(paths.repo, '_locales', lang, 'messages.json'), 'utf8'));

for (const lang of ['fr', 'es', 'uk']) {
	test(`the ${lang} locale is applied to the popup`, async ({ openVideo, openPopup, worker }) => {
		await setSettings(worker, { language: lang, showAdvanced: true }); // the audio-toggle label is checked below
		const m = dict(lang);

		const videoPage = await openVideo('/pages/direct.html');
		const popup = await openPopup(videoPage);
		await waitForRows(popup, 1);

		// The header title, and two button tooltips, all translated.
		expect(await popup.locator('h1').textContent()).toBe(m.popTitle.message);
		expect(await popup.locator('#downloadAll').getAttribute('title')).toBe(m.popDownloadAll.message);
		expect(await popup.locator('#refresh').getAttribute('title')).toBe(m.popRefresh.message);
		// The row's audio toggle label.
		const audioLabel = popup.locator('#list .row').first().locator('.audio-toggle span');
		if (await audioLabel.count()) {
			expect(await audioLabel.textContent()).toBe(m.popAudioToggle.message);
		}
	});
}
