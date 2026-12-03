/* Shadow-DOM players: a <video> inside an OPEN shadow root must be
   discovered, listed (titled from its own shadow tree) and downloadable —
   and players that appear LATER must join the list too:
     - appended into an EXISTING shadow root (its own MutationObserver);
     - a shadow root ATTACHED after the first scan (the periodic shadow
       re-walk is the only thing that can see attachShadow).
   Closed shadow roots are sealed away from scripts by design — no
   extension can see them — so they are out of scope. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';

const rowCount = (popup) => popup.locator('#list .row').count();

test('the popup lists a video inside an open shadow root, titled from its shadow tree', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: false });
	const videoPage = await openVideo('/pages/shadow.html');
	const popup = await openPopup(videoPage);
	// host1's player is the only sourced one at this point (host2 bare,
	// host3's root empty).
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1);

	const row = popup.locator('#list .row').first();
	// The name comes from INSIDE the shadow tree (the .player-title label
	// above the video in the player's own wrapper), not the page's h1.
	await expect(row.locator('.title')).toHaveText(/Shadow Stream One/i);
});

test('a shadow-DOM video downloads end-to-end', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { hideHidden: false });
	const videoPage = await openVideo('/pages/shadow.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected a .mp4 in ' + downloads + ' -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(100_000);
});

test('a player appended into an EXISTING shadow root joins the OPEN list (live mode, no re-scan)', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: false, liveMode: true });
	const videoPage = await openVideo('/pages/shadow.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1);

	// host3's shadow root exists but is empty — a player lands in it now.
	// The shadow root's own MutationObserver must catch the addition and
	// push the row to the OPEN popup — no window.main() re-scan below.
	await videoPage.evaluate(() => {
		const wrap = document.getElementById('host3').shadowRoot.querySelector('.player-wrap');
		const v = document.createElement('video');
		v.controls = true;
		v.setAttribute('width', '360');
		v.src = '/media/video-silent.mp4';
		wrap.appendChild(v);
	});
	await popup.locator('#list .row').nth(1).waitFor({ state: 'visible', timeout: 20000 });
	expect(await rowCount(popup)).toBe(2);
});

test('a shadow root attached LATE is found by the periodic shadow scan', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { hideHidden: false });
	const videoPage = await openVideo('/pages/shadow.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	expect(await rowCount(popup)).toBe(1); // host2 is still bare

	// host2 gets its shadow root (and player) AFTER the initial walk.
	// attachShadow changes no light-DOM node or attribute, so the
	// content script's periodic shadow re-walk is what discovers it.
	await videoPage.evaluate(() => {
		const h = document.getElementById('host2');
		const sr = h.attachShadow({ mode: 'open' });
		sr.innerHTML = '<div class="player-wrap"><video controls width="360" src="/media/video-silent.mp4"></video></div>';
	});

	// Let the scan a few passes, then re-scan from the popup — exactly
	// what a user does by interacting with the list again.
	let rows = 0;
	for (let i = 0; i < 10 && rows < 2; i++) {
		await popup.evaluate(() => window.main()).catch(() => { });
		rows = await popup.locator('#list .row').count().catch(() => 0);
		if (rows < 2) await new Promise((r) => setTimeout(r, 1000));
	}
	expect(rows).toBe(2);
});
