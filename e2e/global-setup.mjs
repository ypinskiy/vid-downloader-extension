/* globalSetup — generate the test media once per run (idempotent). */
import { generateMedia } from './helpers/media.mjs';

export default async function globalSetup() {
	const dir = generateMedia();
	console.log(`[e2e] media ready at ${dir}`);
}
