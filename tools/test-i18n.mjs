/* Unit tests — shared/i18n.js (the interface-language engine).
   Standalone Node script, no dependencies, no browser: loads the classic
   script into this realm with vm.runInThisContext and exercises the pure
   logic with stubbed navigator / chrome / fetch globals. Run directly:
     node tools/test-i18n.mjs
   Exit code 0 = all passed, 1 = at least one failure. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../shared/i18n.js', import.meta.url);
vm.runInThisContext(readFileSync(SRC, 'utf8'), { filename: 'shared/i18n.js' });
const I = globalThis.PageVideoDlI18n;

let pass = 0, fail = 0;
function ok(cond, label) {
	if (cond) { pass++; console.log('ok   ' + label); }
	else { fail++; console.log('FAIL ' + label); }
}
function eq(actual, expected, label) {
	const a = JSON.stringify(actual), e = JSON.stringify(expected);
	ok(a === e, label + (a === e ? '' : `  (got ${a}, want ${e})`));
}

/* ---------------- global stub management ---------------- */
const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const origFetch = globalThis.fetch;
function setNavigator(value) {
	Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}
function setChrome(value) {
	if (value === undefined) delete globalThis.chrome;
	else globalThis.chrome = value;
}
function resetI18n() {
	I._dictionaries.clear();
	I._locale = null;
	I._listeners.length = 0;
}

/* A fetch stub serving in-memory "dictionary files" keyed by URL. */
function stubFetch(files) {
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		if (files[String(url)] === undefined) return { ok: false, status: 404 };
		const body = files[String(url)];
		if (body instanceof Error) throw body;
		return { ok: true, status: 200, text: async () => body };
	};
	return calls;
}

/* ---------------- SUPPORTED / systemLocale ---------------- */
eq(I.SUPPORTED, ['en', 'fr', 'es', 'uk'], 'SUPPORTED lists the four locales');

setNavigator({ language: 'fr-CA' });
eq(I.systemLocale(), 'fr', 'systemLocale: fr-CA -> fr');
setNavigator({ language: 'es-MX' });
eq(I.systemLocale(), 'es', 'systemLocale: es-MX -> es');
setNavigator({ language: 'uk-UA' });
eq(I.systemLocale(), 'uk', 'systemLocale: uk-UA -> uk');
setNavigator({ language: 'de-DE' });
eq(I.systemLocale(), 'en', 'systemLocale: an unsupported language falls back to en');
setNavigator({ languages: ['fr'], language: 'en-US' });
eq(I.systemLocale(), 'fr', 'systemLocale: navigator.languages[0] wins over language');
setNavigator({ language: '' });
eq(I.systemLocale(), 'en', 'systemLocale: empty system language -> en');
setNavigator(undefined); // typeof navigator === 'undefined' in this realm
eq(I.systemLocale(), 'en', 'systemLocale: no navigator at all -> en');
Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { throw new Error('blocked'); } });
eq(I.systemLocale(), 'en', 'systemLocale: a throwing navigator is caught -> en');

/* chrome.i18n.getLocale fallback when there is no usable navigator */
setNavigator({ language: '' });
setChrome({ i18n: { getLocale: () => 'fr-FR' } });
eq(I.systemLocale(), 'fr', 'systemLocale: falls back to chrome.i18n.getLocale');
setChrome(undefined);

/* ---------------- effectiveLocale ---------------- */
setNavigator({ language: 'de-DE' }); // system resolves to 'en'
eq(I.effectiveLocale('fr'), 'fr', 'effectiveLocale: a supported choice wins');
eq(I.effectiveLocale('FR'), 'fr', 'effectiveLocale: case-insensitive');
eq(I.effectiveLocale('auto'), 'en', 'effectiveLocale: auto follows the system locale');
eq(I.effectiveLocale(''), 'en', 'effectiveLocale: empty means auto');
eq(I.effectiveLocale(null), 'en', 'effectiveLocale: null means auto');
eq(I.effectiveLocale(undefined), 'en', 'effectiveLocale: unset means auto');
eq(I.effectiveLocale('de'), 'en', 'effectiveLocale: an unsupported choice falls back to the system locale');

