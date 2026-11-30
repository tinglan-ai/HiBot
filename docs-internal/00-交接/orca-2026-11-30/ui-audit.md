# HiBot Desktop UI/UX & Motion Design Audit

> **Scope**: Strictly read-only audit of `apps/desktop/src/renderer/`, `apps/desktop/src/main/app.ts` + `ui-prefs.ts`, and `e2e/` gates, benchmarked against top-tier desktop AI apps (**Claude Desktop**, **Linear**, **Raycast**, **ChatGPT Desktop**) and HiBot's own `.orca/context.md` + `docs-internal/20-前端/` specs (including B1 `/` Skill Palette & Settings Skills readiness).
> **Generated**: 2026-11-28 via read-only `research` subagent (`73c0d864`).

---

## Executive Summary

HiBot v2 has a genuinely strong foundational warm-neutral palette (`#faf7f5` / `#130e0c`), disciplined modular CSS cascade (`styles.css` splitting `00-tokens.css` -> `99-responsive.css`), strict accessibility hygiene (`unnamedButtons`, focus traps, `aria-pressed`), and strong performance engineering (`106.5KB` / `120KB` gzip first-screen JS budget, `<100ms` lazy panel loading, `10k`-row virtual scrolling).

However, **six structural and visual seams** still make it feel like a well-engineered prototype rather than Linear / Raycast / Claude Desktop grade:
1. **Dark-mode accent disconnect & AA contrast failures**: `[data-theme="dark"]` hardcodes `--color-brand-solid: #7c6ce0` (`00-tokens.css:93`), which (a) ignores the user's chosen `[data-accent]` in dark mode (producing a half-blue / half-purple UI when switching accents in dark mode!) and (b) scores only **~4.14:1** against `#ffffff` button/badge text (failing WCAG AA 4.5:1). Hardcoded `.pill--ok` `#2f9e5f` (`05-base.css:270`) also scores **~3.18:1** on light `#faf7f5`. `.msg__reasoning-size` (`message-row.css:280`) scores **~3.41:1**.
2. **Double-chrome Windows titlebar & unimplemented topbar glass**: `apps/desktop/src/main/app.ts:427` uses `titleBarStyle: "default"` on Windows while `05-base.css:11-23` draws a `56px` `-webkit-app-region: drag` bar underneath (~88px vertical header cost), and `.topbar` leaves `background: transparent` instead of using its own defined `--color-topbar` (`00-tokens.css:33`).
3. **Sessions hidden behind a centered modal & no sidebar status indicators**: Left sidebar (`10-layout.css`) only lists Bots with static relative time and zero streaming/approval/error presence; multi-session switching (`SessionsPanel`) lives inside an isolated dialog (`50-sessions.css`).
4. **Chat stream virtual-scroll re-animation, user bubble inline-code contrast bug & unfinished code/tool/caret polish**:
   - `.msg { animation: rise ... }` (`30-chat.css:86`) replays on every virtualized mount/unmount during scroll.
   - **CRITICAL CONTRAST BUG**: `.msg__text code` (`32-markdown.css`) applies light `--code-bg` `#f4f0ed` without scoping `.msg--user`, leaving `#ffffff` white text on `#f4f0ed` (**1.14:1 invisible text**) inside user bubbles!
   - `<Markdown>` code blocks have zero syntax highlighting; `.caret` sits on a detached block line below text instead of inline; `<textarea rows={1}>` (`App.tsx:3197`) does not auto-grow.
5. **Monolithic single-scroll Settings & inconsistent modal chrome**: `SettingsPanel` stacks 9–10 heavy sections (plus upcoming B1 Skills) inside one 800px vertical scroll with Provider-only `测试连接`/`保存` buttons pinned to the bottom footer, while secondary dialogs lack header close (`×`) buttons and segmented controls split between GPU-sliding (`46-appearance.css`) and static swap (`72-approvals-tabs.css`).
6. **CSS cascade duplicates + dead code + missing pure-CSS micro-interactions**: Duplicate selectors across `80-tasks.css` / `84-group.css`, `64-avatar-picker.css` / `66-avatar-crop.css`, `47-system.css` / `66-avatar-crop.css`, colliding `.badge` rules (`05-base.css` vs `70-approvals.css`), `@media (min-width: 1800px)` shrinking `.sidebar` narrower than default (`99-responsive.css:206`), and zero smooth `<details>` / `@starting-style` popover / collapsible sidebar transitions.

