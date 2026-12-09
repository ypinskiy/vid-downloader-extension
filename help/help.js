// Help page boot: translate the markup, exactly like options.js does. The
// dictionary is read through the extension's own _locales; a realm that
// cannot read it keeps the markup's English text (the i18n engine's
// built-in degradation).
(async () => {
	const I18N = globalThis.PageVideoDlI18n;
	if (!I18N || typeof I18N.init !== 'function') return;
	try {
		await I18N.init(document);
	} catch {
		// English stays.
	}
})();