'use strict';

/* Settings page — writes to chrome.storage.local, which the background
   reads fresh for every download, so a change applies to the next
   download without a reload. The popup reads the naming fields on open
   (they shape the filename it requests). */

const $ = (s) => document.querySelector(s);
const folderInput = $('#folder');
const siteFoldersInput = $('#siteFolders');
const patternInput = $('#pattern');
const conflictInput = $('#conflict');
const saveAsInput = $('#saveAs');
const audioOnlyInput = $('#audioOnly');
const audioFormatInput = $('#audioFormat');
const mp3BitrateInput = $('#mp3Bitrate');
const maxConcurrentInput = $('#maxConcurrent');
const statusEl = $('#status');

const DEFAULTS = {
	downloadFolder: '',
	audioOnly: false,
	filenamePattern: '',
	siteFolders: false,
	conflictAction: 'uniquify',
	saveAs: false,
	audioFormat: 'wav',
	mp3Bitrate: 192,
	maxConcurrent: 1,
};

const CONFLICT_ACTIONS = ['uniquify', 'overwrite', 'prompt'];
const MP3_BITRATES = [128, 192, 256];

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

/** Push one settings object into every control (load and
    storage.onChanged share this so they can never drift apart). */
function applySettings(s) {
	folderInput.value = s.downloadFolder;
	siteFoldersInput.checked = !!s.siteFolders;
	patternInput.value = s.filenamePattern;
	conflictInput.value = CONFLICT_ACTIONS.includes(s.conflictAction) ? s.conflictAction : 'uniquify';
	saveAsInput.checked = !!s.saveAs;
	audioOnlyInput.checked = !!s.audioOnly;
	audioFormatInput.value = s.audioFormat === 'mp3' ? 'mp3' : 'wav';
	mp3BitrateInput.value = String(MP3_BITRATES.includes(Number(s.mp3Bitrate)) ? s.mp3Bitrate : 192);
	maxConcurrentInput.value = String(Math.max(1, Math.min(4, Number(s.maxConcurrent) || 1)));
}

async function load() {
	try {
		const { settings } = await chrome.storage.local.get('settings');
		applySettings({ ...DEFAULTS, ...(settings || {}) });
	} catch (e) {
		setStatus('Could not load settings: ' + ((e && e.message) || e), true);
	}
}

async function save() {
	// Every value is validated on the way in: the background trusts
	// whatever is stored (it only applies light fallbacks), so this page
	// is the last line of defense against a half-typed or stale value.
	const settings = {
		downloadFolder: sanitizeFolder(folderInput.value),
		siteFolders: siteFoldersInput.checked,
		filenamePattern: String(patternInput.value || '').trim().slice(0, 200),
		conflictAction: CONFLICT_ACTIONS.includes(conflictInput.value) ? conflictInput.value : 'uniquify',
		saveAs: saveAsInput.checked,
		audioOnly: audioOnlyInput.checked,
		audioFormat: audioFormatInput.value === 'mp3' ? 'mp3' : 'wav',
		mp3Bitrate: MP3_BITRATES.includes(Number(mp3BitrateInput.value)) ? Number(mp3BitrateInput.value) : 192,
		maxConcurrent: Math.max(1, Math.min(4, Number(maxConcurrentInput.value) || 1)),
	};
	try {
		await chrome.storage.local.set({ settings });
		applySettings(settings); // reflect the validated values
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

for (const el of [folderInput, patternInput]) el.addEventListener('input', scheduleSave);
for (const el of [siteFoldersInput, saveAsInput, audioOnlyInput, conflictInput, audioFormatInput, mp3BitrateInput, maxConcurrentInput]) {
	el.addEventListener('change', scheduleSave);
}

// A change from another window (or another API) should show up here too.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !changes.settings) return;
	applySettings({ ...DEFAULTS, ...(changes.settings.newValue || {}) });
});

load();
