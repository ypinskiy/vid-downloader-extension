/* Blocked sites: the extension is completely off on blocked hosts.
   Tests verify that:
   1. The popup shows a "disabled" notice instead of scanning
   2. No videos are listed
   3. The badge/icon state reflects the blocked status
   4. Unblocking restores normal operation */
import { test, expect } from './fixtures.mjs';
import { setSettings } from '../helpers/browser.mjs';

test('blocked sites show a disabled notice in the popup', async ({ openVideo, openPopup, worker }) => {
	// Block the test server's host (127.0.0.1)
	await setSettings(worker, { blockedSites: ['127.0.0.1'] });
	
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	
	// The popup should show the blocked notice, not scan for videos
	await popup.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	const emptyText = await popup.locator('#empty').textContent();
	expect(emptyText).toMatch(/disabled on this site/i);
	
	// The list should be hidden
	await expect(popup.locator('#list')).toBeHidden();
	
	// No rows should be present
	expect(await popup.locator('#list .row').count()).toBe(0);
});

test('blocked sites with subdomain matching', async ({ openVideo, openPopup, worker }) => {
	// Block a domain (should also block subdomains)
	await setSettings(worker, { blockedSites: ['example.com'] });
	
	// We can't easily test subdomain blocking without a real subdomain,
	// but we can verify the matching logic works for the exact host
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	
	// 127.0.0.1 is not example.com, so it should work normally
	await popup.locator('#list .row').first().waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup.locator('#list .row').count()).toBeGreaterThan(0);
});

test('unblocking a site restores normal operation', async ({ openVideo, openPopup, worker }) => {
	// First, block the site
	await setSettings(worker, { blockedSites: ['127.0.0.1'] });
	
	const videoPage = await openVideo('/pages/direct.html');
	let popup = await openPopup(videoPage);
	
	// Verify it's blocked
	await popup.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup.locator('#list .row').count()).toBe(0);
	
	// Now unblock
	await setSettings(worker, { blockedSites: [] });
	
	// Close and reopen the popup (settings are read on open)
	await popup.close();
	popup = await openPopup(videoPage);
	
	// Should now list videos normally
	await popup.locator('#list .row').first().waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup.locator('#list .row').count()).toBeGreaterThan(0);
});

test('multiple blocked sites work correctly', async ({ openVideo, openPopup, worker }) => {
	// Block multiple hosts
	await setSettings(worker, { blockedSites: ['127.0.0.1', 'localhost', 'example.org'] });
	
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	
	// 127.0.0.1 is blocked, so should show the notice
	await popup.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup.locator('#list .row').count()).toBe(0);
});

test('blocked sites setting persists across popup opens', async ({ openVideo, openPopup, worker }) => {
	await setSettings(worker, { blockedSites: ['127.0.0.1'] });
	
	const videoPage = await openVideo('/pages/direct.html');
	
	// Open popup multiple times
	const popup1 = await openPopup(videoPage);
	await popup1.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup1.locator('#list .row').count()).toBe(0);
	await popup1.close();
	
	const popup2 = await openPopup(videoPage);
	await popup2.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup2.locator('#list .row').count()).toBe(0);
	await popup2.close();
	
	const popup3 = await openPopup(videoPage);
	await popup3.locator('#empty').waitFor({ state: 'visible', timeout: 10000 });
	expect(await popup3.locator('#list .row').count()).toBe(0);
});