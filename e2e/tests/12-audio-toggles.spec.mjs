/* The row's two audio options are mutually exclusive, expressed by
   disabling: selecting one greys out (disables) the other, and unchecking
   the selected one re-enables it — so a video always has exactly one
   primary output. Also pins the renamed labels. */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';
import { paths } from '../helpers/paths.mjs';

const en = JSON.parse(fs.readFileSync(path.join(paths.repo, '_locales', 'en', 'messages.json'), 'utf8'));

test('the audio toggles rename and disable each other', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { language: 'en', showAdvanced: true }); // the toggles ARE the test's subject
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	const only = row.locator('.audio-toggle input');
	const also = row.locator('.also-toggle input');

	// The renamed labels.
	expect(await row.locator('.audio-toggle span').textContent()).toBe(en.popAudioToggle.message);
	expect(await row.locator('.also-toggle span').textContent()).toBe(en.popAlsoToggle.message);

	// Both are offered initially (the video is not known to be silent).
	await expect(only).toBeEnabled();
	await expect(also).toBeEnabled();
	await expect(only).not.toBeChecked();
	await expect(also).not.toBeChecked();

	// Selecting "Only Audio" greys out (disables) "Also Save Audio".
	await only.check();
	await expect(only).toBeChecked();
	await expect(also).not.toBeChecked();
	await expect(also).toBeDisabled();

	// Unchecking "Only Audio" re-enables "Also Save Audio".
	await only.uncheck();
	await expect(also).toBeEnabled();

	// Selecting "Also Save Audio" disables "Only Audio".
	await also.check();
	await expect(also).toBeChecked();
	await expect(only).not.toBeChecked();
	await expect(only).toBeDisabled();
});
