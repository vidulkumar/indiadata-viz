# IndiaData.viz — Phase 0 Audit & Design Spec

## Architecture (as found)
- Single-page React 19 + Vite 6 + Tailwind CSS v4 (`@tailwindcss/vite`, only `@import "tailwindcss"` in `src/index.css`). No UI library — all primitives are hand-rolled in JSX, icons via `lucide-react`.
- Map: MapLibre GL 4.7.1 loaded as a CDN global (`window.maplibregl` in `index.html`), Carto dark-matter / positron basemaps. Choropleths are GeoJSON fill/line layers; CPCB stations and verified overlays are DOM markers; AQI is an IDW canvas raster overlay.
- App shell: one monolith `src/App.tsx` (~3,230 lines) owns routing (`/` map, `/upload` via `history.pushState`), boundaries, layers, selection, and all panels. Satellites: `UploadDataPage.tsx`, `CompareModal.tsx`, `CivicCharts.tsx` (benchmark chart), `CreatorStudioModal.tsx`.
- Data (real, never mocked): local SQLite via Vite middleware (`/api/local/boundaries|spatial-layers|community-layers`) on localhost, Supabase/PostGIS + Cloudflare Worker in prod; live-linked layers fetched from data.gov.in / CKAN through `src/lib/proxyCore.ts` + `liveSource.ts`. 740 boundaries (7 districts / 14 PCs / 107 ACs / 612 wards), 13 built-in metrics, 5 verified overlays, community layers.
- An earlier uncommitted change had added HUD state (`isLayerDrawerOpen`, `isInspectorOpen`, `statsTrayOpen`, `mobileSheetSnap`, `mobileTab`, boundary loading/error state, `openInspector()`) but never wired it into the JSX — the render still used the old stacked layout.

## UX / responsive status
- The map is full-bleed, with floating command controls, a layer drawer, contextual inspector, legend, and optional statistics tray.
- Mobile uses the same panel content in a draggable bottom sheet with Layers / Inspect / Stats tabs; it is not a scaled desktop sidebar row.
- Boundary loading and error states have retry UI. Fixed-position tooltip and banner placement still merits review at narrow viewport sizes.
- The current landing metric remains Green Cover, with AQI also selected. Do not change it without a product decision.
- Benchmark charts must distinguish missing metric values from actual zero values.

## Design tokens (implemented in `src/index.css`)
- Surfaces: light-first, opaque white panels with restrained borders and elevation; the dark theme remains selectable. Blur is removed from the light theme and kept minimal in dark.
- Geometry: `--radius-chip: 4px`, `--radius-control: 6px`, `--radius-panel: 9px`, `--radius-sheet: 12px`.
- Accent: restrained teal for active states and primary actions; map ramps retain ownership of metric meaning.
- Type: system UI stack; measurements and data readouts use tabular numerals via `.hud-numeric` / `font-mono`.
- Accessibility: 2px `:focus-visible` outline, ≥44px coarse-pointer targets, and reduced-motion overrides.

## Layout plan (implemented)
- **Desktop (≥1024px):** map fills 100% of the viewport. Floating glass HUD: top command bar (brand, tier switcher, focus hubs, region search, actions), collapsible left layer drawer, contextual right inspector (hidden until a selection / toggled), bottom-left legend, expandable bottom stats tray (filtered-region table), custom zoom/compass cluster.
- **Mobile (<1024px):** full-screen map, compact top glass bar (search + active-dataset pill), and a draggable multi-snap bottom sheet (`peek` 168px / `half` 52dvh / `full` 86dvh, 9px top radius) with Layers / Inspect / Stats tabs driven by the same rendered content as the desktop panels — no duplicated functionality. Bottom tab bar with 48px targets. Zero horizontal page overflow; tables scroll inside their tray.
