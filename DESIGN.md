---
version: alpha
name: Page Video Downloader
description: Design system for the Page Video Downloader Chrome extension — the toolbar popup, the docked side panel, and the settings page. A flat, dense, native-feeling utility UI that follows the OS light/dark theme.
colors:
  bg: "#ffffff"
  text: "#1f2328"
  text-soft: "#57606a"
  text-faint: "#6e7781"
  label: "#3d444d"
  panel: "#ffffff"
  panel-border: "#d9dde3"
  control-bg: "#ffffff"
  control-border: "#c6ccd4"
  hover-bg: "#f1f3f6"
  row-border: "#e2e5ea"
  thumb-bg: "#eef1f4"
  badge-text: "#444c56"
  badge-bg: "#f1f3f6"
  badge-border: "#dfe3e8"
  input-bg: "#ffffff"
  code-bg: "#eaeef2"
  primary: "#3d6ef0"
  accent: "#3d6ef0"
  accent-2: "#6ea8ff"
  accent-soft: "#1a56c4"
  info: "#0969da"
  warn: "#9a6700"
  warn-border: "#c9a227"
  ok: "#1a7f37"
  ok-bg: "#e6f6ec"
  ok-border: "#9cd0ad"
  ok-hover: "#d9f0e2"
  ok-done: "#dcf2e5"
  danger: "#cf222e"
  danger-text: "#a40e26"
  danger-bg: "#ffebe9"
  danger-border: "#ffc1bc"
  danger-hover: "#ffd7d5"
  progress-track: "#e2e5ea"
  progress-done: "#1a7f37"
  progress-error: "#cf222e"
  dark:
    bg: "#15171c"
    text: "#e8eaed"
    text-soft: "#9aa0a6"
    text-faint: "#7d838d"
    label: "#cfd4dc"
    panel: "#1a1d24"
    panel-border: "#232733"
    control-bg: "#1e222a"
    control-border: "#303540"
    hover-bg: "#262b35"
    row-border: "#232733"
    thumb-bg: "#0d0f13"
    badge-text: "#aab1bc"
    badge-bg: "#1e222a"
    badge-border: "#2b303c"
    input-bg: "#10131a"
    code-bg: "#232733"
    accent: "#3d6ef0"
    accent-2: "#6ea8ff"
    accent-soft: "#8ab4f8"
    info: "#9ecbff"
    warn: "#f0b45e"
    warn-border: "#6a5325"
    ok: "#7ee2a8"
    ok-bg: "#1d3a2a"
    ok-border: "#2f6f4f"
    ok-hover: "#234a33"
    ok-done: "#173525"
    danger: "#d05555"
    danger-text: "#f2a0a0"
    danger-bg: "#3a2020"
    danger-border: "#7a3b3b"
    danger-hover: "#4a2626"
    progress-track: "#232733"
    progress-done: "#2fae62"
    progress-error: "#d05555"
typography:
  display:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.5
  title:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.45
  body:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.45
  body-sm:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 12.5px
    fontWeight: 400
    lineHeight: 1.4
  meta:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.4
  caption:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.3
  button:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1
  button-sm:
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    fontSize: 12px
    fontWeight: 600
    lineHeight: 1.4
  mono:
    fontFamily: 'ui-monospace, Consolas, monospace'
    fontSize: 0.95em
    fontWeight: 400
rounded:
  xs: 4px
  sm: 6px
  md: 7px
  lg: 8px
  xl: 10px
  full: 999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  2xl: 32px
  3xl: 48px
