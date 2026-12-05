/* Shared progress plumbing — one throttle gate for every progress pusher.
   Pure: no chrome APIs, no DOM. Loaded by the service worker (importScripts)
   and the content script (manifest content_scripts); it attaches
   PageVideoDlProgress to globalThis.

   Why this exists: three surfaces push download progress to the popup (the
   worker's chunk jobs, the worker's segment loop, the content script's
   in-page fetches) and each used to carry its own copy of the same gate —
   a burst of small reads must not flood the popup, but the FINAL value
   always goes out. One implementation, no drift. */
(() => {
	'use strict';

	const DEFAULT_INTERVAL_MS = 100; // ~10 ticks/s is plenty for a progress bar

	/** A throttled emitter: at most one call per intervalMs — EXCEPT the
	    final value (total > 0 && received >= total), which always goes out
	    so the bar settles even if nothing follows. `push` receives
	    (received, total). */
	function makeThrottledPush(intervalMs, push) {
		const gap = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_INTERVAL_MS;
		let last = 0;
		return (received, total) => {
			const now = Date.now();
			if (now - last < gap && !(total > 0 && received >= total)) return;
			last = now;
			push(received, total);
		};
	}

	(globalThis || self).PageVideoDlProgress = { DEFAULT_INTERVAL_MS, makeThrottledPush };
})();