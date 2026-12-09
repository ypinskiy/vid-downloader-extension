'use strict';

/* Settings page — writes to chrome.storage.local, which the background
   reads fresh for every download, so a change applies to the next
   download without a reload. The popup reads the naming fields on open
   (they shape the filename it requests). The form save, the import and
   the reset all build their settings through normalizeSettings(), so
   they can never disagree about what a valid object looks like. */

/* i18n — shared/i18n.js (options.html) attaches PageVideoDlI18n AND the
   L(key, fallback[, subs]) convenience wrapper to globalThis; it degrades to
   the English fallbacks when absent (the test sandboxes never load it), so
   every user-facing string is written as L(key, englishFallback[, subs]). */
const I18N = (typeof globalThis !== 'undefined' ? globalThis : self).PageVideoDlI18n || null;

const $ = (s) => document.querySelector(s);
const folderInput = $('#folder');
const siteFoldersInput = $('#siteFolders');
const patternInput = $('#pattern');
const conflictInput = $('#conflict');
const saveAsInput = $('#saveAs');
const audioOnlyInput = $('#audioOnly');
const audioFormatInput = $('#audioFormat');
const subtitleFormatInput = $('#subtitleFormat'); // absent in older test stubs: guarded
const mp3BitrateInput = $('#mp3Bitrate');
const maxConcurrentInput = $('#maxConcurrent');
const uiModeInput = $('#uiMode');
const hideHiddenInput = $('#hideHidden');
const hideDuplicatesInput = $('#hideDuplicates');
const showAdvancedInput = $('#showAdvanced'); // absent in older test stubs: guarded
const liveModeInput = $('#liveMode');
const fullCaptureInput = $('#fullCapture');
const notifyInput = $('#notifyOnComplete');
const soundInput = $('#completionSound'); // absent in older test stubs: guarded
const blockedInput = $('#blockedSites');
const exportBtn = $('#exportSettings');
const importBtn = $('#importSettings');
const resetBtn = $('#resetSettings');
const importFileInput = $('#importFile');
const statusEl = $('#status');
const languageInput = $('#language'); // absent in older test stubs: guarded

const LANGUAGES = ['auto', 'en', 'fr', 'es', 'uk', 'de', 'pt', 'ja', 'zh'];

const DEFAULTS = {
	language: 'auto', // 'auto' | 'en' | 'fr' | 'es' | 'uk' | 'de' | 'pt' | 'ja' | 'zh' — auto follows the system language
	downloadFolder: '',
	audioOnly: false,
	filenamePattern: '',
	siteFolders: false,
	conflictAction: 'uniquify',
	saveAs: false,
	audioFormat: 'wav',
	subtitleFormat: 'vtt', // 'vtt' | 'srt'
	mp3Bitrate: 192,
	maxConcurrent: 1,
	uiMode: 'popup', // 'popup' | 'sidePanel'
	hideHidden: false,
	hideDuplicates: false,
	showAdvanced: false, // OFF: rows show only thumbnail, title, length, download/pause/cancel
	liveMode: false,
	fullCapture: false,
	notifyOnComplete: false,
	completionSound: false, // OFF by default
	blockedSites: [],
};

