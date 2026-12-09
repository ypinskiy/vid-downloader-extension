/* Popup reopened mid-download: the row must come back with its
   in-flight controls — Cancel (the download button doubles as it), the
   pause handle and the progress bar — instead of an idle "Download"
   button. The field report: a worker-driven (manifest / HLS) download
   never touches the content script's status snapshot, so a reopened
   popup rendered the row idle while the worker's progress pushes still
   painted the bar — progress visible, controls gone, Download button
   back. The popup probes the worker (getPauseState) for every row at
   render time and restores the in-flight state from the answer. */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState, rowButton } from './fixtures.mjs';
import { collectDownloads } from '../helpers/browser.mjs';

test('reopening the popup mid-manifest-download restores the in-flight controls', async ({ ctx, openVideo, openPopup, worker, downloads }) => {
	const videoPage = await openVideo('/pages/slowhls.html');
	const popup1 = await openPopup(videoPage);
	await waitForRows(popup1, 1);

	await clickDownload(popup1, 0);
	const btn1 = rowButton(popup1, 0);
	// In flight in the FIRST popup: the button is Cancel, the pause is out.
	await btn1.waitForFunction((b) => b.classList.contains('cancel'), undefined, { timeout: 15000 });
	await popup1.locator('.pause-toggle').first().waitFor({ state: 'visible', timeout: 15000 });

	// The user closes the popup mid-download and reopens it later.
	await popup1.close();
	await new Promise((r) => setTimeout(r, 2500)); // segments still streaming via /slow

	const popup2 = await openPopup(videoPage);
	await waitForRows(popup2, 1);

	// The row comes back in the in-flight state: the download button IS
	// the cancel button, and the pause handle is visible. Before the fix
	// the snapshot said idle (the manifest path runs popup -> worker only)
	// and these waits timed out with a bare "Download" button under a
	// live progress bar.
	const btn2 = rowButton(popup2, 0);
	await btn2.waitForFunction((b) => b.classList.contains('cancel'), undefined, { timeout: 15000 });
	await popup2.locator('.pause-toggle').first().waitFor({ state: 'visible', timeout: 15000 });
	await popup2.locator('.progress').first().waitFor({ state: 'visible', timeout: 15000 });

	// The reopened popup still settles the row when the transfer ends
	// (the worker's terminal state push is the ONLY settle for it).
	await waitForSettled(popup2, 0, 90000);
	expect(await settledState(popup2, 0)).toBe('done');

	const saved = await collectDownloads(worker, downloads);
	expect(saved.some((f) => /\.mp4$/i.test(f.name)), 'expected the remuxed .mp4 -> ' + JSON.stringify(saved)).toBeTruthy();
});

test('reopening the popup mid-content-driven download restores the in-flight controls', async ({ openVideo, openPopup }) => {
	// The regression pin for the OTHER half: a content-script-driven
	// download (direct URL) DOES set the content state, and its snapshot
	// already restores the row on reopen — the worker probe must not
	// disturb that (an inactive probe answer never demotes a
	// downloading snapshot).
	const videoPage = await openVideo('/pages/slow.html');
	const popup1 = await openPopup(videoPage);
	await waitForRows(popup1, 1);

	await clickDownload(popup1, 0);
	await rowButton(popup1, 0).waitForFunction((b) => b.classList.contains('cancel'), undefined, { timeout: 15000 });

	await popup1.close();
	await new Promise((r) => setTimeout(r, 1500));

	const popup2 = await openPopup(videoPage);
	await waitForRows(popup2, 1);
	const btn2 = rowButton(popup2, 0);
	await btn2.waitForFunction((b) => b.classList.contains('cancel'), undefined, { timeout: 15000 });
	await popup2.locator('.pause-toggle').first().waitFor({ state: 'visible', timeout: 15000 });
});