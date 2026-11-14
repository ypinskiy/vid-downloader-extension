'use strict';

/* Settings page — writes to chrome.storage.local, which the background
   reads fresh for every download, so a change applies to the next
   download without a reload. */

const $ = (s) => document.querySelector(s);
const folderInput = $('#folder');
const audioOnlyInput = $('#audioOnly');
const statusEl = $('#status');

const DEFAULTS = { downloadFolder: '', audioOnly: false };

let saveTimer = 0;
let savedTimer = 0;

/** Keep only safe relative path segments: normalize separators, drop
    empty segments and '.', '..' (absolute paths and parent hops cannot
    reach outside the download directory). */
function sanitizeFolder(value) {
	return String(value || '').trim()
		.replace(/\\/g, '/')
		.split('/')
		.filter((p) => p && p !== '.' && p !== '..')
		.join('/');
}

function setStatus(text, isError = false) {
	statusEl.textContent = text;
	statusEl.classList.toggle('error', isError);
	clearTimeout(savedTimer);
	if (text && !isError) {
		savedTimer = setTimeout(() => { statusEl.textContent = ''; }, 2000);
	}
}

async function load() {
	try {
		const { settings } = await chrome.storage.local.get('settings');
		const s = { ...DEFAULTS, ...(settings || {}) };
		folderInput.value = s.downloadFolder;
		audioOnlyInput.checked = !!s.audioOnly;
	} catch (e) {
		setStatus('Could not load settings: ' + ((e && e.message) || e), true);
	}
}

async function save() {
	const settings = {
		downloadFolder: sanitizeFolder(folderInput.value),
		audioOnly: audioOnlyInput.checked,
	};
	try {
		await chrome.storage.local.set({ settings });
		folderInput.value = settings.downloadFolder; // reflect the sanitized value
		setStatus('Saved.');
	} catch (e) {
		setStatus('Could not save settings: ' + ((e && e.message) || e), true);
	}
}

function scheduleSave() {
	setStatus('Saving…');
	clearTimeout(saveTimer);
	saveTimer = setTimeout(save, 300);
}

folderInput.addEventListener('input', scheduleSave);
audioOnlyInput.addEventListener('change', scheduleSave);

// A change from another window (or another API) should show up here too.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !changes.settings) return;
	const s = { ...DEFAULTS, ...(changes.settings.newValue || {}) };
	if (folderInput.value !== s.downloadFolder) folderInput.value = s.downloadFolder;
	audioOnlyInput.checked = !!s.audioOnly;
});

load();
