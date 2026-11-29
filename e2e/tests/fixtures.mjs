/* Shared fixtures: a real Chromium with the extension loaded, plus helpers
   to open a video page and the popup pointed at it. One fresh isolated
   profile + downloads dir per test (no state leaks, no profile locks). */
import { test as base } from '@playwright/test';
import path from 'node:path';
import { paths, MEDIA_BASE } from '../helpers/paths.mjs';
import { launchContext, rmrf, waitForWorker } from '../helpers/browser.mjs';

export const test = base.extend({
	// The whole browser + extension, per test.
	ctx: async ({}, use) => {
		const ctx = await launchContext();
		await use(ctx);
		await ctx.context.close().catch(() => {});
		if (!process.env.E2E_KEEP_DIRS) {
			rmrf(ctx.profile);
			rmrf(ctx.downloads);
		} else {
			console.log(`[e2e] kept profile=${ctx.profile} downloads=${ctx.downloads}`);
		}
	},

	worker: async ({ ctx }, use) => use(ctx.worker),
	extId: async ({ ctx }, use) => use(ctx.extId),
	downloads: async ({ ctx }, use) => use(ctx.downloads),

	// Open a media page (served by the local media server) and make it the
	// active tab. Accepts a relative path ('/pages/direct.html') or a full URL.
	openVideo: async ({ ctx }, use) => {
		const open = async (pageUrl) => {
			const url = /^https?:/i.test(pageUrl) ? pageUrl : MEDIA_BASE + pageUrl;
			const page = await ctx.context.newPage();
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			await page.bringToFront();
			return page;
		};
		await use(open);
	},

	// Open the extension popup as a tab and (re)scan with the given video
	// tab made active (the popup targets {active:true,currentWindow:true}).
	// The scan is retried a few times: the content script injects at
	// document_idle, so the very first listVideos round can race.
	openPopup: async ({ ctx, extId }, use) => {
		const open = async (videoPage) => {
			const popup = await ctx.context.newPage();
			await popup.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
			// The popup tab is now active; flip it so main() sees the video.
			await videoPage.bringToFront();
			const deadline = Date.now() + 15000;
			let rows = 0;
			while (Date.now() < deadline) {
				await popup.evaluate(() => window.main()).catch(() => {});
				rows = await popup.locator('#list .row').count().catch(() => 0);
				if (rows > 0) break;
				await new Promise((r) => setTimeout(r, 500));
			}
			return popup;
		};
		await use(open);
	},
});

export const expect = test.expect;

/* --- small shared helpers ------------------------------------------------ */

/** Wait until the popup's list has at least N rows. */
export async function waitForRows(popup, n = 1, timeout = 20000) {
	await popup.locator('#list .row').first().waitFor({ state: 'visible', timeout });
	await popup.waitForFunction(
		(count) => document.querySelectorAll('#list .row').length >= count,
		n,
		{ timeout },
	);
}

/** The row's primary action button (Download / Cancel / Retry / Saved). */
export function rowButton(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('button.download');
}

/** Click the row's Download button and wait for a terminal state. */
export async function clickDownload(popup, index = 0) {
	const btn = rowButton(popup, index);
	await btn.click();
}

/** Wait until the row's button is no longer the in-flight "Cancel" state
    (i.e. the transfer settled: done / error / canceled). */
export async function waitForSettled(popup, index = 0, timeout = 90000) {
	await popup.locator('#list .row').nth(index).locator('button.download')
		.waitForFunction((b) => !b.classList.contains('cancel'), undefined, { timeout });
}

/** The settled state class of the row's button: 'done' | 'error' | ''. */
export function settledState(popup, index = 0) {
	return popup.locator('#list .row').nth(index).locator('button.download')
		.evaluate((b) => (b.classList.contains('done') ? 'done'
			: b.classList.contains('error') ? 'error' : ''));
}

export { paths, MEDIA_BASE };
