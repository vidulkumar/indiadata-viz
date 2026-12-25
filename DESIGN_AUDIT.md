# IndiaData.viz — Phase 0 Audit & Design Spec

## Architecture (as found)
- Single-page React 19 + Vite 6 + Tailwind CSS v4 (`@tailwindcss/vite`, only `@import "tailwindcss"` in `src/index.css`). No UI library — all primitives are hand-rolled in JSX, icons via `lucide-react`.
- Map: MapLibre GL 4.7.1 loaded as a CDN global (`window.maplibregl` in `index.html`), Carto dark-matter / positron basemaps. Choropleths are GeoJSON fill/line layers; CPCB stations and verified overlays are DOM markers; AQI is an IDW canvas raster overlay.
- App shell: one monolith `src/App.tsx` (~3,230 lines) owns routing (`/` map, `/upload` via `history.pushState`), boundaries, layers, selection, and all panels. Satellites: `UploadDataPage.tsx`, `CompareModal.tsx`, `CivicCharts.tsx` (benchmark chart), `CreatorStudioModal.tsx`.
- Data (real, never mocked): local SQLite via Vite middleware (`/api/local/boundaries|spatial-layers|community-layers`) on localhost, Supabase/PostGIS + Cloudflare Worker in prod; live-linked layers fetched from data.gov.in / CKAN through `src/lib/proxyCore.ts` + `liveSource.ts`. 740 boundaries (7 districts / 14 PCs / 107 ACs / 612 wards), 13 built-in metrics, 5 verified overlays, community layers.
- An earlier uncommitted change had added HUD state (`isLayerDrawerOpen`, `isInspectorOpen`, `statsTrayOpen`, `mobileSheetSnap`, `mobileTab`, boundary loading/error state, `openInspector()`) but never wired it into the JSX — the render still used the old stacked layout.

## UX / mobile issues found
1. Bulky stacked chrome: a 56px header + 44px focus bar permanently consumed the top; left (344px) and right (384px) sidebars squeezed the map into the middle. No full-bleed canvas.
2. Mobile was just the desktop row shrunk: both sidebars stayed in the flex row, so on a phone the map collapsed to a sliver, controls clipped, and horizontal overflow was likely. No bottom sheet, no touch-target sizing, the pre-declared `mobileSheetSnap`/`mobileTab` state was dead code.
3. Stock-dashboard look: `rounded-xl`/`rounded-2xl` everywhere, pill badges (`rounded-full`), heavy shadows, teal-on-slate SaaS styling, MapLibre popup at 10px radius.
4. No loading/error/empty feedback for boundaries despite `boundaryStatus` state existing; a failed spatial DB looked like an empty map.
5. Inspector was always present (even with nothing meaningful selected) instead of contextual; map clicks didn't reveal it on mobile, and hover tooltips used fixed pixel offsets that could overflow small screens.
6. No tabular/stats view of the filtered regions — insight required hovering polygon by polygon.

## Design tokens (implemented in `src/index.css`)
- Radii (squarish): `--radius-chip: 3px`, `--radius-control: 4px`, `--radius-panel: 7px`, `--radius-sheet: 9px` (top corners on mobile). Pill (`9999px`) banned except circular map reticles/markers, which keep `border-radius: 50%`.
- Glass: `--glass-bg` / `--glass-bg-strong` / `--glass-border` / `--glass-highlight` (inset `0 1px 0` specular) / `--glass-blur: blur(17px) saturate(160%)`. Applied **only** to top-level HUD panels (`.hud-glass`) — never rows, lists, or markers. `@supports not (backdrop-filter)` falls back to near-opaque tints.
- Accent: one sharp accent `--accent: #14e0c8` (dark) / `#0d9488` (light), used only for active states and primary actions. Chrome stays monochrome slate/ink; choropleth ramps own the color.
- Type: system grotesque stack tightened (`letter-spacing: -0.01em` on headings); all data readouts use `tabular-nums` via `.hud-numeric` / `font-mono`.
- Focus: custom 2px accent outline with offset, `:focus-visible` only. Touch targets: `.hud-hit` enforces ≥44px on coarse pointers. `prefers-reduced-motion` disables transitions.

## Layout plan (implemented)
- **Desktop (≥1024px):** map fills 100% of the viewport. Floating glass HUD: top command bar (brand, tier switcher, focus hubs, region search, actions), collapsible left layer drawer, contextual right inspector (hidden until a selection / toggled), bottom-left legend, expandable bottom stats tray (filtered-region table), custom zoom/compass cluster.
- **Mobile (<1024px):** full-screen map, compact top glass bar (search + active-dataset pill), and a draggable multi-snap bottom sheet (`peek` 168px / `half` 52dvh / `full` 86dvh, 9px top radius) with Layers / Inspect / Stats tabs driven by the same rendered content as the desktop panels — no duplicated functionality. Bottom tab bar with 48px targets. Zero horizontal page overflow; tables scroll inside their tray.
