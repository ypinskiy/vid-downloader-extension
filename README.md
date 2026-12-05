# vid-downloader-extension

A Chrome extension for downloading videos from the current page. It lists all
`<video>` elements (top frame and iframes), shows a thumbnail, title, and size
for each, and downloads them — including `blob:` and MediaSource (HLS/DASH)
streams that never exist as a plain file. While a video is downloading, a
progress bar under its row tracks the actual transfer (bytes received /
total), with a one-line readout above it — the smoothed speed and the
estimated time left, e.g. `2.4 MB/s · 12s left` (speed only when the total
is unknown — chunked stream — and the line fades away with the bar when
the download settles).

The list lives in the toolbar **popup** by default, or in a docked **side
panel** if you prefer it (Settings → Interface). Right-clicking any video
offers **Download video** and **Save as audio only** without opening the
list at all.

The interface is available in **English, French, Spanish, and Ukrainian**
(Settings → Language; the default follows your system language), and the
popup, side panel, and settings page follow your operating system's
**light/dark theme** automatically — no setting to flip. HLS/DASH rows get a per-video
**quality picker** (Best available, or a specific resolution/bitrate), and
the popup's **🕘 history** view lists your last 50 downloads with their
live state — open the file, or download it again.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open any web page with videos and click the extension icon.

## How downloading works

The extension tries each strategy in order and uses the first one that works:

1. **MediaSource capture** — for MSE/HLS/DASH players, the segments the
   player appends via `SourceBuffer.appendBuffer` are written to a file in
   the page's own storage bucket as they arrive — disk-backed, so there is
   no size cap and no "partial capture" (name guaranteed). With *full
   capture* enabled for that video, the player is first driven through the
   remaining timeline (see *Streams* below) so the capture holds the whole
   stream, not just what was buffered.
2. **Direct browser download** — for directly linked files: the browser
   downloads the URL itself, so the download starts immediately and the bytes
   stream straight to disk (no in-memory buffering). The background waits for
   the final state — an interrupted download falls through to the next
   strategy — and enforces the chosen filename best-effort once the name is
   final (a server `Content-Disposition` can win while the transfer is in
   flight).
3. **In-page fetch** — the video is fetched from the page's own context, which
   keeps the page's cookies and the best `Referer` fidelity. The bytes are
   streamed to the service worker and saved via an object URL, so the chosen
   filename always wins (name guaranteed).
4. **Background fetch** — if the in-page fetch is blocked (cross-origin
   without CORS), the service worker fetches the URL itself in the extension
   context, which bypasses CORS and keeps the profile's cookies. It is saved
   via an object URL, so the filename is guaranteed and a
   `Content-Disposition` header cannot override it. This path needs the
   *optional* host permission: when you click Download on a directly linked
   video, Chrome asks once (blob:/MSE videos never trigger it).
5. **Manifest download** — when the video's source *is* the stream manifest
   (`.m3u8`/`.mpd`) there is no player to capture, so the service worker
   takes over entirely: it parses the manifest, downloads the chosen quality
   (or the highest bandwidth, when the row says *Best available*), fetches
   every segment in order, and concatenates them into the file. The DASH
   initialization segment leads the stream (without it an fMP4 would not
   play), HLS-TS streams are saved with a `.ts` name, and the usual funnel
   applies — folder, conflict, save-as, audio, notifications, history.
   It needs the *optional* host permission (asked once, like step 4).

## Settings