components:
  page:
    backgroundColor: "{colors.bg}"
    typography: "{typography.body}"
  icon-button:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.label}"
    typography: "{typography.button-sm}"
    rounded: "{rounded.lg}"
    size: "30px"
  icon-button-hover:
    backgroundColor: "{colors.hover-bg}"
  button:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "8px 14px"
  button-danger:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.danger}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "8px 14px"
  download:
    backgroundColor: "{colors.ok-bg}"
    textColor: "{colors.ok}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "6px 12px"
  download-hover:
    backgroundColor: "{colors.ok-hover}"
    textColor: "{colors.ok}"
  download-error:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-text}"
    typography: "{typography.button}"
  download-cancel:
    backgroundColor: "{colors.danger-bg}"
    textColor: "{colors.danger-text}"
    typography: "{typography.button}"
  download-cancel-hover:
    backgroundColor: "{colors.danger-hover}"
    textColor: "{colors.danger-text}"
  download-done:
    backgroundColor: "{colors.ok-done}"
    textColor: "{colors.ok}"
    typography: "{typography.button}"
  badge:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.badge-text}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "1px 8px"
  badge-warn:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.warn}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "1px 8px"
  badge-filename:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.accent-soft}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "1px 8px"
  input:
    backgroundColor: "{colors.input-bg}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "8px 10px"
  picker:
    backgroundColor: "{colors.control-bg}"
    textColor: "{colors.label}"
    typography: "{typography.caption}"
    rounded: "{rounded.sm}"
    padding: "3px 5px"
  progress-track:
    backgroundColor: "{colors.progress-track}"
    height: "6px"
    rounded: "{rounded.full}"
  progress-fill:
    backgroundColor: "{colors.accent}"
    height: "6px"
    rounded: "{rounded.full}"
  progress-done:
    backgroundColor: "{colors.progress-done}"
    height: "6px"
    rounded: "{rounded.full}"
  progress-error:
    backgroundColor: "{colors.progress-error}"
    height: "6px"
    rounded: "{rounded.full}"
  thumbnail:
    backgroundColor: "{colors.thumb-bg}"
    rounded: "{rounded.sm}"
    width: "64px"
    height: "40px"
  section-card:
    backgroundColor: "{colors.panel}"
    rounded: "{rounded.xl}"
    padding: "16px"
  code-chip:
    backgroundColor: "{colors.code-bg}"
    rounded: "{rounded.xs}"
    typography: "{typography.mono}"
  status-text:
    textColor: "{colors.text-soft}"
    typography: "{typography.meta}"
  meta-readout:
    textColor: "{colors.info}"
    typography: "{typography.caption}"
  hint-text:
    textColor: "{colors.text-faint}"
    typography: "{typography.meta}"
---

## Overview

Page Video Downloader is a utility that lives in the browser chrome, not on the page: a 440×580 toolbar popup, the same page docked as a resizable side panel, and a settings column. The design is quiet, dense, and native — the OS font stack, flat 1px borders, zero shadows, and exactly one gradient in the whole product (the progress fill).

Two colors do the talking and everything else steps back:

- **Blue (`accent`)** — interactive chrome: checkboxes, focus rings, the in-flight progress fill.
- **Green (`ok`)** — the action and its success: the per-row Download button, done states, completed progress.

Rows must stay scannable at 11–15px across a page that can hold dozens of videos, so the palette is a strict neutral scale with semantic state colors (info / warn / ok / danger) reserved for meaning. The theme follows the OS: one token set, fully remapped for dark — no opacity tricks, no filters.

## Colors

Token names are the CSS custom properties in `popup/popup.css` and `options/options.css` (e.g. `--accent` → `accent`). The flat tokens are the light scheme; the `dark` group is the complete `prefers-color-scheme: dark` remapping, applied by overriding the same token names. Both schemes stay consistent because they are the same token set.

- **Neutrals** — `bg` (surface), `text` / `text-soft` / `text-faint` (three text steps), `label` (control text), `panel` + `panel-border` (settings cards), `control-bg` / `control-border` (buttons, inputs), `hover-bg` (the only hover step), `row-border` / `badge-border` (quiet separators), `thumb-bg` (placeholder under thumbnails), `code-bg` (inline code chips).
- **Interactive** — `accent` / `primary` (`#3d6ef0`) is the single interactive hue: checkbox `accent-color`, focus borders, the start of the progress fill. `accent-2` (`#6ea8ff`) is the fill's gradient end. `accent-soft` (`#1a56c4`) is the accent as *text* (checked toggle labels, the filename badge) — deep enough to stay readable on light surfaces.
- **Semantic state** — `info` (blue metadata; the speed/ETA readout), `warn` (amber "no audio" / "DRM" / "multi-track" badges), `ok` (green action + success), `danger` (red cancel + error). Each state ships a light `*-bg` + `*-border` pair for filled states and a `*-hover` step. State colors mark state only — never decoration.
- **Toolbar icon** — a rounded square with a play triangle, drawn by `tools/make-icons.js`: green `#22c55e` with a dark `#0b3d22` triangle when videos are found, gray `#8b939e` with a light `#f5f7fa` triangle when none.

