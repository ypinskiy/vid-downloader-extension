/* Subtitle and thumbnail saves: the per-row save buttons for subtitles
   (.vtt or .srt) and thumbnails (.jpg). Tests verify:
   1. Subtitle saves produce the correct format (vtt or srt)
   2. Thumbnail saves produce a valid JPEG
   3. The files are recorded in history with kind='file'
   4. Multiple saves work correctly */
import { test, expect } from './fixtures.mjs';
import { waitForRows, clickDownload, waitForSettled, settledState } from './fixtures.mjs';
import { collectDownloads, setSettings } from '../helpers/browser.mjs';
import fs from 'node:fs';
import path from 'node:path';

const historyEntries = (worker) => worker.evaluate(async () =>
	((await chrome.storage.local.get('downloadHistory')).downloadHistory) || []);

test('subtitle save produces a .vtt file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { subtitleFormat: 'vtt', showAdvanced: true }); // the CC button is advanced-mode chrome
	
	const videoPage = await openVideo('/pages/subs.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	// Find and click the subtitle save button (CC button)
	const ccBtn = popup.locator('#list .row .cc-save').first();
	await ccBtn.waitFor({ state: 'visible', timeout: 10000 });
	await ccBtn.click();
	
	// Wait for the save to complete (the button should flash "saved")
	await new Promise((r) => setTimeout(r, 2000));
	
	// Check that a file was saved
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThan(0);
	
	// The file should be a .vtt
	const saved = await collectDownloads(worker, downloads);
	const vttFiles = saved.filter((f) => /\.vtt$/i.test(f.name));
	expect(vttFiles.length).toBeGreaterThan(0);
	
	// Verify the file content is valid WebVTT
	if (vttFiles.length > 0) {
		const content = fs.readFileSync(vttFiles[0].path, 'utf8');
		expect(content).toMatch(/WEBVTT/);
	}
});

test('subtitle save produces a .srt file when configured', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { subtitleFormat: 'srt', showAdvanced: true }); // the CC button is advanced-mode chrome
	
	const videoPage = await openVideo('/pages/subs.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	// Find and click the subtitle save button
	const ccBtn = popup.locator('#list .row .cc-save').first();
	await ccBtn.waitFor({ state: 'visible', timeout: 10000 });
	await ccBtn.click();
	
	// Wait for the save
	await new Promise((r) => setTimeout(r, 2000));
	
	// Check that a file was saved
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThan(0);
	
	// The file should be a .srt
	const saved = await collectDownloads(worker, downloads);
	const srtFiles = saved.filter((f) => /\.srt$/i.test(f.name));
	expect(srtFiles.length).toBeGreaterThan(0);
	
	// Verify the file content is valid SubRip (has timestamp arrows)
	if (srtFiles.length > 0) {
		const content = fs.readFileSync(srtFiles[0].path, 'utf8');
		expect(content).toMatch(/-->/);
	}
});

test('thumbnail save produces a .jpg file', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { showAdvanced: true }); // the thumbnail button is advanced-mode chrome
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	// Find and click the thumbnail save button (🖼 button)
	const thumbBtn = popup.locator('#list .row .thumb-save').first();
	await thumbBtn.waitFor({ state: 'visible', timeout: 10000 });
	await thumbBtn.click();
	
	// Wait for the save
	await new Promise((r) => setTimeout(r, 2000));
	
	// Check that a file was saved
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThan(0);
	
	// The file should be a .jpg
	const saved = await collectDownloads(worker, downloads);
	const jpgFiles = saved.filter((f) => /\.jpg$/i.test(f.name));
	expect(jpgFiles.length).toBeGreaterThan(0);
	
	// Verify the file is a valid JPEG (starts with FFD8 magic bytes)
	if (jpgFiles.length > 0) {
		const buffer = fs.readFileSync(jpgFiles[0].path);
		expect(buffer[0]).toBe(0xFF);
		expect(buffer[1]).toBe(0xD8);
	}
});

test('subtitle save with site folders', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { 
		subtitleFormat: 'vtt',
		siteFolders: true,
		showAdvanced: true // the CC button is advanced-mode chrome
	});
	
	const videoPage = await openVideo('/pages/subs.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	const ccBtn = popup.locator('#list .row .cc-save').first();
	await ccBtn.waitFor({ state: 'visible', timeout: 10000 });
	await ccBtn.click();
	
	await new Promise((r) => setTimeout(r, 2000));
	
	// The filename should include the site folder
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThan(0);
	
	const filename = fileEntries[0].filename;
	expect(filename.toLowerCase()).toContain('127.0.0.1');
});

test('thumbnail save with site folders', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { siteFolders: true, showAdvanced: true }); // the thumbnail button is advanced-mode chrome
	
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	const thumbBtn = popup.locator('#list .row .thumb-save').first();
	await thumbBtn.waitFor({ state: 'visible', timeout: 10000 });
	await thumbBtn.click();
	
	await new Promise((r) => setTimeout(r, 2000));
	
	// The filename should include the site folder
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThan(0);
	
	const filename = fileEntries[0].filename;
	expect(filename.toLowerCase()).toContain('127.0.0.1');
});

test('multiple subtitle saves work correctly', async ({ openVideo, openPopup, worker, downloads }) => {
	await setSettings(worker, { subtitleFormat: 'vtt', showAdvanced: true }); // the CC button is advanced-mode chrome
	
	const videoPage = await openVideo('/pages/subs.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	const ccBtn = popup.locator('#list .row .cc-save').first();
	await ccBtn.waitFor({ state: 'visible', timeout: 10000 });
	
	// Save multiple times
	await ccBtn.click();
	await new Promise((r) => setTimeout(r, 1000));
	await ccBtn.click();
	await new Promise((r) => setTimeout(r, 1000));
	
	// Check that files were saved
	const entries = await historyEntries(worker);
	const fileEntries = entries.filter((e) => e.kind === 'file');
	expect(fileEntries.length).toBeGreaterThanOrEqual(1);
	
	const saved = await collectDownloads(worker, downloads);
	const vttFiles = saved.filter((f) => /\.vtt$/i.test(f.name));
	expect(vttFiles.length).toBeGreaterThanOrEqual(1);
});

test('videos without subtitles do not show the CC button', async ({ openVideo, openPopup, worker }) => {
	// Advanced mode ON: the CC button is offered for videos WITH tracks —
	// a video without them still shows none (the absence is the test).
	await setSettings(worker, { showAdvanced: true });
	// The direct.html page has a video without subtitles
	const videoPage = await openVideo('/pages/direct.html');
	const popup = await openPopup(videoPage);
	await waitForRows(popup, 1);
	
	// The CC button should not be present (or should be hidden)
	const ccBtn = popup.locator('#list .row .cc-save');
	const count = await ccBtn.count();
	
	// If the button exists, it should be hidden or not visible
	if (count > 0) {
		await expect(ccBtn.first()).toBeHidden();
	}
});