The settings page (gear button in the popup, or the extension's *Options*)
persists its options in `chrome.storage.local`; they apply to the next
download, no reload needed.

### Language

- **Interface language** — **System** (default), **English**, **Français**,
  **Español**, or **Українська**. "System" follows the browser's language
  and maps it onto the supported set (a French, Spanish, or Ukrainian system
  language gives the matching interface; anything else — German, Japanese, …
  — falls back to English).
  Changing it re-translates the popup, side panel, settings page, and the
  background's own notifications immediately, without a reload. The
  dictionaries live in `_locales/{en,fr,es,uk}/messages.json`; any string
  without a translation keeps its English text, so the UI can never break.

### Appearance

- **Light/dark theme** — follows your operating system automatically
  (`prefers-color-scheme`); the popup, side panel, and settings page all
  switch with it, and the form controls, scrollbars, and native dropdowns
  are told the same, so nothing fights the platform. There is no setting
  for it on purpose: one less thing to keep in sync with the OS.

### Interface

- **Show the list in** — the **popup** (default) or the **side panel**.
  Both show the exact same list and controls (the side panel is the same
  page, embedded in `sidepanel/sidepanel.html`), so they can never drift
  apart. The side panel docks next to the page and stays open while you
  browse — it re-scans the page automatically when you reload it or switch
  tabs, so it never needs reopening. The change applies immediately (no
  reload); with the panel selected, clicking the toolbar icon opens it.

### Download location

- **Subfolder** — files always land in the browser's download folder
  (an extension cannot change that root); optionally they are filed into a
  subfolder (e.g. `Videos/MyChannel`), created automatically.
- **Organize into site folders** — each video is additionally saved into a
  subfolder named after the page's host (`Videos/example.com/clip.mp4`),
  stacked on top of the subfolder above.

### File naming

- **Filename pattern** — a template for every downloaded file with the
  tokens `{title}`, `{host}`, `{frame}`, `{date}`, `{time}`,
  `{resolution}`, `{duration}`, `{size}`, `{index}`, `{ext}`
  (e.g. `{title} [{host}] {date}`). Empty = the built-in naming rules
  below. Names are sanitized the same way either way. `{frame}` is the
  host of the frame the video lives in (= `{host}` for the top frame);
  `{resolution}` (`1280x720`), `{duration}` (`1:23`) and `{size}`
  (`12.3 MB`) stay empty when unknown; `{index}` is the video's position
  in the popup list (`01`, `02`, …).
- **Conflict handling** — what happens when the filename already exists:
  number the new file (keep both, the default), replace the existing
  file, or ask each time.
- **Ask where to save** — show the browser's "Save as" dialog before
  every download.

### Audio

- **Save videos as audio only** — extracts the audio track of each video
  and saves it as an audio file instead of the video itself (decoded with
  the Web Audio API). The download button is labeled **Audio** while it is
  on. This path always goes through the in-memory strategies (the
  browser-driven direct download would save the video file as-is), and
  fails with a clear error when the video has no decodable audio track.
- **Also save audio** (per-row toggle) — keeps the video *and* adds a
  separate audio file, in one click. The video is primary and keeps its own
  extension; the audio file reuses the same decode + encode path above (so
  the *Audio format*, bitrate and ID3-tag settings apply to it). The button
  is labeled **Video + Audio**. If the audio track cannot be decoded, the
  video still counts as saved and the audio failure is surfaced.
- **Audio format** — **WAV** (16-bit PCM, the zero-dependency default) or
  **MP3**, encoded in the service worker with the bundled [lamejs](https://github.com/chr15m/lamejs)
  encoder (`vendor/lame.min.js` — no CDN, no online service). MP3 files
  are much smaller; quality is CBR at the chosen bitrate.
- **MP3 bitrate** — 128 / 192 / 256 kbps (default 192).
- **MP3 tags** — MP3 files are written with ID3v2 tags: the title is the
  video's name, the artist the host of the page it came from (so the audio
  stays identifiable after it leaves the site). WAV has no standard title
  metadata, so tags are MP3-only.

### Batch download

- **Maximum concurrent downloads** — the "Download all" button in the
  popup downloads every idle row with at most this many transfers at once
  (default 1 = one at a time, the old behavior). The concurrency lives in
  the popup; the background already isolates jobs, progress, and
  keep-alive per transfer.

### List

Which of the videos found on a page are shown in the popup, and how the
list stays up to date. The filters are off by default — everything found
is listed.

- **Live mode — add new videos as they appear** — off by default. With it
  on, the popup/panel keeps watching the page while it is open: videos that
  are added later (a player that loads in, an autoplay clip) are appended
  to the list automatically instead of waiting for a re-scan. Hidden
  players are not added (they would be filtered out anyway). A plain
  re-scan never re-adds what is already listed.
- **Hide hidden or zero-size videos** — skips players that are not visible
  on the page (`display: none`, a hidden iframe, a 0×0 player) —
  typically ads and preloaded background media. Applied by the content
  script, so the toolbar badge count agrees with the popup list.
- **Hide duplicate videos (same source)** — when the same file appears in
  several places (e.g. an iframe and the top page both embedding it), only
  the first occurrence is shown. An identical URL is always the same file,
  so the comparison is exact; rows without a source are never collapsed.

When the filters leave the list empty, the popup says how many videos were
found and hidden instead of "no videos found".

### Streams

- **Full capture for MSE streams (HLS / DASH)** — off by default. A
  MediaSource capture only holds the segments the player has buffered, so
  with this off you get what the player has seen so far. With it on, the
  downloader first mutes the player and fast-seeks it through the remaining
  timeline (in ~5% hops, up to about a minute, giving up if the player stops
  making progress) so the player fetches and appends the rest of the stream
  — the whole file is captured, at the cost of waiting and of extra
  bandwidth. Stream rows in the popup carry a per-video **full capture**
  toggle that overrides this setting for that one download (see below).
  The player's mute, rate, and pause state are restored afterwards.

  **No capture cap.** The capture is written to disk in the page's storage
  bucket as the segments arrive, so a MediaSource capture is not limited by
  memory — a two-hour stream is saved whole, not truncated to a partial
  file. Canceled or failed saves keep the capture on disk, so a retry
  re-saves what was captured without re-driving the player.

### Notifications

- **A failed download is always notified.** The moment every download path
  has been exhausted (server refusal such as HTTP 403, a dropped save, a
  broken stream, …) a system notification is shown naming the file and the
  reason — translated from codes like `SERVER_FORBIDDEN` into plain
  language — so a closed popup cannot hide the error. Downloads you cancel
  yourself stay quiet.
- **Notify me when a download finishes** — off by default. Adds a
  "Download complete" notification for successful saves (the toggle only
  gates the *success* notice; failures are always notified).
- Both use the *optional* `notifications` permission. The extension asks
  for it once when a download starts (or when you turn the toggle on); if
  you decline, the extension stays saved but no notification is shown (the
  worker checks the permission at save time).

### Blocked sites

- **Blocked sites** — empty by default. On a listed host the extension is
  completely off: the content scripts shut down (nothing is read or
  reported from the page), the popup shows a "disabled on this site" notice
  instead of a list, and the toolbar icon stays off. One host per line —
  schemes, paths, and ports are stripped (`https://bank.example.com/pay`
  becomes `bank.example.com`), and a host entry also covers its subdomains
  (`example.com` blocks `app.example.com`). Adding a host turns the icon
  off on already-open tabs of that site without a reload; removing it
  re-arms them.

### Settings file

- **Export…** — writes the current settings (defaults included) as a JSON
  file; the browser's "Save as" dialog lets you pick where it lands.
- **Import…** — replaces the current settings with a file's. The file's
  values go through the same validation as the form (unknown fields are
  dropped, every value clamped), and a malformed file is reported without
  saving anything.
- **Reset to defaults** — restores the built-in defaults after a confirm.

## Per-video controls

Each video row in the popup has, next to the download button:

- **audio toggle** — overrides the global audio-only setting for that one
  download (e.g. save just one video as audio while the rest stay full
  video). It defaults to the setting above and is deliberately temporary:
  it resets to the setting every time the popup is reopened or the list
  is re-scanned.
- **also-audio toggle** — save the video *and* a separate audio file in one
  click. The video is primary (it keeps its own extension); the background
  then decodes the audio track and saves a `.wav`/`.mp3` alongside it. If
  the audio track cannot be decoded, the video still counts as saved and the
  audio failure is surfaced on the button. It is mutually exclusive with the
  audio toggle (a video has one primary output) and temporary, like it.
- **full capture toggle** — stream rows (MSE/HLS/DASH) only. Overrides the
  global *full capture for MSE streams* setting for that one download:
  check it to drive the player through the whole timeline before shipping
  the capture. Same temporary semantics as the audio toggle.
- **🖼 save thumbnail** — saves the row's decoded first frame as a JPEG,
  named after the video (`<name>.jpg`). The download-folder / conflict /
  save-as settings apply, just like a video save.
- **CC save subtitles** — offered only when the video exposes subtitle
  tracks. Reads the tracks' cues from the page and saves each one as
  WebVTT (`.vtt`), one file per track (`<name>.<lang>.vtt` when there is
  more than one).
- **source picker** — a dropdown, offered only when a `<video>` has more
  than one selectable source (`currentSrc`, its `src`, and each `<source>`
  child). Without it the first source is taken silently; with it you choose
  which one to download.
- **✎ rename** — inline edit of the derived filename for that one
  download. It wins over the pattern and the built-in rules, dies with
  the row (never persisted), and the filename badge follows it.
- **select checkbox** — include this row in *Download all*. When any row is
  checked, *Download all* starts only the checked idle rows; when none are,
  it keeps the old "all idle rows" behavior — so a batch is never
  all-or-nothing.
- **Cancel** — while a download is in flight, the row's button turns into
  an enabled **Cancel**. It stops whatever is running for that video (a
  full-capture drive, the chunk stream, the browser-driven download, or the
  background fetch), and — unlike a failure — a cancel never falls through
  to the next download strategy.
- **Download all** (header, ⬇) — starts every idle row (or only the
  selected ones, when any are checked) with the configured concurrency.
- **quality picker** (manifest rows only) — when the video's source *is*
  an HLS/DASH manifest (`.m3u8`/`.mpd`), the row carries a dropdown:
  **Best available** (default — the highest-bandwidth variant) or a
  specific quality, labeled by resolution, bitrate and codec (`1280x720
  2.5 Mbps H.264`). The background parses the manifest to build it; if the
  manifest can't be read, the picker keeps *Best available* and the status
  line says why. The choice only matters for the manifest path — captured
  MSE streams always play at the quality the player chose.

## Download history

The header's **🕘** button swaps the video list for your last **50**
extension downloads (the cap is fixed — the list is a convenience, not an
archive). The background records a line the moment a save gets a downloads
id, so even a download that fails or is canceled appears, and the view
merges the **live** state from the downloads API:

- **In progress** — still running (with its live size), so a big download
  started from another tab is visible here;
- **Complete** — offers **Open file** (reveals it in the download folder)
  and **Download again**;
- **Canceled / Interrupted** — what happened, without a mystery;
- **Removed** — the file is no longer in the downloads list (deleted from
  the folder).

**Download again** repeats the save: a direct-URL source runs the browser
download from the stored URL again; a captured (blob:/MSE) source re-drives
the content script in the tab and frame it came from — if that tab is gone,
the row says the download can no longer be repeated, instead of failing
silently. The view refreshes itself on every downloads-API change while it
is open, **Clear** empties it, and **Back to videos** returns to the list
(with a fresh scan).

## Right-clicking a video

Every `<video>` on the page also gets two context-menu items — no list to
open first:

- **Download video** — saves that video through the very same strategies
  and naming rules as a row's button.
- **Save as audio only** — the same, but saves the audio track as
  `.wav`/`.mp3` (per the *Audio format* setting) instead of the video.

The background cannot tell which frame the right-click happened in, so it
asks every frame of the tab; the one the user actually right-clicked
carries a fresh mark (set by the right-click itself) and acts on it, the
others answer "no mark" and are ignored. The download's failure notice is
the same one every other failure gets.

## What the rows show

Each row carries badges for whatever the page can say about the video:

- **resolution** — the decoded size (e.g. `1280x720`) when known.
- **♪ audio / no audio** — whether the video carries an audio track:
  from the MSE buffer types for streams, from `audioTracks` for direct
  files (only once their metadata has loaded — before that the badge is
  absent rather than a false "no audio"). A **no audio** row disables
  both audio options up front, since the decode step would always fail.
- **codecs** — for MSE streams, from the `SourceBuffer` types (e.g.
  "H.264 + AAC"); a bare container type without a codec shows no badge.
- **DRM** — a warning on every row when the page requested a media key
  system (EME): a captured stream of a DRM-protected player is encrypted
  and will not play, so only non-DRM videos on such a page can be saved.

## Filenames

The title shown for a video is the highest-weighted of the page's candidate
names. The content script rates each candidate by the DOM: heading level
(h1 beats h2 beats h3), candidates above the player beat those below, the
closer a candidate sits to the video the higher it is rated. A label tied
directly to the `<video>` element (caption, `aria-label`, a heading in the
video's own container above the player, or a link to the video's own file)
is rated extra high — a heading *below* the video is content that follows
the player, not a name for it, and gets no such bonus. The popup then adds
bonuses for names that resemble the source file name or the tab title, and
keeps the winner. Matching a meaningful source file name is the strongest
signal of all (many pages use opaque file names like UUIDs, in which case
the DOM weights decide on their own).

The file name comes from that title, then the source file name, then the tab
title, then hostname + timestamp. Names are sanitized to be safe on Windows:
forbidden characters (`\ / : * ? " < > |`) are replaced, trailing dots and
spaces are stripped, and reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
`COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension) are rejected.

The resolution order for a download's name: the per-video **rename**
(✎ button), then the configured **filename pattern**, then these built-in
rules — and for audio-only saves the extension is swapped for the chosen
audio format, with the site-folder subfolder prefixed on top.

## Permissions

- `downloads` — save files (and file them into the configured subfolder).
- `contextMenus` — the right-click items on `<video>` elements
  (Download video / Save as audio only).
- `storage` — persist the settings (language, interface, location, naming,
  conflict handling, audio format, batch concurrency, live mode and the
  list filters, streams, notifications, blocked sites) and the download
  history.
- `tabs` — read the active tab.
- `webNavigation` — keep the icon badge accurate when frames navigate.
- `alarms` — keep the service worker alive while a download is in flight.
- **Optional:** `notifications` — a *failed* download is always announced
  with it (so a closed popup can't hide the error), and a *completed*
  download is announced when you also turn on the "notify on finish"
  toggle; the worker checks it at save time and stays silent without it.
  The extension asks for it once when a download starts (a user gesture).
- `http(s)://*/*` host access — **required**, granted at install (it is a
  manifest `host_permissions` entry, not a runtime prompt). Used for the
  background-fetch path (step 4 above), for the manifest download path
  (step 5: the worker must be able to read the `.m3u8`/`.mpd` and its
  segments), for generating thumbnails of cross-origin videos (the page's
  canvas is tainted for them), and for reporting the file size of directly
  linked videos (the size headers are not readable cross-origin from the
  page). It also lets the content scripts run on every http(s) page — that
  is how `<video>` elements are found in the first place.

