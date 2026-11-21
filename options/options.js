'use strict';

/* Settings page — writes to chrome.storage.local, which the background
   reads fresh for every download, so a change applies to the next
   download without a reload. The popup reads the naming fields on open
   (they shape the filename it requests). The form save, the import and
   the reset all build their settings through normalizeSettings(), so
   they can never disagree about what a valid object looks like. */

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
const uiModeInput = $('#uiMode');
const hideHiddenInput = $('#hideHidden');
const hideDuplicatesInput = $('#hideDuplicates');
const liveModeInput = $('#liveMode');
const fullCaptureInput = $('#fullCapture');
const notifyInput = $('#notifyOnComplete');
const blockedInput = $('#blockedSites');
const exportBtn = $('#exportSettings');
const importBtn = $('#importSettings');
const resetBtn = $('#resetSettings');
const importFileInput = $('#importFile');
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
	uiMode: 'popup', // 'popup' | 'sidePanel'
	hideHidden: false,
	hideDuplicates: false,
	liveMode: false,
	fullCapture: false,
	notifyOnComplete: false,
	blockedSites: [],
};

const CONFLICT_ACTIONS = ['uniquify', 'overwrite', 'prompt'];
const MP3_BITRATES = [128, 192, 256];
const MAX_BLOCKED_SITES = 200;
const EXPORT_FILENAME = 'page-video-downloader-settings.json';

/** The blocked-sites textarea holds one host per line (commas and
    semicolons work too); users paste full URLs, so strip schemes, paths
    and ports, keep only real hostnames, and drop duplicates. */