---

## 1. Design System & Tokens Audit (`styles/00-tokens.css` & `styles/05-base.css`)

| Issue | Exact Location | Evidence & Impact |
|---|---|---|
| **Dark-mode accent override bug** | `00-tokens.css:39,93,119-157` | `[data-theme="dark"]` hardcodes `--color-brand-solid: #7c6ce0`. None of the 8 `[data-accent="..."]` blocks redefine `--color-brand-solid`. In dark mode with `blue`/`teal`/`rose`, focus rings and provider icons change accent while `.btn`, `.badge`, `.bot-item--active::before`, `input.settings__checkbox:checked`, `.session-item--current` stay violet `#7c6ce0`. |
| **WCAG AA contrast failures** | `00-tokens.css:93`, `05-base.css:270`, `message-row.css:280` | Dark `--color-brand-solid: #7c6ce0` vs `#ffffff` = **~4.14:1** (< 4.5:1 AA). `.pill--ok` `#2f9e5f` vs `#faf7f5` = **~3.18:1**. `.msg__reasoning-size` (`78%` transparent tertiary) on `#ffffff` = **~3.41:1**. |
| **Unused topbar surface token** | `00-tokens.css:33,87` vs `05-base.css:10-20` | `--color-topbar` defined in tokens, but `.topbar` sets `background: transparent; border-bottom: none;`. |
| **User bubble inline code contrast bug** | `32-markdown.css` + `message-row.css:212` | `.msg__text code` uses light `--code-bg` `#f4f0ed` while `.msg--user .msg__text` sets text `#ffffff` -> **1.14:1 invisible inline code** in user messages! |
| **Duplicate / colliding CSS blocks** | `05-base.css:328` vs `70-approvals.css:25`; `80-tasks.css:547` vs `84-group.css:238`; `64-avatar-picker.css:153` vs `66-avatar-crop.css:123`; `47-system.css:77` vs `66-avatar-crop.css:187`; `35-composer.css:34` vs `40-cards.css:653` | Global `.badge` overwritten by `position: absolute` in `70-approvals.css`; `.group-members` duplicated; `.bot-emoji` & `.bot-tier` duplicated; `.btn:disabled` `opacity: 0.45` overridden by `1`. |
| **Fragile selector coupling** | `05-base.css:235`, `86-providers.css:213,276` | `.topbar__actions > .btn:last-child`, `.provider-row__actions > .btn:last-child`, `.settings__form > .settings__field:last-of-type` rely on DOM child order instead of explicit semantic classes. |
| **Double titlebar chrome on Windows** | `main/app.ts:427` vs `05-base.css:11-23` | `titleBarStyle: "default"` on Windows + `56px` `.topbar` consumes ~88px vertical header height. |
| **Brand gradient & avatar leaks** | `05-base.css:46`, `64-avatar-picker.css:210` | `.brand::before` hardcodes violet `#8b7ae8 -> #5b45b5` instead of `var(--brand-500)`/`var(--brand-700)`. `.avatar-picker__preset-image` hardcodes `background: #fff`. |

---

## 2. Core Surfaces & High-Frequency Interactions

- **Topbar & Sidebar**:
  - `"记忆"` button (`App.tsx:2574`) sits in `.topbar__left` as a bordered `.btn--ghost.btn--sm` (`30px`) beside borderless `32px` `.topbar__bot` and `.topbar__sessions`, breaking toolbar rhythm.
  - `.pill--ok` (`05-base.css:266-274`) pops `"已连接"` with `font-size: 0` -> `var(--text-xs)` causing horizontal layout jitter.
  - Sidebar (`10-layout.css`) lacks live Bot status presence dots (streaming / approval / background job / error), doesn't surface recent sessions without opening modal, only hides `.bot-item__meta` on `:hover` (not `:focus-within`), uses `style={{ display: "none" }}` (`App.tsx:2691`) for `Ctrl+B` collapse, and shrinks to `248px` at `@media (min-width: 1800px)` (`99-responsive.css:206`).