const CONFLICT_ACTIONS = ['uniquify', 'overwrite', 'prompt'];
const AUDIO_FORMATS = ['wav', 'mp3', 'opus'];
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
		language: LANGUAGES.includes(raw.language) ? raw.language : 'auto',
		downloadFolder: sanitizeFolder(raw.downloadFolder),
		siteFolders: !!raw.siteFolders,
		filenamePattern: String(raw.filenamePattern || '').trim().slice(0, 200),
		conflictAction: CONFLICT_ACTIONS.includes(raw.conflictAction) ? raw.conflictAction : 'uniquify',
		saveAs: !!raw.saveAs,
		audioOnly: !!raw.audioOnly,
		audioFormat: AUDIO_FORMATS.includes(raw.audioFormat) ? raw.audioFormat : 'wav',
		subtitleFormat: raw.subtitleFormat === 'srt' ? 'srt' : 'vtt',
		mp3Bitrate: MP3_BITRATES.includes(Number(raw.mp3Bitrate)) ? Number(raw.mp3Bitrate) : 192,
		maxConcurrent: Math.max(1, Math.min(4, Number(raw.maxConcurrent) || 1)),
		uiMode: raw.uiMode === 'sidePanel' ? 'sidePanel' : 'popup',
		hideHidden: !!raw.hideHidden,
		hideDuplicates: !!raw.hideDuplicates,
		showAdvanced: !!raw.showAdvanced,
		liveMode: !!raw.liveMode,
		fullCapture: !!raw.fullCapture,
		notifyOnComplete: !!raw.notifyOnComplete,
		completionSound: !!raw.completionSound,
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
	if (languageInput) languageInput.value = LANGUAGES.includes(s.language) ? s.language : 'auto';
	folderInput.value = s.downloadFolder;
	siteFoldersInput.checked = !!s.siteFolders;
	patternInput.value = s.filenamePattern;
	conflictInput.value = CONFLICT_ACTIONS.includes(s.conflictAction) ? s.conflictAction : 'uniquify';
	saveAsInput.checked = !!s.saveAs;
	audioOnlyInput.checked = !!s.audioOnly;
	audioFormatInput.value = AUDIO_FORMATS.includes(s.audioFormat) ? s.audioFormat : 'wav';
	if (subtitleFormatInput) subtitleFormatInput.value = s.subtitleFormat === 'srt' ? 'srt' : 'vtt';
	mp3BitrateInput.value = String(MP3_BITRATES.includes(Number(s.mp3Bitrate)) ? s.mp3Bitrate : 192);
	maxConcurrentInput.value = String(Math.max(1, Math.min(4, Number(s.maxConcurrent) || 1)));
	if (uiModeInput) uiModeInput.value = s.uiMode === 'sidePanel' ? 'sidePanel' : 'popup';
	if (hideHiddenInput) hideHiddenInput.checked = !!s.hideHidden;
	if (hideDuplicatesInput) hideDuplicatesInput.checked = !!s.hideDuplicates;
	if (showAdvancedInput) showAdvancedInput.checked = !!s.showAdvanced;
	if (liveModeInput) liveModeInput.checked = !!s.liveMode;
	if (fullCaptureInput) fullCaptureInput.checked = !!s.fullCapture;
	if (notifyInput) notifyInput.checked = !!s.notifyOnComplete;
	if (soundInput) soundInput.checked = !!s.completionSound;
	if (blockedInput) blockedInput.value = (s.blockedSites || []).join('\n');
}

/** Resolve the interface language (settings.language, 'auto' -> the
    system locale) and translate the page. Runs before load() paints
    anything; a dictionary that cannot be read (test sandbox, missing
    file) simply keeps the markup's English text. */
async function initI18n() {
	if (!I18N || typeof I18N.init !== 'function') return null;
	try {
		return await I18N.init(document);
	} catch {
		return null; // English stays
	}
}

async function load() {
	try {
		const { settings } = await chrome.storage.local.get('settings');
		applySettings(normalizeSettings({ ...DEFAULTS, ...(settings || {}) }));
	} catch (e) {
		setStatus(L('optLoadError', 'Could not load settings: $1', ((e && e.message) || e)), true);
	}
}

async function save() {
	const settings = normalizeSettings({
		language: languageInput ? languageInput.value : 'auto',
		downloadFolder: folderInput.value,
		siteFolders: siteFoldersInput.checked,
		filenamePattern: patternInput.value,
		conflictAction: conflictInput.value,
		saveAs: saveAsInput.checked,
		audioOnly: audioOnlyInput.checked,
		audioFormat: audioFormatInput.value,
		subtitleFormat: subtitleFormatInput ? subtitleFormatInput.value : 'vtt',
		mp3Bitrate: mp3BitrateInput.value,
		maxConcurrent: maxConcurrentInput.value,
		uiMode: uiModeInput ? uiModeInput.value : 'popup',
		hideHidden: hideHiddenInput ? hideHiddenInput.checked : false,
		hideDuplicates: hideDuplicatesInput ? hideDuplicatesInput.checked : false,
		showAdvanced: showAdvancedInput ? showAdvancedInput.checked : false,
		liveMode: liveModeInput ? liveModeInput.checked : false,
		fullCapture: fullCaptureInput ? fullCaptureInput.checked : false,
		notifyOnComplete: notifyInput ? notifyInput.checked : false,
		completionSound: soundInput ? soundInput.checked : false,
		blockedSites: blockedInput ? blockedInput.value : '',
	});
	try {
		await chrome.storage.local.set({ settings });
		applySettings(settings); // reflect the validated values
		setStatus(L('optSaved', 'Saved.'));
	} catch (e) {
		setStatus(L('optSaveError', 'Could not save settings: $1', ((e && e.message) || e)), true);
	}
}

