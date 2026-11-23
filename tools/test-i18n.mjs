/* i18n tests (shared/i18n.js + the _locales/{lang}/messages.json files):
   - systemLocale: the system language mapped onto the supported locales
     (fr-CA -> fr, es-MX -> es, de-DE -> en), navigator first, then
     chrome.i18n.getLocale, then 'en';
   - effectiveLocale: a stored choice wins, 'auto'/unset follow the system,
     an unsupported stored value falls back to the system;
   - storedLanguage: the settings.language choice ('auto' when never set);
   - init(): resolves the locale, loads the real dictionary (fetched from
     _locales/), sets <html lang>, and translates [data-i18n] text /
     title / placeholder / aria attributes (untranslated keys keep the
     markup's English text);
   - t(): the real translation (asserted against the dictionary file, and
     different from the English), $1 substitutions, a missing key returns
     the exact fallback (with its substitutions applied);
   - reinit(): a language change re-translates and notifies listeners;
   - the locale files themselves: en/fr/es/uk carry the same key set,
     every message is non-empty, and fr/es/uk really differ from en.
   Run: node tools/test-i18n.mjs */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE = readFileSync(path.join(REPO, 'shared/i18n.js'), 'utf8');
const dict = (lang) => JSON.parse(readFileSync(path.join(REPO, `_locales/${lang}/messages.json`), 'utf8'));
const EN = dict('en');
const FR = dict('fr');
const ES = dict('es');
const UK = dict('uk');

/** Load shared/i18n.js into a vm sandbox with a controllable environment.
    The fetch stub serves the REAL _locales files, exactly the way the
    pages load them (chrome.runtime.getURL + fetch). */
function makeEnv({ navigatorLang = null, chromeLocale = null, storedLanguage = 'auto',
	withStorage = true, withRuntime = true } = {}) {
	const sandbox = { console };
	if (navigatorLang != null) {
		sandbox.navigator = { language: navigatorLang, languages: [navigatorLang] };
	}
	const chrome = {};
	if (chromeLocale != null) chrome.i18n = { getLocale: () => chromeLocale };
	if (withStorage) {
		const settings = { language: storedLanguage };
		chrome.storage = { local: { get: async () => ({ settings }) } };
	}
	if (withRuntime) chrome.runtime = { getURL: (p) => `chrome-extension://fake/${p}` };
	sandbox.chrome = chrome;
	sandbox.fetch = async (url) => {
		const m = String(url).match(/_locales\/([a-z]{2})\/messages\.json$/);
		if (!m) return { ok: false, status: 404, text: async () => '' };
		const lang = m[1];
		if (!['en', 'fr', 'es', 'uk'].includes(lang)) return { ok: false, status: 404, text: async () => '' };
		return { ok: true, status: 200, text: async () => JSON.stringify(dict(lang)) };
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(CODE, sandbox);
	if (!sandbox.PageVideoDlI18n) throw new Error('PageVideoDlI18n was not attached');
	return sandbox.PageVideoDlI18n;
}

/** A minimal DOM stub for init(root) / apply(root): the four
    [data-i18n*] attribute families plus the <html lang> target. */
function makeStubDom(entries) {
	const els = entries.map((e) => ({
		attrs: { ...e.attrs },
		textContent: e.text || '',
		getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; },
		setAttribute(n, v) { this.attrs[n] = String(v); },
	}));
	const html = { attrs: {}, setAttribute(n, v) { this.attrs[n] = String(v); } };
	const root = {
		ownerDocument: { documentElement: html },
		querySelectorAll(sel) {
			const name = String(sel).slice(1, -1); // '[data-i18n]' -> 'data-i18n'
			return els.filter((el) => el.getAttribute(name) != null);
		},
	};
	return { els, root, html };
}