## Development

Two test suites live in the repo.

### Unit tests (`tools/`)

Dependency-free Node scripts — no browser, no test framework, no npm install.
Each loads one pure shared module into a bare Node realm and exercises it with
stubbed globals:

- `test-naming.mjs` — the filename rules (`shared/naming.js`): sanitization,
  Windows-forbidden/reserved names, MIME→extension mapping, the four built-in
  naming rules, and the configurable pattern tokens.
- `test-fmp4.mjs` — the ISO-BMFF duration patcher (`shared/fmp4.js`): v0/v1
  atoms written in place, the guards (ftyp-first check, no moov, zero
  timescale), and 32-bit clamping.
- `test-i18n.mjs` — the i18n engine (`shared/i18n.js`): locale resolution,
  dictionary loading/caching/fallback, `$1..$n` substitution, DOM application,
  and a consistency check that all four `_locales` dictionaries carry identical
  keys with non-empty messages.

Run them all (or any one directly with `node tools/<name>.mjs`; exit code 0 =
all passed):

```powershell
Get-ChildItem tools\test-*.mjs | ForEach-Object {
  $out = node $_.FullName 2>&1
  if ($LASTEXITCODE -eq 0) { Write-Output ("PASS  " + $_.Name) }
  else { Write-Output ("FAIL  " + $_.Name); Write-Output $out }
}
```

### End-to-end tests (`e2e/`)

Playwright drives the REAL extension in a real headless Chromium against a
local media server — no mocks: real service worker, real content scripts, real
files on disk. Covers the download strategies, audio encoding (WAV/MP3), HLS/DASH
streams, MSE capture, gated streams, pause/resume/cancel, history, i18n,
settings, and filename rules.

Requirements: Node 18+, `ffmpeg` on PATH (the media fixtures are generated once
and cached in `e2e/.assets`), port 8787 free.

```powershell
cd e2e
npm install            # first time only (@playwright/test)
npx playwright test    # whole suite (~3 min, single worker)
```

GitHub Actions runs both suites on every push and pull request
(`.github/workflows/e2e.yml`).
