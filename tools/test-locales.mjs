#!/usr/bin/env node
/**
 * Test that all locale files are valid JSON and have the same keys as English.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const locales = ['en', 'fr', 'es', 'uk', 'de', 'pt', 'ja', 'zh'];
const baseDir = join(__dirname, '..', '_locales');

let allValid = true;
let englishKeys = null;

for (const locale of locales) {
	const filePath = join(baseDir, locale, 'messages.json');
	
	if (!existsSync(filePath)) {
		console.error(`❌ Missing locale file: ${filePath}`);
		allValid = false;
		continue;
	}
	
	try {
		const content = readFileSync(filePath, 'utf8');
		const data = JSON.parse(content);
		
		if (locale === 'en') {
			englishKeys = new Set(Object.keys(data));
			console.log(`✓ English locale has ${englishKeys.size} keys`);
		} else {
			const localeKeys = new Set(Object.keys(data));
			const missingKeys = [...englishKeys].filter(k => !localeKeys.has(k));
			const extraKeys = [...localeKeys].filter(k => !englishKeys.has(k));
			
			if (missingKeys.length > 0) {
				console.error(`❌ ${locale} is missing ${missingKeys.length} keys:`, missingKeys.slice(0, 5));
				allValid = false;
			}
			
			if (extraKeys.length > 0) {
				console.warn(`⚠ ${locale} has ${extraKeys.length} extra keys:`, extraKeys.slice(0, 5));
			}
			
			if (missingKeys.length === 0 && extraKeys.length === 0) {
				console.log(`✓ ${locale} locale has all ${localeKeys.size} keys matching English`);
			} else if (missingKeys.length === 0) {
				console.log(`✓ ${locale} locale has all required keys (${extraKeys.length} extra)`);
			}
		}
	} catch (err) {
		console.error(`❌ Invalid JSON in ${locale}/messages.json:`, err.message);
		allValid = false;
	}
}

if (allValid) {
	console.log('\n✅ All locale files are valid and have consistent keys');
	process.exit(0);
} else {
	console.log('\n❌ Some locale files have issues');
	process.exit(1);
}