// 1) systemLocale: navigator first, chrome.i18n second, 'en' last
{
	assert.strictEqual(makeEnv({ navigatorLang: 'fr-CA' }).systemLocale(), 'fr', 'fr-CA -> fr');
	assert.strictEqual(makeEnv({ navigatorLang: 'es-MX' }).systemLocale(), 'es', 'es-MX -> es');
	assert.strictEqual(makeEnv({ navigatorLang: 'uk-UA' }).systemLocale(), 'uk', 'uk-UA -> uk');
	assert.strictEqual(makeEnv({ navigatorLang: 'de-DE' }).systemLocale(), 'en', 'no German -> en');
	assert.strictEqual(makeEnv({ navigatorLang: 'en-US' }).systemLocale(), 'en', 'en stays en');
	assert.strictEqual(makeEnv({ navigatorLang: 'FR-fr' }).systemLocale(), 'fr', 'case-insensitive');
	assert.strictEqual(makeEnv({ chromeLocale: 'es-ES' }).systemLocale(), 'es', 'no navigator -> chrome.i18n');
	assert.strictEqual(makeEnv({}).systemLocale(), 'en', 'nothing at all -> en');
	console.log('1) systemLocale  ->  navigator / chrome.i18n / en  OK');
}

// 2) effectiveLocale: stored choice wins, auto follows the system
{
	const api = makeEnv({ navigatorLang: 'de-DE' });
	assert.strictEqual(api.effectiveLocale('fr'), 'fr', 'an explicit fr wins over the system');
	assert.strictEqual(api.effectiveLocale('es'), 'es');
	assert.strictEqual(api.effectiveLocale('uk'), 'uk');
	assert.strictEqual(api.effectiveLocale('en'), 'en');
	assert.strictEqual(api.effectiveLocale('de'), 'en', 'unsupported stored -> system (de -> en)');
	assert.strictEqual(api.effectiveLocale('auto'), 'en', 'auto follows the system');
	assert.strictEqual(api.effectiveLocale(''), 'en', 'unset follows the system');
	assert.strictEqual(api.effectiveLocale(null), 'en');

	const frApi = makeEnv({ navigatorLang: 'fr-FR' });
	assert.strictEqual(frApi.effectiveLocale('auto'), 'fr', 'auto follows a fr system');
	assert.strictEqual(frApi.effectiveLocale('en'), 'en', 'an explicit en wins on a fr system');
	console.log('2) effectiveLocale  ->  stored choice / auto / fallback  OK');
}

// 3) storedLanguage: the settings.language choice
{
	assert.strictEqual(await makeEnv({ storedLanguage: 'fr' }).storedLanguage(), 'fr');
	assert.strictEqual(await makeEnv({ storedLanguage: 'es' }).storedLanguage(), 'es');
	assert.strictEqual(await makeEnv({ storedLanguage: 'uk' }).storedLanguage(), 'uk');
	assert.strictEqual(await makeEnv({ storedLanguage: 'auto' }).storedLanguage(), 'auto');
	assert.strictEqual(await makeEnv({ withStorage: false }).storedLanguage(), 'auto', 'no storage -> auto');
	console.log('3) storedLanguage  ->  settings.language / auto  OK');
}

// 4) init() resolves the locale and t() serves the REAL French strings
{
	const api = makeEnv({ navigatorLang: 'fr-FR' });
	const locale = await api.init(null);
	assert.strictEqual(locale, 'fr');
	assert.strictEqual(api._locale, 'fr');
	assert.strictEqual(api.t('notifComplete'), FR.notifComplete.message, 'the real French translation');
	assert.notStrictEqual(api.t('notifComplete'), EN.notifComplete.message, 'and it is NOT the English');
	assert.strictEqual(api.t('histClear'), FR.histClear.message);
	assert.strictEqual(api.t('optTitle'), FR.optTitle.message);
	console.log('4) init + t()  ->  real French, not English  OK');
}

// 5) a user-forced language wins over the system
{
	const api = makeEnv({ navigatorLang: 'de-DE', storedLanguage: 'es' });
	await api.init(null);
	assert.strictEqual(api._locale, 'es', 'the stored choice wins');
	assert.strictEqual(api.t('histClear'), ES.histClear.message, 'the real Spanish translation');
	assert.notStrictEqual(api.t('histClear'), EN.histClear.message);
	console.log('5) stored language  ->  wins over the system  OK');
}