function parseBlockedSites(value) {
	if (Array.isArray(value)) value = value.join('\n');
	const out = [];
	for (const line of String(value || '').split(/[\n,;]+/)) {
		let t = line.trim().toLowerCase();
		if (!t) continue;
		t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // "https://bank.example" -> "bank.example"
		t = t.split(/[/?#]/)[0];                        // drop a path
		t = t.split(':')[0];                            // drop a port
		if (/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(t) && !out.includes(t)) {
			out.push(t);
		}
	}
	return out.slice(0, MAX_BLOCKED_SITES);
}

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

/** Validate any object (form values, an imported JSON, the defaults)
    into a canonical settings object: only known keys survive, every
    value is clamped / checked. The background trusts whatever is stored
    (it only applies light fallbacks), so this is the last line of
    defense against a half-typed or stale value. */
function normalizeSettings(raw) {
	raw = raw && typeof raw === 'object' ? raw : {};
	return {
		downloadFolder: sanitizeFolder(raw.downloadFolder),
		siteFolders: !!raw.siteFolders,
		filenamePattern: String(raw.filenamePattern || '').trim().slice(0, 200),
		conflictAction: CONFLICT_ACTIONS.includes(raw.conflictAction) ? raw.conflictAction : 'uniquify',
		saveAs: !!raw.saveAs,
		audioOnly: !!raw.audioOnly,
		audioFormat: raw.audioFormat === 'mp3' ? 'mp3' : 'wav',
		mp3Bitrate: MP3_BITRATES.includes(Number(raw.mp3Bitrate)) ? Number(raw.mp3Bitrate) : 192,
		maxConcurrent: Math.max(1, Math.min(4, Number(raw.maxConcurrent) || 1)),
		uiMode: raw.uiMode === 'sidePanel' ? 'sidePanel' : 'popup',
		hideHidden: !!raw.hideHidden,
		hideDuplicates: !!raw.hideDuplicates,
		liveMode: !!raw.liveMode,
		fullCapture: !!raw.fullCapture,
		notifyOnComplete: !!raw.notifyOnComplete,
		blockedSites: parseBlockedSites(raw.blockedSites),
	};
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
    storage.onChanged share this so they can never drift apart).
    Controls absent from this page are skipped, so older test harnesses
    that stub only part of the form keep working. */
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
	if (uiModeInput) uiModeInput.value = s.uiMode === 'sidePanel' ? 'sidePanel' : 'popup';
	if (hideHiddenInput) hideHiddenInput.checked = !!s.hideHidden;
	if (hideDuplicatesInput) hideDuplicatesInput.checked = !!s.hideDuplicates;
	if (liveModeInput) liveModeInput.checked = !!s.liveMode;
	if (fullCaptureInput) fullCaptureInput.checked = !!s.fullCapture;
	if (notifyInput) notifyInput.checked = !!s.notifyOnComplete;
	if (blockedInput) blockedInput.value = (s.blockedSites || []).join('\n');
}

async function load() {
	try {
		const { settings } = await chrome.storage.local.get('settings');
		applySettings(normalizeSettings({ ...DEFAULTS, ...(settings || {}) }));
	} catch (e) {
		setStatus('Could not load settings: ' + ((e && e.message) || e), true);
	}
}

async function save() {
	const settings = normalizeSettings({
		downloadFolder: folderInput.value,
		siteFolders: siteFoldersInput.checked,
		filenamePattern: patternInput.value,
		conflictAction: conflictInput.value,
		saveAs: saveAsInput.checked,
		audioOnly: audioOnlyInput.checked,
		audioFormat: audioFormatInput.value,
		mp3Bitrate: mp3BitrateInput.value,
		maxConcurrent: maxConcurrentInput.value,
		uiMode: uiModeInput ? uiModeInput.value : 'popup',
		hideHidden: hideHiddenInput ? hideHiddenInput.checked : false,
		hideDuplicates: hideDuplicatesInput ? hideDuplicatesInput.checked : false,
		liveMode: liveModeInput ? liveModeInput.checked : false,
		fullCapture: fullCaptureInput ? fullCaptureInput.checked : false,
		notifyOnComplete: notifyInput ? notifyInput.checked : false,
		blockedSites: blockedInput ? blockedInput.value : '',
	});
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
if (blockedInput) blockedInput.addEventListener('input', scheduleSave); // one host per line
const changeEls = [
	siteFoldersInput, saveAsInput, audioOnlyInput, conflictInput, audioFormatInput,
	mp3BitrateInput, maxConcurrentInput, uiModeInput, hideHiddenInput, hideDuplicatesInput,
	liveModeInput, fullCaptureInput,
].filter(Boolean);
for (const el of changeEls) el.addEventListener('change', scheduleSave);

/* The notifications feature needs an optional permission. Asking for it
   the moment the user turns the feature on is the least-surprising
   moment — Chrome shows its own prompt, and if the user denies it the
   setting stays on but the worker stays silent (it checks the
   permission at call time). Guarded: a sandbox without the API just
   never gets the permission, and the toggle still saves. One combined
   handler (save + request) so both run in every environment. */
if (notifyInput) {
	notifyInput.addEventListener('change', () => {
		scheduleSave();
		if (!notifyInput.checked) return;
		try {
			const p = chrome.permissions
				&& typeof chrome.permissions.request === 'function'
				&& chrome.permissions.request({ permissions: ['notifications'] });
			if (p && typeof p.catch === 'function') p.catch(() => { /* denied: stay silent */ });
		} catch { /* no permissions API (test sandbox): ignore */ }
	});
}

/* ---------------- settings file: export / import / reset ---------------- */

/** Export the current settings as a JSON file. The download goes through
    chrome.downloads (the extension's own permission) with saveAs, so the
    user picks where the file lands. */
if (exportBtn) {
	exportBtn.addEventListener('click', async () => {
		try {
			const { settings } = await chrome.storage.local.get('settings');
			const out = normalizeSettings({ ...DEFAULTS, ...(settings || {}) });
			const blob = new Blob([JSON.stringify(out, null, 2) + '\n'], { type: 'application/json' });
			const url = URL.createObjectURL(blob);
			try {
				await chrome.downloads.download({
					url,
					filename: EXPORT_FILENAME,
					conflictAction: 'uniquify',
					saveAs: true,
				});
			} finally {
				URL.revokeObjectURL(url);
			}
			setStatus('Exported.');
		} catch (e) {
			setStatus('Could not export settings: ' + ((e && e.message) || e), true);
		}
	});
}

/** Import settings from a JSON file: it replaces the current settings,
    with the same validation as the form (unknown fields are dropped,
    every value clamped). A bad file is reported and nothing is saved. */
if (importBtn && importFileInput) {
	importBtn.addEventListener('click', () => importFileInput.click());
	importFileInput.addEventListener('change', async () => {
		const file = importFileInput.files && importFileInput.files[0];
		importFileInput.value = ''; // allow re-importing the same file
		if (!file) return;
		try {
			const parsed = JSON.parse(await file.text());
			// Accept a bare settings object or a wrapped one
			// ({ settings: {...} }); normalizeSettings keeps known keys.
			const raw = parsed && typeof parsed === 'object' && parsed.settings && typeof parsed.settings === 'object'
				? parsed.settings
				: parsed;
			if (!raw || typeof raw !== 'object') throw new Error('the file does not contain a settings object');
			const settings = normalizeSettings(raw);
			await chrome.storage.local.set({ settings });
			applySettings(settings);
			setStatus('Imported.');
		} catch (e) {
			setStatus('Could not import: ' + ((e && e.message) || e), true);
		}
	});
}

/** Reset to the built-in defaults (with a confirm, since it discards
    everything). */
if (resetBtn) {
	resetBtn.addEventListener('click', async () => {
		if (typeof confirm === 'function' && !confirm('Reset all settings to their defaults?')) return;
		try {
			const settings = normalizeSettings(DEFAULTS);
			await chrome.storage.local.set({ settings });
			applySettings(settings);
			setStatus('Reset to defaults.');
		} catch (e) {
			setStatus('Could not reset settings: ' + ((e && e.message) || e), true);
		}
	});
}

// A change from another window (or another API) should show up here too.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !changes.settings) return;
	applySettings(normalizeSettings({ ...DEFAULTS, ...(changes.settings.newValue || {}) }));
});

load();
