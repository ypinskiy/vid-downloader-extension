/* 28 — HLS row metadata: the two field reports on .m3u8 rows.
   1. WRONG FILESIZE: an in-progress MSE capture's byte count is "bytes
      captured so far", not the file's size — it must never show as the
      row's size; and a manifest-as-src row must never probe the
      playlist's Content-Length as the video's size.
   2. FALSE "NO AUDIO": the video SourceBuffer's type lands before the
      audio buffer's — the row must CORRECT itself when the audio buffer
      arrives (the videosMetaChanged push), without a manual refresh,
      and a bare container type must never infer "no audio". */
import { test, expect } from './fixtures.mjs';
import { waitForRows } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

test('an in-progress capture and a manifest src never show a (wrong) size badge', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true }); // badges are advanced-mode chrome

	// (a) The MSE row: the capture is OPEN (no download ran), so the
	// captured bytes are not a file size — no size badge, ever.
	const msePage = await openVideo('/pages/mse.html');
	const popup1 = await openPopup(msePage);
	await waitForRows(popup1, 1);
	const mseRow = popup1.locator('#list .row').first();
	await expect(mseRow.locator('.thumb')).toBeVisible();
	// Give the size probe (and any cache restore) every chance to lie.
	await popup1.waitForTimeout(4000);
	await expect(mseRow.locator('.badge.size'), 'in-progress capture must not show a size').toHaveCount(0);
	// Sanity: the row is real and carries its audio badge (muxed codecs).
	await expect(mseRow.locator('span.badge', { hasText: '♪ audio' }).first(), 'row should show the audio badge').toBeVisible();
	await popup1.close();

	// (b) The manifest-as-src row: the playlist's Content-Length is a few
	// KB — showing it as the video's size is the field's complaint.
	const manPage = await openVideo('/pages/manifestsrc.html');
	const popup2 = await openPopup(manPage);
	await waitForRows(popup2, 1);
	const manRow = popup2.locator('#list .row').first();
	await expect(manRow.locator('.title')).toBeVisible();
	await popup2.waitForTimeout(4000);
	await expect(manRow.locator('.badge.size'), 'a manifest URL must never show the playlist size').toHaveCount(0);
});

test('a late audio buffer corrects the row\'s "no audio" badge without a refresh', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { showAdvanced: true });

	// The fixture adds the VIDEO buffer first (informative codec string →
	// the row's interim "no audio" inference), then the AUDIO buffer ~8 s
	// later. Before the videosMetaChanged push the interim badge stuck
	// forever (rows are snapshots); now the row must flip to "♪ audio".
	const videoPage = await openVideo('/pages/lateaudio.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	const row = popup.locator('#list .row').first();
	// The interim state: the video-only type is informative, so the row
	// (re)paints "no audio" until the audio buffer lands.
	await expect(row.locator('span.badge', { hasText: 'no audio' }).first(),
		'the video-only type should paint the interim "no audio" badge')
		.toBeVisible({ timeout: 8000 });

	// …and the correction arrives on its own (no refresh click): the
	// audio buffer (~6 s) + the content re-walk + the debounced push.
	await expect(row.locator('span.badge', { hasText: '♪ audio' }).first(),
		'the late audio buffer must correct the badge without a refresh')
		.toBeVisible({ timeout: 30000 });
	await expect(row.locator('span.badge', { hasText: 'no audio' }), 'the false badge must be gone').toHaveCount(0);
});