// 5b) a user-forced Ukrainian wins over the system (real uk dictionary)
{
	const api = makeEnv({ navigatorLang: 'de-DE', storedLanguage: 'uk' });
	await api.init(null);
	assert.strictEqual(api._locale, 'uk', 'the stored choice wins');
	assert.strictEqual(api.t('histClear'), UK.histClear.message, 'the real Ukrainian translation');
	assert.notStrictEqual(api.t('histClear'), EN.histClear.message);
	assert.strictEqual(api.t('popTitle'), UK.popTitle.message, 'another real Ukrainian string');
	console.log('5b) stored language uk  ->  wins over the system  OK');
}

// 6) $1 substitutions are applied to the translation
{
	const api = makeEnv({ navigatorLang: 'fr-FR' });
	await api.init(null);
	const out = api.t('errHttpOther', 'The server refused the download (HTTP $1).', 403);
	assert.strictEqual(out, FR.errHttpOther.message.split('$1').join('403'),
		'the French sentence with the status substituted in');
	assert.strictEqual(out, 'Le serveur a refusé le téléchargement (HTTP 403).');
	console.log('6) $1 substitution  ->  applied to the translation  OK');
}

// 7) a missing key returns the exact fallback (subs applied)
{
	const api = makeEnv({ navigatorLang: 'fr-FR' });
	await api.init(null);
	assert.strictEqual(api.t('noSuchKey123', 'Exact English fallback'), 'Exact English fallback');
	assert.strictEqual(api.t('noSuchKey456', 'err: $1', 'oops'), 'err: oops',
		'a missing key still gets its substitutions applied');
	console.log('7) missing key  ->  exact fallback (+ subs)  OK');
}

// 8) pick(): a key missing in the current locale falls back to the en dict
{
	const api = makeEnv({ navigatorLang: 'fr-FR' });
	await api.init(null);
	const frDict = api._dictionaries.get('fr');
	const saved = frDict.histClear;
	delete frDict.histClear;
	try {
		assert.strictEqual(api.pick('histClear'), EN.histClear.message, 'en dictionary covers the gap');
	} finally {
		frDict.histClear = saved;
	}
	assert.strictEqual(api.pick('noSuchKey123'), null, 'nothing anywhere -> null');
	console.log('8) pick  ->  current locale, then en, then null  OK');
}

// 9) init(root) translates the DOM and sets <html lang>
{
	const api = makeEnv({ navigatorLang: 'fr-FR' });
	const { els, root, html } = makeStubDom([
		{ attrs: { 'data-i18n': 'optH1' }, text: 'Settings' },
		{ attrs: { 'data-i18n': 'noSuchKey123' }, text: 'English stays' },
		{ attrs: { 'data-i18n-title': 'histRedownload' }, text: '' },
		{ attrs: { 'data-i18n-placeholder': 'optFolderPh' }, text: '' },
		{ attrs: { 'data-i18n-aria': 'histOpen' }, text: '' },
	]);
	await api.init(root);
	assert.strictEqual(html.attrs.lang, 'fr', '<html lang> set');
	assert.strictEqual(els[0].textContent, FR.optH1.message, 'data-i18n text replaced');
	assert.notStrictEqual(els[0].textContent, 'Settings', 'and it is the French');
	assert.strictEqual(els[1].textContent, 'English stays', 'an untranslated key keeps the markup');
	assert.strictEqual(els[2].attrs.title, FR.histRedownload.message, 'data-i18n-title replaced');
	assert.strictEqual(els[3].attrs.placeholder, FR.optFolderPh.message, 'data-i18n-placeholder replaced');
	assert.strictEqual(els[4].attrs['aria-label'], FR.histOpen.message, 'data-i18n-aria replaced');
	console.log('9) init(root)  ->  text/title/placeholder/aria + html lang  OK');
}