## Typography

One family — the OS system stack — set at 14px/1.45. Four text sizes in play, a strict weight ladder, and a hard 11px floor:

- **display (20px/600)** — the settings page title, the only display text in the product.
- **title (15px/600)** — popup heading and section headings.
- **body (14px/400)** — default text. **body-sm (12.5px)** — descriptions, the rename input. **meta (12px)** — status lines, small buttons. **caption (11px)** — badges, row toggles, history metadata.
- **Weights** — 400 for text, 500 for row titles, 600 for headings, buttons, and labels. No italics.
- **mono** — `ui-monospace, Consolas, monospace` for code samples and the filename-pattern textarea, where token alignment matters.
- Titles and filenames are always single-line with ellipsis (`text-overflow: ellipsis`) — a wrapping row title breaks the scan rhythm.

## Layout

- **Popup** — a fixed 440px × 580px box with a sticky header and a vertically scrolling list. Rows are flex with `flex-wrap`: select checkbox + 64×40 thumbnail on the left, a three-line block on the right (title + badges / controls / action). Full-width elements — the rename editor, the speed/ETA readout, the row's error line, the progress bar — wrap onto their own line via `flex-basis: 100%`, so idle rows keep their height.
- **Side panel** — the same `popup.html` embedded in an iframe; `html.side-panel body` takes the panel's full width and height instead of the fixed box. One page, two hosts, zero drift.
- **Settings** — a centered 560px column (32px top padding) of section cards: 10px radius, 16px padding, full-width controls.
- Rhythm: 4–12px gaps inside rows, 12–16px between sections, 12px list gutters.

## Elevation & Depth

None. There is no `box-shadow` anywhere in the product. Depth is expressed with 1px borders and surface steps (`bg` → `control-bg` → `hover-bg`), and the sticky header is the only thing that layers. A raised surface gets a border and a slightly different `*-bg` — not a shadow.

## Shapes

- **full (999px)** — pills: badges and the progress track/fill.
- **xl (10px)** — settings section cards.
- **lg (8px)** — the standard control radius: buttons, inputs, pickers, the 30×30 icon buttons.
- **sm / md (6–7px)** — the 64×40 thumbnail, compact pickers, small row buttons.
- **xs (4px)** — inline `code` chips.
- The toolbar icon is a rounded square (~24% radius) with a play triangle — the one drawn shape in the product. Everything else is rectangles, pills, and native form controls.

## Motion & Micro-interaction

Motion is reserved for the one thing the user actually watches: the transfer.

- **progress-fill** — the fill's width eases at 250ms ease-out so byte ticks read as continuous motion without lagging behind them.
- **progress-slide** — unknown total (chunked streams): a 35%-wide segment slides across at 1.2s ease-in-out, looping.
- **progress-fade** — the end-state color (green/red) holds for 500ms, then the bar fades out over 600ms; the button keeps the final state.

Everything else is instant by design: hover is a background swap with no transition, state changes (saved / failed / paused) are immediate color swaps, and nothing else animates. The list can hold dozens of rows, so zero ambient motion is a feature, not an absence.

## Voice & Content Strategy

- **Imperative labels, two words or fewer** — Download, Save, Clear, Back. Buttons say what they do; nothing says "click here".
- **Status is a fragment** — "Checking…", "2.4 MB/s · 12s left". Present tense, compact numbers (MB/s, s), no trailing periods.
- **Errors name the attempts** — a failed row lists every strategy tried, so the user can tell a hard refusal from a timeout and act on it.
- **Tooltips carry icon meaning** — every glyph button (⬇ 🕘 ⚙ ↻) has an `data-i18n-title`; the glyph is decoration, the title is the label.
- **i18n is non-negotiable** — every user-facing string goes through `PageVideoDlI18n`, with the key present in all four locales (en / fr / es / uk). English is the fallback, never the excuse.
- **Filenames are content** — the final filename shows as a badge before download and in the rename editor; the UI never lies about what will be saved.

## Components

The full kit lives in `@popup/popup.css` (popup, side panel, history view) and `@options/options.css` (settings page).