function scheduleSave() {
	setStatus(L('optSaving', 'Saving…'));
	clearTimeout(saveTimer);
	saveTimer = setTimeout(save, 300);
}

for (const el of [folderInput, patternInput]) el.addEventListener('input', scheduleSave);
if (blockedInput) blockedInput.addEventListener('input', scheduleSave); // one host per line
const changeEls = [
	siteFoldersInput, saveAsInput, audioOnlyInput, conflictInput, audioFormatInput, subtitleFormatInput,
	mp3BitrateInput, maxConcurrentInput, uiModeInput, hideHiddenInput, hideDuplicatesInput,
	showAdvancedInput, liveModeInput, fullCaptureInput, soundInput,
].filter(Boolean);
for (const el of changeEls) el.addEventListener('change', scheduleSave);

/* Language: saving is the normal path (it rides settings.language), and
   the page re-translates itself immediately — no reload needed. The
   listener runs even when I18N is absent (the save still works). */
if (languageInput) {
	languageInput.addEventListener('change', async () => {
		scheduleSave();
		if (I18N && typeof I18N.reinit === 'function') {
			try { await I18N.reinit(document); } catch { /* English stays */ }
		}
	});
}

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
			setStatus(L('optExported', 'Exported.'));
		} catch (e) {
			setStatus(L('optExportError', 'Could not export settings: $1', ((e && e.message) || e)), true);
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
			// The imported settings may carry a new language: re-translate.
			if (I18N && typeof I18N.reinit === 'function') {
				try { await I18N.reinit(document); } catch { /* English stays */ }
			}
			setStatus(L('optImported', 'Imported.'));
		} catch (e) {
			setStatus(L('optImportError', 'Could not import: $1', ((e && e.message) || e)), true);
		}
	});
}

/** Reset to the built-in defaults (with a confirm, since it discards
    everything). */
if (resetBtn) {
	resetBtn.addEventListener('click', async () => {
		if (typeof confirm === 'function' && !confirm(L('optResetConfirm', 'Reset all settings to their defaults?'))) return;
		try {
			const settings = normalizeSettings(DEFAULTS);
			await chrome.storage.local.set({ settings });
			applySettings(settings);
			// A reset goes back to 'auto' (system language): re-translate.
			if (I18N && typeof I18N.reinit === 'function') {
				try { await I18N.reinit(document); } catch { /* English stays */ }
			}
			setStatus(L('optResetDone', 'Reset to defaults.'));
		} catch (e) {
			setStatus(L('optResetError', 'Could not reset settings: $1', ((e && e.message) || e)), true);
		}
	});
}

// A change from another window (or another API) should show up here too.
chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local' || !changes.settings) return;
	const s = changes.settings.newValue || {};
	const old = changes.settings.oldValue || {};
	applySettings(normalizeSettings({ ...DEFAULTS, ...s }));
	// The language changed (this window or another): re-translate.
	if (I18N && typeof I18N.reinit === 'function' && s.language !== old.language) {
		try { I18N.reinit(document); } catch { /* English stays */ }
	}
});

// Translate first (so the first paint already shows the right language),
// then load the saved settings. Both are async; the order only matters
// for the language select's initial value, which load() sets from the
// stored settings either way.
initI18n()
	.then(() => load())
	.catch(() => { /* English stays */ });
