/* Transfer control: the one automatic retry of a TRANSIENT failure,
   the no-retry of a hard refusal, cancel, and pause/resume. */
import fs from 'node:fs';
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, downloadStates } from '../helpers/browser.mjs';
import { MEDIA_BASE } from './fixtures.mjs';
import { paths } from '../helpers/paths.mjs';

const status = async () => {
	const r = await fetch(MEDIA_BASE + '/status');
	return r.json();
};

test('a TRANSIENT failure (dropped connection) is retried and the download completes', async ({ openVideo, openPopup, worker, downloads }) => {
	// Arm the flaky endpoint: the next 2 full-GET download attempts are
	// dropped mid-flight (a transient failure). Probes (HEAD/Range) and the
	// player's own requests are served, so the budget maps onto attempts.
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ remaining: 2, consumed: 0 }));

	const videoPage = await openVideo('/pages/flaky.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0, 120000);

	// The chain recovered: the row is DONE and the file is on disk.
	expect(await settledState(popup, 0)).toBe('done');
	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(100_000);

	// And the server really did drop attempts (the failure was real).
	const st = await status();
	expect(st.consumed, 'expected the flaky budget to be consumed').toBeGreaterThanOrEqual(1);
});

test('a hard refusal (403) is NOT retried: the download fails cleanly', async ({ openVideo, openPopup, worker, downloads }) => {
	fs.writeFileSync(paths.flakyStateFile, JSON.stringify({ deniedHits: 0 }));

	const videoPage = await openVideo('/pages/denied.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	await waitForSettled(popup, 0);
	expect(await settledState(popup, 0)).toBe('error');

	// The error carries the whole one-pass chain: the direct download's
	// refusal AND the fallbacks' — a retry would have added delay, not
	// more text.
	const title = await popup.locator('#list .row').first().locator('button.download').getAttribute('title');
	expect(title).toMatch(/403|forbidden/i);

	const saved = await collectDownloads(worker, downloads);
	expect(saved.find((f) => f.state === 'complete'), 'nothing should be complete').toBeUndefined();

	// The server saw the strategy chain's attempts — but a 403 is never
	// retried within a strategy, so each of the three strategies hit it
	// exactly once. The row's size / thumbnail probes ALSO get 403s (and
	// the openPopup fixture's scan retries re-probe), so the total is a
	// bit above 3 — the /status deniedLog keeps the breakdown.
	const st = await status();
	expect(st.deniedHits).toBeGreaterThanOrEqual(3);
	expect(st.deniedHits).toBeLessThanOrEqual(20);
});

test('cancel stops an in-flight download', async ({ openVideo, openPopup, worker }) => {
	const videoPage = await openVideo('/pages/slow.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	const btn = popup.locator('#list .row').first().locator('button.download');
	// In flight: the button turns into the "Cancel" state.
	await btn.waitForFunction((b) => b.classList.contains('cancel'), { timeout: 15000 });
	await new Promise((r) => setTimeout(r, 1500)); // let a few bytes arrive

	// Click again = cancel.
	await btn.click();
	await btn.waitForFunction((b) => !b.classList.contains('cancel'), { timeout: 15000 });

	// Settled as canceled (error state with the cancel message), and the
	// browser download is not complete.
	expect(await settledState(popup, 0)).toBe('error');
	const states = await downloadStates(worker);
	expect(states.find((s) => s.state === 'complete'), 'no complete download').toBeUndefined();
});

test('pause holds the transfer; resume finishes it', async ({ openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/slow.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);

	await clickDownload(popup, 0);
	const row = popup.locator('#list .row').first();
	const btn = row.locator('button.download');
	const pauseBtn = row.locator('.pause-toggle');
	// In flight: the pause handle is visible.
	await btn.waitForFunction((b) => b.classList.contains('cancel'), { timeout: 15000 });
	await pauseBtn.waitFor({ state: 'visible', timeout: 15000 });
	await new Promise((r) => setTimeout(r, 2000)); // a couple of chunks in flight

	// PAUSE.
	await pauseBtn.click();
	await pauseBtn.waitForFunction((b) => b.classList.contains('paused') && b.textContent === '▶', { timeout: 10000 });

	// While paused the transfer is held: the download's byte count is
	// stable across a window in which the server would have kept sending.
	const sizeOf = async () => {
		const states = await downloadStates(worker);
		const inProgress = states.find((s) => s.state === 'in_progress' || s.state === 'complete');
		return inProgress ? inProgress.fileSize : 0;
	};
	const s1 = await sizeOf();
	await new Promise((r) => setTimeout(r, 2500));
	const s2 = await sizeOf();
	expect(s2, 'byte count must not grow while paused').toBe(s1);

	// RESUME: the transfer completes and the whole file is saved.
	await pauseBtn.click();
	await btn.waitForFunction((b) => !b.classList.contains('cancel'), { timeout: 120000 });
	expect(await settledState(popup, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	const mp4 = saved.find((f) => /\.mp4$/i.test(f.name));
	expect(mp4, 'expected the .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
	expect(mp4.size).toBeGreaterThan(1_500_000); // video-large.mp4 is ~1.9 MiB
});
