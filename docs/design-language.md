# Feed Me Maybe — 2027 Design Language ("Broadsheet & Signal")

## 1. Vision & Brand Character

**Feed Me Maybe** is a personal reading room and signal-over-noise RSS reader. The 2027 visual refresh preserves the warmth, full-bleed photographic identity, and theme-adaptability of the original design while replacing dated glassmorphism, floating rounded cards, and dark-only surfaces with a **bold, architectural, dual-mode editorial system**.

### Core Principles

1. **Flat Architectural Hierarchy (Zero Nested Panels)**
   - Content lives directly on the primary canvas (`--fmm-canvas`) or on a single tonal surface tier (`--fmm-surface`).
   - Regions are separated by **1px structural hairlines** (`--fmm-rule`, `--fmm-rule-strong`) and deliberate whitespace — never cards inside cards, stacked drop shadows, or `backdrop-filter` blur soup.
2. **Sharp, Crisp Geometry (Zero Rounded Borders)**
   - Primary containers, navigation rails, stream plates, toolbars, buttons (`.btn`, `.btn-icon`), inputs (`.input`, `.select`, `.textarea`), chips, and dialogs use **0px sharp architectural corners** (`border-radius: 0`).
   - Micro-chamfers (`2px` max) are reserved strictly for focus outlines and inline search `<mark>` highlights. Status spinners and tiny circular indicator dots remain round.
3. **True Dual-Mode Native (`light-dark()`) Across All 24 Skeleton Themes**
   - Every semantic color token resolves through CSS `light-dark()` and **Skeleton v5 dual tokens** (`--color-surface-950-50`, `--color-surface-700-300`, `--color-surface-600-400`).
   - `@custom-variant dark (&:where([data-mode="dark"], [data-mode="dark"] *));` is declared **before** `@import '@skeletonlabs/skeleton'` in `src/app.css`, so user-selected `light`, `dark`, and `system` modes stay strictly synchronized across all Skeleton utilities, scrollbars, and custom properties.
   - **Light mode** reads like sunlit archival paper: high-contrast ink, crisp hairline rules, and soft pastel theme-colored glows.
   - **Dark mode** reads like a nocturnal editorial studio: deep obsidian canvas lit by saturated theme-colored glows, luminous typography, and crisp hairline dividers.
   - All **24 built-in Skeleton v5 themes** (`cerberus`, `catppuccin`, `concord`, `crimson`, `dracula`, `fennec`, `hamlindigo`, `legacy`, `mint`, `modern`, `mona`, `nosh`, `nouveau`, `pine`, `reign`, `rocket`, `rose`, `rosepine`, `sahara`, `seafoam`, `terminus`, `vintage`, `vox`, `wintry`) are first-class citizens with light and dark `<meta name="theme-color">` values synced in `src/app.html` and `src/lib/stores/theme.svelte.ts`.
4. **Welcoming, Trustworthy, Accessible**
   - **WCAG AA+** contrast for body text, metadata, semantic status labels, and controls in both light and dark modes.
   - **High-visibility 2px focus rings** (`--fmm-focus-ring`) with offset, never suppressed.
   - **44px minimum touch targets** on coarse pointers and full keyboard navigation (`j`/`k`, `⌘K`, `?`).
   - **Honest motion**: fast, purposeful transitions (`140ms–220ms`) with a single consolidated `@media (prefers-reduced-motion: reduce)` safeguard.

---

## 2. Color & Semantic Token Architecture

Defined on `:root` in `src/app.css`. Switching between `light`, `dark`, `system`, or any of the 24 Skeleton themes requires zero per-theme overrides.

### Surfaces & Hairlines