/* ---------------- storedLanguage ---------------- */
resetI18n();
(async () => {
	eq(await I.storedLanguage(), 'auto', 'storedLanguage: no chrome storage -> auto');
	setChrome({ storage: { local: { get: async () => ({ settings: { language: 'fr' } }) } } });
	eq(await I.storedLanguage(), 'fr', 'storedLanguage: reads settings.language');
	setChrome({ storage: { local: { get: async () => ({}) } } });
	eq(await I.storedLanguage(), 'auto', 'storedLanguage: no settings -> auto');
	setChrome({ storage: { local: { get: async () => ({ settings: { language: 42 } }) } } });
	eq(await I.storedLanguage(), 'auto', 'storedLanguage: a non-string choice -> auto');
	setChrome({ storage: { local: { get: async () => { throw new Error('boom'); } } } });
	eq(await I.storedLanguage(), 'auto', 'storedLanguage: a throwing storage is caught -> auto');
	setChrome(undefined);

	/* ---------------- loadDict ---------------- */
	resetI18n();
	const bare = await I.loadDict('fr');
	eq(bare, {}, 'loadDict: no chrome/location -> an empty dictionary (never throws)');
	ok(I._dictionaries.has('fr'), 'loadDict: the empty dictionary is cached');
	ok((await I.loadDict('fr')) === bare, 'loadDict: a second call hits the cache');

	const frJson = JSON.stringify({ hello: { message: 'Bonjour $1 !' }, bye: { message: 'Au revoir' } });
	const enJson = JSON.stringify({ hello: { message: 'Hello $1 !' }, onlyEn: { message: 'EN only' } });
	I._dictionaries.delete('fr'); // the bare-environment test above cached an empty fr dict
	const calls = stubFetch({ 'mem://_locales/fr/messages.json': frJson, 'mem://_locales/en/messages.json': enJson });
	setChrome({ runtime: { getURL: (p) => 'mem://' + p.replace(/^\/+/, '') } });
	const fr = await I.loadDict('fr');
	eq(fr.hello, 'Bonjour $1 !', 'loadDict: the dictionary is populated from the fetched file');
	eq(calls.length, 1, 'loadDict: fetch called once per locale');
	await I.loadDict('fr');
	eq(calls.length, 1, 'loadDict: the cached dictionary is not re-fetched');

	/* entries without a string message are skipped; unreadable files degrade to {} */
	stubFetch({ 'mem://_locales/fr/messages.json': JSON.stringify({ good: { message: 'x' }, bad: { nope: 1 }, worse: null }) });
	I._dictionaries.delete('fr');
	const partial = await I.loadDict('fr');
	eq(Object.keys(partial), ['good'], 'loadDict: non-string messages are skipped');
	stubFetch({ 'mem://_locales/fr/messages.json': new Error('network down') });
	I._dictionaries.delete('fr');
	eq(await I.loadDict('fr'), {}, 'loadDict: a rejected fetch degrades to {}');
	stubFetch({ 'mem://_locales/fr/messages.json': '{not json' });
	I._dictionaries.delete('fr');
	eq(await I.loadDict('fr'), {}, 'loadDict: malformed JSON degrades to {}');
	stubFetch({}); // every URL 404s
	I._dictionaries.delete('fr');
	eq(await I.loadDict('fr'), {}, 'loadDict: a missing file degrades to {}');

	/* ---------------- pick / t ---------------- */
	resetI18n();
	eq(I.pick('hello'), null, 'pick: no dictionary loaded -> null');
	eq(I.pick(null), null, 'pick: a null key -> null');
	eq(I.pick(''), null, 'pick: an empty key -> null');

	stubFetch({ 'mem://_locales/fr/messages.json': frJson, 'mem://_locales/en/messages.json': enJson });
	setChrome({ runtime: { getURL: (p) => 'mem://' + p.replace(/^\/+/, '') } });
	await I.loadDict('en');
	await I.loadDict('fr');
	I._locale = 'fr';
	eq(I.pick('hello', ['Gene']), 'Bonjour Gene !', 'pick: translates with $1 substitution');
	eq(I.pick('bye'), 'Au revoir', 'pick: a key without substitutions');
	eq(I.pick('onlyEn'), 'EN only', 'pick: a key missing in fr falls back to the en dictionary');
	eq(I.pick('nope'), null, 'pick: a key missing everywhere -> null');
	I._locale = 'de'; // an unsupported locale with no dictionary of its own
	eq(I.pick('hello', ['X']), 'Hello X !', 'pick: an unknown locale falls back to en');
	I._locale = 'fr';

	eq(I.t('hello', 'fallback $1', ['Gene']), 'Bonjour Gene !', 't: the translation wins over the fallback');
	eq(I.t('nope', 'Fallback $1', ['X']), 'Fallback X', 't: a missing key uses the fallback (with substitutions)');
	eq(I.t('nope', null), 'nope', 't: no fallback -> the key itself');
	eq(I.t('hello', 'fb'), 'Bonjour $1 !', 't: with no subs, the translation passes through verbatim ($1 stays literal)');
	eq(I.t('bye', 'Au revoir'), 'Au revoir', 't: a key without substitutions passes through');

	/* ---------------- apply (fake DOM) ---------------- */
	resetI18n();
	stubFetch({ 'mem://_locales/fr/messages.json': frJson, 'mem://_locales/en/messages.json': enJson });
	setChrome({ runtime: { getURL: (p) => 'mem://' + p.replace(/^\/+/, '') } });
	await I.loadDict('en');
	await I.loadDict('fr');
	I._locale = 'fr';

	function fakeEl(attrs, text) {
		return {
			_attrs: { ...attrs },
			textContent: text === undefined ? '' : text,
			setAttribute(k, v) { this._attrs[k] = v; },
			getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
		};
	}
	const els = [
		fakeEl({ 'data-i18n': 'hello' }, 'Hello'),
		fakeEl({ 'data-i18n': 'missingKey' }, 'Keep me'),
		fakeEl({ 'data-i18n-title': 'bye' }, ''),
		fakeEl({ 'data-i18n-placeholder': 'hello' }, ''),
		fakeEl({ 'data-i18n-aria': 'onlyEn' }, ''),
	];
	const root = {
		querySelectorAll(sel) {
			const attr = sel.replace(/^\[data-i18n(-[a-z]+)?\]$/, '$1');
			return els.filter((el) => el.getAttribute('data-i18n' + (attr === '' ? '' : attr)) !== null);
		},
	};
	I.apply(root);
	eq(els[0].textContent, 'Bonjour $1 !', 'apply: [data-i18n] text is translated');
	eq(els[1].textContent, 'Keep me', 'apply: an untranslated key keeps its markup text');
	eq(els[2]._attrs.title, 'Au revoir', 'apply: [data-i18n-title] sets the title attribute');
	eq(els[3]._attrs.placeholder, 'Bonjour $1 !', 'apply: [data-i18n-placeholder] sets placeholder');
	eq(els[4]._attrs['aria-label'], 'EN only', 'apply: [data-i18n-aria] sets aria-label (en fallback)');
	I.apply(null); // must not throw
	I.apply({});   // must not throw
	ok(true, 'apply: null / non-DOM roots are ignored without throwing');

	/* ---------------- init / reinit ---------------- */
	resetI18n();
	const chromeWithStorage = (language) => setChrome({
		storage: { local: { get: async () => ({ settings: { language } }) } },
		runtime: { getURL: (p) => 'mem://' + p.replace(/^\/+/, '') },
	});
	chromeWithStorage('fr');
	stubFetch({ 'mem://_locales/fr/messages.json': frJson, 'mem://_locales/en/messages.json': enJson });
	const locale = await I.init();
	eq(locale, 'fr', 'init: the stored choice resolves the locale');
	eq(I._locale, 'fr', 'init: sets the active locale');
	eq(I.t('hello', null, ['Gene']), 'Bonjour Gene !', 'init: translations work afterwards');

	chromeWithStorage('auto');
	setNavigator({ language: 'es-ES' }); // a supported system language resolves through auto
	eq(await I.init(), 'es', 'init: auto follows the system locale');

	let seen = null;
	I.onChange((loc) => { seen = loc; });
	I.onChange(() => { throw new Error('listener bug'); }); // must not break reinit
	chromeWithStorage('fr');
	const after = await I.reinit();
	eq(after, 'fr', 'reinit: returns the new locale');
	eq(seen, 'fr', 'reinit: notifies onChange listeners');

	/* ---------------- dictionary consistency (the i18n hard rule) ---------------- */
	const langs = ['en', 'fr', 'es', 'uk'];
	const dicts = {};
	for (const l of langs) {
		const url = new URL('../_locales/' + l + '/messages.json', import.meta.url);
		dicts[l] = JSON.parse(readFileSync(url, 'utf8'));
	}
	const enKeys = Object.keys(dicts.en).sort();
	for (const l of ['fr', 'es', 'uk']) {
		const keys = Object.keys(dicts[l]).sort();
		eq(keys.length, enKeys.length, `dictionaries: ${l} has the same key count as en`);
		const missing = enKeys.filter((k) => !dicts[l][k]);
		eq(missing, [], `dictionaries: ${l} is missing no en key` + (missing.length ? ' -> ' + missing.join(',') : ''));
	}
	let malformed = [];
	for (const l of langs) {
		for (const [k, v] of Object.entries(dicts[l])) {
			if (!v || typeof v.message !== 'string' || !v.message.length) malformed.push(l + ':' + k);
		}
	}
	eq(malformed, [], 'dictionaries: every entry in every locale has a non-empty message');

	console.log(`\n${pass} passed, ${fail} failed`);
	process.exit(fail ? 1 : 0);
})().catch((err) => {
	console.error('test harness error:', err);
	process.exit(1);
});