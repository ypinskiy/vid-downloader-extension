# vid-downloader-extension

A Chrome extension for downloading videos from the current page. It lists all
`<video>` elements (top frame and iframes), shows a thumbnail, title, and size
for each, and downloads them — including `blob:` and MediaSource (HLS/DASH)
streams that never exist as a plain file.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open any web page with videos and click the extension icon.

## How downloading works

The extension tries each strategy in order and uses the first one that works:

1. **MediaSource capture** — for MSE/HLS/DASH players, segments recorded from
   `SourceBuffer.appendBuffer` are reassembled into a file (name guaranteed).
2. **In-page fetch** — the video is fetched from the page's own context, which
   keeps the page's cookies and the best `Referer` fidelity. The bytes are
   streamed to the service worker and saved via an object URL, so the chosen
   filename always wins (name guaranteed).
3. **Background fetch** — if the in-page fetch is blocked (cross-origin
   without CORS), the service worker fetches the URL itself in the extension
   context, which bypasses CORS and keeps the profile's cookies. It is saved
   via an object URL, so the filename is guaranteed and a
   `Content-Disposition` header cannot override it. This path needs the
   *optional* host permission: when you click Download on a directly linked
   video, Chrome asks once (blob:/MSE videos never trigger it). You can
   decline — the extension then falls back to step 4.
4. **Direct browser download** — last resort: the browser downloads the URL
   itself. The filename is only enforced best-effort (the server's
   `Content-Disposition` can win).

## Filenames

Names come from nearby page elements, then the source file name, then the tab
title, then hostname + timestamp. Names are sanitized to be safe on Windows:
forbidden characters (`\ / : * ? " < > |`) are replaced, trailing dots and
spaces are stripped, and reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
`COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension) are rejected.

## Permissions

- `downloads` — save files.
- `tabs` — read the active tab.
- `webNavigation` — keep the icon badge accurate when frames navigate.
- `alarms` — keep the service worker alive while a download is in flight.
- **Optional:** access to `http(s)://*/*` — used for the background-fetch
  path (step 3 above) and for generating thumbnails of cross-origin videos
  (the page's canvas is tainted for them). Requested once — when the popup
  opens a page with such a video, or on a Download click. Declining it just
  means those videos show the 🎬 placeholder and downloads fall back to step 4.