| Token                  | Role                                                          | Value                                                                                                                                                                 |
| :--------------------- | :------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--fmm-canvas`         | Primary viewport background & input wells                     | `light-dark(var(--color-root-bg-light, var(--color-surface-50)), var(--color-root-bg-dark, var(--color-surface-950)))`                                                |
| `--fmm-surface`        | Single elevated surface (sidebar, cards, sticky bars, modals) | `light-dark(color-mix(in oklch, var(--color-surface-50) 94%, var(--color-surface-100)), color-mix(in oklch, var(--color-surface-950) 86%, var(--color-surface-900)))` |
| `--fmm-surface-hover`  | Interactive row, nav, or button hover state                   | `light-dark(color-mix(in oklch, var(--color-surface-200) 42%, transparent), color-mix(in oklch, var(--color-surface-800) 44%, transparent))`                          |
| `--fmm-surface-active` | Active nav, selected chip, or subtle accent callout wash      | `light-dark(color-mix(in oklch, var(--color-primary-500) 9%, transparent), color-mix(in oklch, var(--color-primary-500) 14%, transparent))`                           |
| `--fmm-rule`           | Standard `1px` grid / section hairline divider                | `light-dark(color-mix(in oklch, var(--color-surface-950) 12%, transparent), color-mix(in oklch, var(--color-surface-50) 11%, transparent))`                           |
| `--fmm-rule-strong`    | Input borders, dialogs, emphasized dividers                   | `light-dark(color-mix(in oklch, var(--color-surface-950) 24%, transparent), color-mix(in oklch, var(--color-surface-50) 22%, transparent))`                           |
| `--fmm-accent-rule`    | Active indicator bar, tab underline, left-edge accent         | `var(--fmm-accent)`                                                                                                                                                   |

### Atmosphere & Accent Gradient

- `--fmm-glow-primary/secondary/tertiary`: the theme's three `500` hues at a fixed lightness near the canvas (`0.97` light, `0.25` dark) with capped chroma. Used by the page background (`.cinematic-bg`), sidebar, and text-only cards. Keep the lightness fixed: mixing raw `500` colors into the canvas erodes text contrast.
- `--fmm-spectrum`: primary → secondary → tertiary gradient stops for small accents only (active tab underline, active nav bars, page header rule).

### Ink & Semantic Status Tokens (AA+ in Light & Dark)

Ink and accent tokens cap OKLCH lightness (`min(l, …)` light, `max(l, …)` dark) so themes with pale or murky palettes stay readable.

| Token                        | Role                                          | Value                                                                                         |
| :--------------------------- | :-------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| `--fmm-ink`                  | Primary headlines, labels, body copy          | `light-dark(surface-950 min(l, 0.3), surface-50 max(l, 0.94))`                                |
| `--fmm-ink-secondary`        | Excerpts, descriptions, secondary controls    | `light-dark(surface-700 min(l, 0.4), surface-300 max(l, 0.87))`                               |
| `--fmm-ink-muted`            | Timestamps, eyebrows, inactive tabs, counters | `light-dark(surface-600 min(l, 0.45), surface-400 max(l, 0.83))`                              |
| `--fmm-accent`               | Active links, brand signal, focus accent      | `light-dark(primary-600 min(l, 0.45), primary-400 max(l, 0.78))`                              |
| `--fmm-accent-fg`            | Active chip/badge foreground                  | `light-dark(primary-700 min(l, 0.39), primary-300 max(l, 0.82))`                              |
| `--fmm-accent-border`        | Active chip/badge border                      | `light-dark(primary-600 38%, primary-400 40%)`                                                |
| `--fmm-error-fg/bg/border`   | Errors, destructive confirmations, 410s       | `light-dark(error-700, error-300)` with 10–14% wash & 32–35% rule                             |
| `--fmm-warning-fg/bg/border` | Warnings, dormant/stale, highlights           | `light-dark(warning-800, warning-300)` with 12% wash & 34–36% rule                            |
| `--fmm-success-fg/bg/border` | Healthy feeds, saved confirmations            | `light-dark(success-700, success-300)` with 10–14% wash & 32–35% rule                         |
| `--fmm-focus-ring`           | Keyboard focus outline                        | `light-dark(var(--fmm-accent), color-mix(in oklch, var(--color-primary-300) 88%, white 12%))` |

---

## 3. Shared Architectural Primitives (`src/app.css`)

| Class / Hook                         | Purpose                                                                                         |
| :----------------------------------- | :---------------------------------------------------------------------------------------------- |
| `.glass-card`                        | Flat, sharp `0px` single-tier surface (`--fmm-surface`, `1px solid --fmm-rule`, no blur/shadow) |
| `.glass-sidebar`                     | Full-height sharp navigation rail separated by a single right hairline border                   |
| `.glass-input`                       | Sharp `0px` input/select well (`--fmm-canvas`, `1px solid --fmm-rule-strong`, crisp focus rule) |
| `.fmm-callout`                       | Inline architectural notice with `2px` left accent bar (`--fmm-accent-rule`)                    |
| `.fmm-chip` / `.fmm-chip-active`     | Sharp `0px` filter, tag, and category controls with dual-mode contrast states                   |
| `.fmm-inset-row`                     | Flat hairline-divided row (`border-top: 1px solid --fmm-rule`) for sub-items inside a surface   |
| `.fmm-kbd`                           | Sharp `0px` monospace keyboard shortcut cap                                                     |
| `.stat-card` / `.stat-value`         | Flat hairline-ruled metric tile with tabular numerals and dual-mode accent gradient             |
| `.feed-sort-tabs` / `.feed-sort-tab` | Flat hairline-underlined tab group with `3px` gradient active bottom indicator                  |
| `.settings-tab`                      | Settings section navigation tab with sharp `2px` active bottom rule                             |

---

## 4. App-Wide Route Architecture

- **Application Shell (`+layout.svelte`)**: Hairline-ruled left rail on desktop, crisp bottom core nav on mobile with top `3px` active accent bar, and quick **Light / Dark mode toggle** (`data-color-mode-toggle`) available in both desktop sidebar header and mobile drawer header.
- **Primary Route (`/`) & Streams (`/inbox`, `/saved`, `/snoozed`, `/history`, `/search`)**:
  - Content-first entry on `/` (`srOnly` heading; zero redundant pre-headings or subtitles).
  - **Single-Column Full-Bleed Editorial Stream (`ArticleList`)**: Single-column stack across all viewports (`1px solid --fmm-rule` hairlines) so dismissing or swiping away an article glides the next story straight up into the exact same slot with zero column-jumping.
  - **Reading Width & Card Spacing**: Stream pages cap at `max-w-4xl` (`56rem`). Touch and small screens keep the tight swipe stack; mouse-first screens (`min-width: 768px`, `hover: hover`, `pointer: fine`) separate cards with a `1.25rem` gap and a full hairline border. Compact rows stay flush.
  - **Lead Story (`i === 0`)**: Taller full-bleed plate (`min-h-[240px] md:min-h-[320px]`, photo stories only) with bold display headline (`text-2xl md:text-3xl`), flowing naturally into standard plates (`min-h-[180px] md:min-h-[224px]`).
  - **Full-Bleed Photo Plates (`.article-card-has-media`)**: Edge-to-edge photography with a **top-pinned dateline** (source, post date, reading time) and bottom-anchored headline + excerpt, separated by a **dual-zone velvet scrim** (`74%` top -> `14%` open middle window -> `96%` bottom). Cluster, enclosure, and Read cues adapt automatically (white-on-dark over media; dual-mode ink on text-only and compact rows).
  - **Mobile Swipe-to-Dismiss**: Horizontal pointer-gesture handling (`touch-action: pan-y pinch-zoom`, `--swipe-offset`) preserved across every card.
- **Article Reader (`/articles/[id]`)**:
  - Surrounding chrome (action bar, return pill, outline, source switcher, footnote/selection popovers, Audio Mini-Player, comments) uses sharp `0px` dual-mode `--fmm-*` surfaces with zero blur.
  - The 4 explicit **reader surface themes** (`dark`, `light`, `sepia`, `high-contrast`) remain self-contained via `data-reader-surface-theme` so selecting e.g. Dark paper while the app is in Light mode stays high-contrast and cohesive.
- **Briefing / Digest (`/digest`)**: Broadsheet Digest hero (`border-t-2 border-t-[var(--fmm-accent-rule)]`) with sharp hairline-ruled tabular edition stat cells (`Eligible`, `Read`, `Unread`, `Grouped`) and flat recommended reading rows.
- **Highlights (`/highlights`)**: Editorial quote notebook with hairline-divided rows and `2px` left accent quote bars (`--fmm-accent-rule`).
- **Feeds (`/feeds`, `/feeds/[id]`) & Recovery (`/recovery`)**: Sharp `0px` hairline-ruled management grids, dual-mode health/reason badges, opaque dual-mode sticky batch/bulk bars, and flat preview wells (`--fmm-canvas`).
- **Settings (`/settings`, `/ai`, `/memory`, `/webhooks`, `/tokens`, `/status`)**: Hairline-underlined section nav, 24-theme + System/Light/Dark `ThemeChooser`, sharp flat metric cards, and WCAG AA+ dual-mode status feedback.
- **Auth & Onboarding (`/login`, `/onboarding`, `+error`)**: Welcoming sharp `0px` architectural entry screens with a dedicated top-right **Light / Dark mode toggle**.

---

## 5. Motion & Svelte Transition Choreography

Motion is fast (`140ms–220ms`), uses enter-only transitions on dynamically dismissed items to keep synchronous triage snappy, and respects `prefers-reduced-motion: reduce`:

- **Stream Entry (`in:fly`)**: Article cards (`ArticleList`) and highlight entries (`highlights`) glide in subtly (`y: 8px`, `180ms–200ms`, `cubicOut`).
- **Expandable Panels (`transition:slide`)**: Cluster panels ("Also in N feeds"), inline tag suggestions (`ArticleTagEditor`), save-URL feedback & token callout (`saved`), and custom date filters (`history`) slide cleanly (`120ms–180ms`).
- **Overlays, Drawers & Hints (`transition:fade` / `transition:fly`)**: Mobile sidebar backdrop, `QuickJumpModal`, `KeyboardShortcuts`, Add Feed modal, article swipe hints, and `PWABanner`.
- **Tactile Hover & Focus**: Subtle `1.035x` editorial zoom on full-bleed photography (`360ms`), sharp `2px` left accent bar on text-only cards, and micro-scale press feedback on action buttons.
- **Reduced Motion**: Consolidated `@media (prefers-reduced-motion: reduce)` rule in `src/app.css` disables durations, iterations, image hover zoom, and active transforms globally.

---

## 6. Anti-Patterns Explicitly Eliminated

| Anti-Pattern                                                               | 2027 Replacement                                                                 |
| :------------------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| Nested panels / cards inside cards                                         | Single surface tier + `1px` hairline dividers (`.fmm-inset-row`, `.fmm-callout`) |
| Rounded borders (`rounded-md/lg/xl/2xl/3xl`, `rounded-full` pills)         | Sharp `0px` architectural edges (`2px` max for focus rings / `<mark>`)           |
| Heavy `backdrop-filter: blur()` glassmorphism & dark glow shadows          | Flat dual-mode tonal surfaces + theme-colored gradient canvas                    |
| Dark-only hardcoded utilities (`text-white`, `bg-black/20`, `surface-900`) | Skeleton v5 dual tokens (`light-dark()`, `--fmm-*`) + AA+ semantic status tokens |
| Mobile CSS forcing dark `surface-950/900` on light mode                    | Dual-mode `--fmm-surface` / `--fmm-canvas` inside mobile performance fallback    |
| 2-column dismiss reflow jumping cards across columns                       | Single-column full-bleed editorial stream with stable vertical slot progression  |
| Limited 6-theme dark-only subset                                           | Full 24-theme Skeleton v5 catalog with native `system` / `light` / `dark` modes  |