- **Chat Stream**:
  - `.msg { animation: rise ... }` (`30-chat.css:86`) replays on every virtualized mount during scroll.
  - `.caret` (`message-row.css:328`) renders on a separate line below `<Markdown>` instead of inline with streaming prose.
  - `<Markdown>` code blocks lack lightweight syntax highlighting & horizontal overflow gradient/wrap affordances.
  - `.tool__icon` stays gray regardless of state; `<details>` in `.msg__reasoning` / `.tool__args` / `.approval__args` snap open/closed with no animation; welcome prompt chips are static generic suggestions.
- **Composer & B1 `/` Skill Palette**:
  - `<textarea rows={1}>` (`App.tsx:3197`) does not auto-grow (`field-sizing: content` in `35-composer.css:124` fixes this with 0 JS bytes).
  - `.mentions` (`35-composer.css:91`) is a bare `ul` without header, 2-line description/tags, 3px left active bar, keyboard footer hints, or `@starting-style` entrance — should share crisp `.composer-popover` styling with B1 lazy `SkillPalette`.
- **Modals & Settings**:
  - `SettingsPanel` stacks 9–10 dense sections (+ upcoming B1 Skills) inside one scroll container with Provider-only `测试连接`/`保存` pinned globally -> refactor to **2-pane Linear/Raycast Preferences layout** (sticky 180px left category rail + scoped Provider actions; already a lazy chunk so 0 first-screen JS cost!).
  - `.approvals-tabs` (`72-approvals-tabs.css`, also used by `MemoryPanel`) & `.persona-editor__views` (`88-persona-editor.css`) lack the GPU sliding thumb used in `46-appearance.css`.
  - Delete confirms (`settings-provider-delete-ok`, `session-delete-ok`) use brand-purple instead of solid danger button styling; secondary modals lack consistent top-right `×` icon close buttons (`aria-label="关闭"`).

---

## 3. Pure-CSS GPU Motion Upgrades & Headless Safety Rules

### CRITICAL Electron Headless Engine Constraint
Under `HIBOT_HEADLESS=1`, Electron does **NOT** advance CSS animations/transitions — elements freeze at **frame 0** (`13-offline.css:31`, `e2e/shot.spec.ts:32`, `e2e/responsive.spec.ts:40`, `e2e/theme.spec.ts:108`):
- **NEVER** put `opacity: 0 -> 1` keyframes on first-screen elements, `.offline-banner`, or `[data-testid=panel-loading]`.
- Settled states MUST be `opacity: 1; transform: none;` (`@starting-style` transitions are safe under `NO_ANIM_STYLE`).

### Pure-CSS GPU Upgrades (0 KB JS Budget Impact)
1. Remove `animation: rise` from `.msg` (`30-chat.css:86`) to eliminate virtual-scroll flicker; optionally animate only genuinely new live bottom messages (`.msg--fresh`) or keep static stability.
2. Add `interpolate-size: allow-keywords` + `::details-content` smooth height/opacity transitions on `.msg__reasoning`, `.tool__args`, `.approval__args`, `.persona-history-box`.
3. Port `46-appearance.css` GPU sliding thumb (`::before` + `:has(> [aria-pressed="true"])`) to `.approvals-tabs` & `.persona-editor__views`.
4. Add `@starting-style` entrance (`opacity: 0; transform: translateY(6px) scale(0.98)`) on `.mentions` and lazy B1 `SkillPalette`.
5. Add `field-sizing: content` on `.composer__input` (`min-height: 44px; max-height: 200px`).
6. Replace `display: none` sidebar collapse (`App.tsx:2691`) with `data-collapsed="true"` CSS transition.
7. Smooth `.pill--ok` hover label expansion using `interpolate-size: allow-keywords` or stable tooltip/dot.
8. Add `[data-motion="reduced"]` graceful handling across all new transitions while keeping `animation: none !important` on dialogs (`e2e/keys.spec.ts:479`).

---

## 4. Hard Gates & Selectors to Preserve

