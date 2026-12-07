/* Service worker entry point (manifest.json "service_worker").

   MV3 loads this file; it pulls in the worker's code — classic scripts sharing
   one global scope, in load order:

     vendor/lame.min.js  the MP3 encoder (vendored, no CDN)
     shared/i18n.js      PageVideoDlI18n -> T(key, fallback) translations (+ global L)
     shared/naming.js    PageVideoDlNaming — the filename rules (same as popup/content)
     shared/binary.js    PageVideoDlBinary — base64 bytes<->string (the one copy)
     shared/progress.js  PageVideoDlProgress — the throttled progress gate
     shared/fmp4.js      PageVideoDlFmp4.patchDuration (CMAF moov fix)
     shared/jwt.js       PageVideoDlJwt — JWT admission-token detection (token expiry)
     bg-core.js          state, settings, job registry, UI plumbing + boot calls
     bg-downloads.js     notifications, sound, badge, pinning, direct downloads,
                         history, manifests, page-context streams, pause/resume
     bg-io.js            message API, chunk jobs, offscreen bridge, audio encoding

   The imports are guarded (typeof importScripts): a context without it simply
   loads nothing — every chrome.* access inside the parts is capability-guarded.
   Do not reorder: bg-core defines the boot-time functions its own immediate calls
   need, and each part may only reference same-or-earlier files from IMMEDIATE
   top-level code (closures defer resolution, so they are safe anywhere). */

if (typeof importScripts === 'function') {
	try { importScripts('vendor/lame.min.js'); } catch (e) { console.warn('[video-dl bg] MP3 encoder failed to load:', e); }
	try { importScripts('shared/i18n.js'); } catch (e) { console.warn('[video-dl bg] i18n failed to load:', e); }
	try { importScripts('shared/naming.js'); } catch (e) { console.warn('[video-dl bg] naming failed to load:', e); }
	try { importScripts('shared/binary.js'); } catch (e) { console.warn('[video-dl bg] binary failed to load:', e); }
	try { importScripts('shared/progress.js'); } catch (e) { console.warn('[video-dl bg] progress failed to load:', e); }
	try { importScripts('shared/fmp4.js'); } catch (e) { console.warn('[video-dl bg] fmp4 failed to load:', e); }
	try { importScripts('shared/jwt.js'); } catch (e) { console.warn('[video-dl bg] jwt failed to load:', e); }
	importScripts('bg-core.js', 'bg-downloads.js', 'bg-io.js');
}