- **page** — the surface both themes share. → `page`
- **icon-button** — 30×30 glyph button; header actions and row extras. → `icon-button`, `icon-button-hover`
- **button** — neutral 8px-radius action (Clear, Back, Save/Close). → `button`, `button-danger`
- **download** — the green per-row action; becomes the red cancel while a transfer is in flight, and settles on a "done" state. On failure it becomes the red **Retry** — EXCEPT for an unsalvageable failure (a Cloudflare interactive challenge, which no retry can pass): the button then reads **Failed** and takes the shared disabled treatment (no color change, `opacity: 0.7`), so it never offers a retry the product cannot honor. → `download`, `download-hover`, `download-error`, `download-cancel`, `download-cancel-hover`, `download-done`
- **row-error** — the failed row's reason, shown as a visible 11px line under the row content (`danger-text`, full-width via `flex-basis: 100%`, wraps — a truncated reason defeats the point). Every error states its reason here; the button's title mirrors it. → `.row-error` in `popup.css`
- **badge** — 11px pill metadata: resolution, audio, codecs (the filename badge takes the accent). The **multi-track** warning badge (`badge-warn`) flags an MSE capture whose player appended video and audio as separate SourceBuffers — the extension merges the tracks into one valid MP4 at save time, but a failed merge falls back to the raw concatenation (which may be malformed), so the warning stays — and, being an actionable data-integrity warning, it renders in BOTH row modes (minimal mode otherwise shows only the length). → `badge`, `badge-warn`, `badge-filename`
- **picker** — compact 11px `<select>` (source, quality). → `picker`
- **row-toggle** — the per-row caption-size checkbox controls (the audio options and the full-capture override): a 14px checkbox + 11px label, the accent color on the label when checked. The row's two audio toggles — **"Only Audio"** and **"Also Save Audio"** — are mutually exclusive: selecting one *disables* the other (it greys out), and unchecking the selected one re-enables it, so a video always has exactly one primary output. → `.audio-toggle`, `.also-toggle`, `.fullcap-toggle`
- **disabled state** — the product's one disabled treatment, shared by every control: `opacity: 0.6` (0.7 for the larger buttons) + `cursor: default`, no color change. It is an instant state swap — never animated. → `:disabled` rules in `popup.css`
- **input** — rename editor and settings fields; focus is the accent border. → `input`
- **progress** — 6px pill track with a gradient fill and done/error color states. → `progress-track`, `progress-fill`, `progress-done`, `progress-error`
- **thumbnail** — 64×40, 6px radius, `thumb-bg` placeholder. → `thumbnail`
- **section-card** — settings panel, 10px radius. → `section-card`
- **code-chip** — inline `code`, 4px radius. → `code-chip`
- **text treatments** — status lines, the speed/ETA readout, and hints. → `status-text`, `meta-readout`, `hint-text`
- **history view** — a compact search input (12px, `control-*` tokens, client-side name filter) beside the header actions, and per-row action buttons that stay neutral until hovered: the re-download confirmation flashes the `ok-*` family, while the destructive Remove reveals the `danger-*` family only on hover — quiet by default so a list of 50 rows never reads as all-destructive. → `input`, `button-danger` token families; `#historySearch`, `.hist-actions button.danger:hover` in `popup.css`

## Do's and Don'ts

**Do**

- Reuse the existing token set — the `:root` custom properties in `popup.css` / `options.css` are the single source of truth for both themes.
- Reserve `ok` (green) for the download action and success, `danger` for cancel/error, `accent` (blue) for interactive chrome, `warn` for capability warnings.
- Keep rows scannable: single-line title with ellipsis, 11px badges, pickers ≤150px wide.
- Add focus states as the accent color on the existing border — no outlines, no shadows.
- Route every new string through the i18n engine with the key present in all four locales.

**Don't**

- Don't add `box-shadow`, blur, or a second gradient.
- Don't animate hover or state changes; the progress bar is the only thing that moves.
- Don't introduce a web font, icon font, or icon library — the system stack, unicode glyphs, and the two generated PNGs are the whole icon story.
- Don't use pure black or pure white as text or surface; the `text` / `bg` tokens exist for a reason.
- Don't add colors outside the token set; a new state joins the `info` / `warn` / `ok` / `danger` family with its `*-bg` / `*-border` pair.