- `e2e/bundle-budget.spec.ts`: First-screen JS `<= 120KB` gzip (`106.5KB` current, `13.5KB` left, B1 `/` `<= 1.5KB`), zero `ZOD_MARKERS`. No JS animation libs!
- `e2e/lcp.spec.ts` & `e2e/perf.spec.ts`: Cold interactive `<= 1500ms`, FCP->LCP `<= 120ms`, 10-bot idle workingSet `<= 450MB`, repeat panel open `<= 16ms`. Restrict `backdrop-filter` to overlays/topbar/sticky bars (never full-screen or 100+ rows).
- `e2e/panel-open.spec.ts`: First open `<= 100ms`, `panel-loading` `<= 50ms`, repeat `<= 30ms`.
- `e2e/virtual-scroll.spec.ts`: `< 120` `.msg` in DOM, `<= 5%` frame drop, **use `padding` (never `margin`) on `.msg`**.
- `index.html` + `lib/skeleton-contrast.spec.ts` + `e2e/skeleton-theme.spec.ts`: Keep `#boot-skeleton` hex colors (`#e7e1de` / `#6b6156` / `#faf7f5` / `#130e0c`) and geometry (`56px` topbar / `264px` sidebar) synchronized.
- `e2e/cards.spec.ts`: Keep 4 distinct `.tool__status` colors, GPU `::after` shimmer on `.tool--running`, `.approval--high` left border `> 1px`, `[data-testid=task-detail-timeline]::before`.
- `e2e/keys.spec.ts`: Keep `:focus-visible` outlines, focus traps, `aria-label` on all icon buttons (zero `unnamedButtons`), `[data-motion="reduced"]` animation suppression.
- `e2e/responsive.spec.ts` & `shot-narrow.spec.ts`: `<900px` 264px drawer + `scrollWidth <= clientWidth` at `720×700` & `853×640 @ 1.5x`.
- `e2e/theme.spec.ts`: Keep `#2167ca` light `accent-blue` exact values while fixing dark mode `--color-brand-solid`.

---

## 5. Actionable P0 / P1 / P2 Blueprint

### P0 — Contrast, Correctness & Cascade Cleanup
1. Fix dark mode `--color-brand-solid` accent inheritance + WCAG AA contrast across all 8 accents (`00-tokens.css`), fix `.brand::before` (`05-base.css:46`), `.pill--ok` (`05-base.css:270`), `.msg__reasoning-size` (`message-row.css:280`).
2. Fix `.msg--user .msg__text code` & `blockquote` contrast inside dark user bubble (`32-markdown.css`).
3. Remove `.msg` `animation: rise` (`30-chat.css:86`) virtual-scroll flicker.
4. Enable `field-sizing: content` on `.composer__input` (`35-composer.css:124`).
5. Deduplicate CSS (`80-tasks.css`, `66-avatar-crop.css`, `35-composer.css`, scope `.badge` in `70-approvals.css`), fix `@media (min-width: 1800px)` sidebar width (`99-responsive.css:206` -> `296px`), replace fragile `:last-child` selectors with explicit classes.
6. Add `.btn--danger-solid` to destructive confirm OK buttons (`settings-panel.tsx`, `sessions-panel.tsx`).

### P1 — Big-Tech Visual Craft & Pure-CSS Micro-Interactions
1. Activate `--color-topbar` subtle frosted separation (`05-base.css`), evaluate Windows custom `titleBarStyle: "hidden"` + `titleBarOverlay` (`main/app.ts:427` + `.topbar` right inset, verifying E2E window geometry!), unify `"记忆"` toolbar style, smooth `.pill--ok`.
2. Port sliding thumb to `.approvals-tabs` & `.persona-editor__views`; add CSS `::details-content` smooth accordions.
3. Design shared `.composer-popover` for `@` & lazy B1 `SkillPalette` (`@starting-style`, 3px left bar, 2-line items, keyboard footer).
4. Sidebar live `BotAvatar` status dot, `:focus-within` archive action reveal, smooth `data-collapsed` collapse transition (`10-layout.css`).
5. Inline streaming `.caret`, status-tinted `.tool__icon`, `.md-code` horizontal scroll cues.

### P2 — Information Architecture & Lazy Ergonomics (0 First-Screen JS Cost)
1. Refactor lazy `SettingsPanel` to Linear/Raycast-style **2-pane navigation** (`180px` sticky left rail + right pane, including B1 Skills section; scope Provider `测试连接`/`保存` inside Provider card).
2. Add compact inline recent-sessions switcher in sidebar (keeping `SessionsPanel` for search/history).
3. Lazy-load lightweight code-block syntax highlighting chunk only when code blocks render.
4. Standardize top-right `×` icon close button (`aria-label="关闭"`) across secondary modals.

---