// 10) reinit(): a language change re-translates and notifies listeners
{
	// A fresh env whose storage is MUTABLE across init/reinit:
	const settings = { language: 'auto' };
	const sandbox = { console };
	sandbox.navigator = { language: 'fr-FR', languages: ['fr-FR'] };
	sandbox.chrome = {
		storage: { local: { get: async () => ({ settings }) } },
		runtime: { getURL: (p) => `chrome-extension://fake/${p}` },
	};
	sandbox.fetch = async (url) => {
		const m = String(url).match(/_locales\/([a-z]{2})\/messages\.json$/);
		if (!m || !['en', 'fr', 'es', 'uk'].includes(m[1])) return { ok: false, status: 404, text: async () => '' };
		return { ok: true, status: 200, text: async () => JSON.stringify(dict(m[1])) };
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(CODE, sandbox);
	const api = sandbox.PageVideoDlI18n;

	const { els, root, html } = makeStubDom([
		{ attrs: { 'data-i18n': 'histClear' }, text: 'Clear' },
	]);
	const seen = [];
	api.onChange((locale) => seen.push(locale));

	await api.init(root);
	assert.strictEqual(els[0].textContent, FR.histClear.message, 'French at first (fr system, auto)');
	assert.strictEqual(html.attrs.lang, 'fr');

	settings.language = 'es'; // the options page persisted the choice
	const locale = await api.reinit(root);
	assert.strictEqual(locale, 'es');
	assert.strictEqual(api._locale, 'es');
	assert.strictEqual(els[0].textContent, ES.histClear.message, 're-translated to Spanish');
	assert.strictEqual(html.attrs.lang, 'es');
	assert.deepStrictEqual(seen, ['es'], 'the listener saw the new locale');
	console.log('10) reinit  ->  language change re-translates + notifies  OK');
}

// 11) the locale files: same key set x4, every message non-empty, and
//     fr/es/uk really differ from en (not copies)
{
	const enKeys = Object.keys(EN).sort();
	const frKeys = Object.keys(FR).sort();
	const esKeys = Object.keys(ES).sort();
	const ukKeys = Object.keys(UK).sort();
	assert(enKeys.length >= 100, 'a real dictionary (>= 100 keys)');
	assert.strictEqual(frKeys.length, enKeys.length, 'fr key count == en');
	assert.strictEqual(esKeys.length, enKeys.length, 'es key count == en');
	assert.strictEqual(ukKeys.length, enKeys.length, 'uk key count == en');
	assert.deepStrictEqual(frKeys, enKeys, 'fr key set == en key set');
	assert.deepStrictEqual(esKeys, enKeys, 'es key set == en key set');
	assert.deepStrictEqual(ukKeys, enKeys, 'uk key set == en key set');
	for (const k of enKeys) {
		assert(EN[k] && typeof EN[k].message === 'string' && EN[k].message, `en[${k}] non-empty`);
		assert(FR[k] && typeof FR[k].message === 'string' && FR[k].message, `fr[${k}] non-empty`);
		assert(ES[k] && typeof ES[k].message === 'string' && ES[k].message, `es[${k}] non-empty`);
		assert(UK[k] && typeof UK[k].message === 'string' && UK[k].message, `uk[${k}] non-empty`);
	}
	const frDiffers = enKeys.filter((k) => FR[k].message !== EN[k].message).length;
	assert(frDiffers > enKeys.length / 2, 'fr differs from en for most keys');
	const esDiffers = enKeys.filter((k) => ES[k].message !== EN[k].message).length;
	assert(esDiffers > enKeys.length / 2, 'es differs from en for most keys');
	const ukDiffers = enKeys.filter((k) => UK[k].message !== EN[k].message).length;
	assert(ukDiffers > enKeys.length / 2, 'uk differs from en for most keys');
	console.log(`11) locale files  ->  ${enKeys.length} keys x4, non-empty, real translations  OK`);
}

console.log('\nall i18n tests passed');
