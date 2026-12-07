/* i18n — the extension's interface language (en / fr / es / uk / de / pt / ja / zh).
   A classic script so it loads two ways:
     - <script src="../shared/i18n.js"> in the popup / options pages;
     - importScripts('shared/i18n.js') in the service worker.
   It attaches PageVideoDlI18n to globalThis.

   The effective language is the user's choice (settings.language:
   'auto' | 'en' | 'fr' | 'es' | 'uk' | 'de' | 'pt' | 'ja' | 'zh'). 'auto' (the
   default) follows the SYSTEM language — the best match of the supported
   locales in navigator.language / chrome.i18n.getLocale(), falling back to
   'en'.

   Dictionaries live in _locales/{lang}/messages.json (the same files the
   manifest's default_locale uses for the store listing). Pages and the
   worker fetch their own locale's file, so a user-forced language wins
   over the browser's UI language; when the file cannot be read (test
   sandbox, missing file) every lookup simply returns null and callers
   keep their English fallback — the UI never breaks. */
(function () {
	'use strict';
	if (typeof globalThis === 'undefined') return;

	const SUPPORTED = ['en', 'fr', 'es', 'uk', 'de', 'pt', 'ja', 'zh'];

	const api = {
		SUPPORTED,
		_dictionaries: new Map(), // locale -> { key: message }
		_locale: null,            // locale active in this context
		_listeners: [],

		/** The system language mapped onto the supported locales:
		    'fr-CA' -> 'fr', 'es-MX' -> 'es', 'de-DE' -> 'en' (no German). */
		systemLocale() {
			let nav = '';
			try {
				if (typeof navigator !== 'undefined') {
					nav = (navigator.languages && navigator.languages[0]) || navigator.language || '';
				}
			} catch { /* sandbox: no navigator */ }
			if (!nav && typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getLocale) {
				try { nav = chrome.i18n.getLocale() || ''; } catch { /* older browser */ }
			}
			const lang = String(nav || '').toLowerCase().split(/[-_]/)[0];
			return SUPPORTED.indexOf(lang) >= 0 ? lang : 'en';
		},

		/** Resolve a stored choice (''/'auto'/unset -> the system locale). */
		effectiveLocale(stored) {
			const s = String(stored || 'auto').toLowerCase();
			if (SUPPORTED.indexOf(s) >= 0) return s;
			return this.systemLocale();
		},

		/** The user's stored choice ('' when never set -> 'auto'). */
		async storedLanguage() {
			try {
				if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
					&& typeof chrome.storage.local.get === 'function') {
					const { settings } = await chrome.storage.local.get('settings');
					return (settings && typeof settings.language === 'string' && settings.language) || 'auto';
				}
			} catch { /* storage unavailable: stay on 'auto' */ }
			return 'auto';
		},

		/** Load (and cache) one locale's dictionary. An empty object when the
		    file cannot be read — lookups then fall through to the fallback. */
		async loadDict(locale) {
			if (this._dictionaries.has(locale)) return this._dictionaries.get(locale);
			const dict = {};
			let url = null;
			if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
				url = chrome.runtime.getURL('_locales/' + locale + '/messages.json');
			} else if (typeof location !== 'undefined' && location.origin && /^chrome-extension:/.test(location.origin)) {
				url = '_locales/' + locale + '/messages.json';
			}
			if (url) {
				try {
					const res = await fetch(url, { cache: 'no-store' });
					if (res.ok) {
						const json = JSON.parse(await res.text());
						for (const key of Object.keys(json)) {
							const m = json[key];
							if (m && typeof m.message === 'string') dict[key] = m.message;
						}
					}
				} catch { /* unreadable dictionary: the English fallback covers it */ }
			}
			this._dictionaries.set(locale, dict);
			return dict;
		},

		/** Translate a key (with $1..$n substitutions) or return null. */
		pick(key, subs) {
			if (!key) return null;
			const subsArr = Array.isArray(subs) ? subs : (subs == null ? [] : [subs]);
			const lookup = (dict) => {
				const msg = dict && dict[key];
				if (typeof msg !== 'string' || !msg) return null;
				let out = msg;
				for (let i = 0; i < subsArr.length; i++) {
					out = out.split('$' + (i + 1)).join(String(subsArr[i]));
				}
				return out;
			};
			const locale = this._locale || 'en';
			let out = lookup(this._dictionaries.get(locale));
			if (out == null && locale !== 'en') out = lookup(this._dictionaries.get('en'));
			if (out == null && typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
				try { out = chrome.i18n.getMessage(String(key)) || null; } catch { }
			}
			return out;
		},

		/** Translate a key with a fallback: the translation when available,
		    else `fallback` — so callers always get a usable string. A
		    missing key still gets its $1..$n substitutions applied (the
		    caller passed them for the fallback too). */
		t(key, fallback, subs) {
			const out = this.pick(key, subs);
			if (out != null) return out;
			const fb = (fallback != null) ? String(fallback) : String(key || '');
			if (subs == null) return fb;
			const arr = Array.isArray(subs) ? subs : [subs];
			return fb.replace(/\$(\d+)/g, (m, n) => {
				const i = Number(n) - 1;
				return i >= 0 && i < arr.length ? String(arr[i]) : m;
			});
		},

		/** Translate a DOM subtree: [data-i18n] text, [data-i18n-title],
		    [data-i18n-placeholder], [data-i18n-aria]. Elements whose key has
		    no translation keep their existing (English) content. */
		apply(root) {
			if (!root || typeof root.querySelectorAll !== 'function') return;
			const set = (sel, attr) => {
				for (const el of root.querySelectorAll(sel)) {
					const key = el.getAttribute('data-i18n' + attr);
					if (!key) continue;
					const out = this.pick(key);
					if (out == null) continue; // keep the markup's English text
					if (attr === '') el.textContent = out;
					else if (attr === '-title') el.setAttribute('title', out);
					else if (attr === '-placeholder') el.setAttribute('placeholder', out);
					else if (attr === '-aria') el.setAttribute('aria-label', out);
				}
			};
			set('[data-i18n]', '');
			set('[data-i18n-title]', '-title');
			set('[data-i18n-placeholder]', '-placeholder');
			set('[data-i18n-aria]', '-aria');
		},

		/** Resolve the effective locale from the stored setting, load its
		    dictionary (plus the en fallback) and translate the document.
		    Returns the effective locale. Safe to call again (language change). */
		async init(root) {
			const stored = await this.storedLanguage();
			const locale = this.effectiveLocale(stored);
			this._locale = locale;
			await this.loadDict('en');
			await this.loadDict(locale);
			if (root) {
				const doc = root.ownerDocument || root;
				const html = doc && doc.documentElement;
				if (html && typeof html.setAttribute === 'function') html.setAttribute('lang', locale);
				this.apply(root);
			}
			return locale;
		},

		/** Re-resolve + re-apply after settings.language changed. */
		async reinit(root) {
			const locale = await this.init(root);
			for (const cb of this._listeners) {
				try { cb(locale); } catch { /* listener bugs must not break the page */ }
			}
			return locale;
		},

		onChange(cb) { this._listeners.push(cb); },
	};

	globalThis.PageVideoDlI18n = api;

	/* The one-line convenience wrapper every surface uses: L(key, fallback[,
	   subs]). It used to be copy-pasted into popup-core.js and options.js —
	   it lives HERE once now (the pages just reference the global). Guarded:
	   a realm that already defines L keeps its own. */
	if (typeof globalThis.L === 'undefined') {
		globalThis.L = function L(key, fallback, subs) { return api.t(key, fallback, subs); };
	}
})();