## 6. Playwright Light + Dark Multi-Screen Verification Plan
Extend `e2e/shot.spec.ts` / `e2e/theme.spec.ts` / `e2e/shot-narrow.spec.ts` to capture & assert Light + Dark + `accent-blue` + narrow (`720×700`, `853×640`) + ultrawide (`>=1800×900`) across: Boot skeleton, Welcome+Sidebar, Rich Chat (user inline `` `code` ``, tool cards, reasoning expanded, streaming caret), Composer multi-line & `@`/`/` popovers, Command Palette, 2-pane Settings+Skills, Memory/Approvals/Tasks modals.


---

## 7. Addendum: E2E & Windows Titlebar Compatibility Verification (Verified by 代码侦察兵)

1. **Windows Custom Titlebar (`titleBarStyle: "hidden"` + `titleBarOverlay`) Traps**:
   - E2E tests (`responsive`, `shot`, `keys`, `lcp`) do not inspect native OS caption chrome (`HIBOT_HEADLESS=1` never shows WCO overlay), so manual/real-window verification is mandatory:
     - Must pass `titleBarOverlay` (`color`/`symbolColor`) AND sync `win.setTitleBarOverlay()` on light/dark theme switches (otherwise dark mode renders a white top-right strip).
     - **Missing `no-drag` bug**: `.topbar__left` (`05-base.css:55`) and `App.tsx:2571-2581` `"记忆"` button (`data-testid=open-memory`) have NO `-webkit-app-region: no-drag`, which would make `"记忆"` (and brand/group chips) unclickable in real framed/hidden windows! Add `no-drag` to all interactive topbar items.
     - Right-side overlay (`~138×32px`) overlaps `.topbar__actions`; reserve space via `env(titlebar-area-x / width / height)` and verify `720px` narrow topbar does not overflow.
     - Recalculate `window-state.ts` `minHeight: 600` / `app.ts:415-419` content height notes (+31px content gain).
2. **Settings 2-Pane Refactor E2E Impact**:
   - **8 E2E specs currently assume single-scroll Settings DOM**: `theme.spec.ts:46-195` (expects `theme-mode-*`, `settings-provider-*`, `settings-save`, `accent-blue` together), `keys.spec.ts:468-500` & `keymap-custom.spec.ts:273` (`settings-reduced-motion`), `budget.spec.ts:45-49`, `shot-narrow.spec.ts:326-352`, `notify.spec.ts:280-291`, `export.spec.ts:250`, `permission-settings.spec.ts:45-111`.
   - **Two fake-green / strict-mode hazards**:
     - `permission-settings.spec.ts:103-111` asserts `systemTop >= permissionBottom` via `getBoundingClientRect` — if unmounted or hidden in another tab (`0 >= 0`), it becomes a fake green! Update to explicit tab-order assertion.
     - `permission-settings.spec.ts:52` & `shot-narrow.spec.ts:326` query `getByRole("button", { name: "关闭", exact: true })` assuming only one `"关闭"` button exists — adding `×` close button with `aria-label="关闭"` causes strict mode violation! Use `aria-label="关闭设置"` (or specific dialog close labels) or update those spec selectors simultaneously.
   - **Narrow `<900px` layout**: At `720×700`, a `180px` left rail leaves ~500px and breaks the 5-col `usage` table (`shot-narrow:349-352`) -> collapse left rail to horizontal tabs below `<900px`.
   - **Default tab & rollout**: Keep Gateway/Provider as default active tab (with Provider `保存`/`测试连接` inside Provider card), add `data-testid="settings-nav-<key>"`, and update the 8 E2E helper openers in the same commit.
3. **2-Stage UI + B1 Rollout Alignment**:
   - **Stage A (0-byte JS cost)**: P0.1–P0.6, P1.1 (topbar/titlebar), P1.2 (`::details-content` & sliding thumbs), P1.4 (`data-collapsed`), P2.1 (2-pane Settings + 8 E2E helper updates), P2.4 (`×` close buttons).
   - **Stage B (Shares 13.5KB entry budget with B1)**: B1 Settings Skills tab + lazy `SkillPalette` (`<=1.5KB` entry diff) + P1.3 shared composer popover + P1.4 sidebar status dots + P1.5 inline caret / `tool__icon` status tint + P2.3 lazy syntax highlight chunk.
