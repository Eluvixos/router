# Eluvix Design System — Techno-Grimoire Codex

Canonical visual system for `eluvix.com` (`apps/githubio`), uniting dark obsidian-indigo etched PCB surfaces, burnished electrum rules, Cherenkov cyan routing traces, and Axonwall crimson wax-seal security markers.

## Palette & Roles

| Role | Token / Hex | Usage |
| :--- | :--- | :--- |
| Ground | `--bg` (`#07070d`) | Primary page canvas and deep obsidian base |
| Surface Plate | `--card-bg` (`#0b0d17`) | Ruled codex panels, docs sidebar card, interactive pipeline tabs |
| Elevated Panel | `--panel-bg` (`#0f1220`) | Recessed code blocks and interactive cells |
| Structural Rule | `--border` (`#2a2419`) | 1px hairlines between codex columns and ledger rows |
| Primary Ink | `--text` (`#f2edd9`) | Monumental serif headings and primary reading copy |
| Muted Ink | `--text-muted` (`#9e9684`) | Secondary descriptions, metadata labels, footer prose |
| Primary Metal / CTA | `--accent` (`#e2b857`) | Primary buttons, ornamental rules, active tab fills, section markers |
| Secondary Energy | `--accent-cyan` (`#28e5ff`) | Live port identifiers (`:3590`), hover links, active routing accents |
| Electric Blue | `--accent-blue` (`#3b82f6`) | Cyberpunk masthead rail and circuit trace highlights |
| Security Seal | `--accent-seal` (`#e13b5a`) | Privacy Guard / DLP redactions, Axonwall crest, security alerts |

## Typography (Self-Hosted WOFF2)

All fonts are self-hosted in `apps/githubio/public/fonts/` with `@font-face` declarations in `src/app/globals.css`:

- **Display:** `Libertinus Serif` (`400`, `600`, `700`) — uppercase tracked hero titles, codex column headings, wordmark
- **Body / UI:** `Source Sans 3` (`400`, `500`, `600`, `700`) — operator prose, buttons, card copy
- **Telemetry / Code:** `JetBrains Mono` (`400`, `500`, `600`) with `font-variant-numeric: tabular-nums` — ports (`:3588`, `:3590`, `:3591`), presets, versions, nav links, CLI blocks

## Shipping Raster Plates

All plates live under `apps/githubio/public/plates/` (mirrored in `apps/githubio/assets/plates/`) with matching `.png.json` sidecars and embedded provenance metadata (`impeccable embed-prompt`):

- `masthead.png` (`2016x81`) — Brushed midnight-obsidian titanium header bar with electric-blue and Cherenkov cyan chamfered rail
- `vellum-ground.png` (`512x512`) — Seamless dark matte etched cyberpunk PCB substrate tile (45-degree routed buses, micro-vias, fiberglass grit)
- `astrolabe-mandala.png` (`1376x944`) — Concentric routing-astrolabe silicon wafer mandala with burnished gold rings and Cherenkov cyan traces
- `wax-seal.png` (`512x512`, transparent PNG) — Crimson sealing-wax stamp embossed with the Axonwall crest (twin crossed battle axes on a heater shield with synaptic roots)

## Layout & Craft Invariants

- Sharp 0px rectangular geometry with 1px architectural hairlines — zero rounded SaaS card grids, zero nested cards, zero gradient text, zero emojis.
- First viewport uses a centered altar flanked by bilateral ruled marginalia (`:3588 Router`, `:3590 Brain`, `:3591 Voice`, `Privacy Guard · DLP` / `18 Topology Presets`, `85%+ Local Offload`, `$0/tok Local Tiers`, `Release v1.0.24`), anchored below by the 3-column `The Sovereign Stack` codex band.
- Browser surfaces (`::selection`, `caret-color`, scrollbars, `:focus-visible`, `text-underline-offset`) are themed directly from the obsidian/electrum/cyan palette.
- All 20 alternate themes remain active via `ThemeSwitcher` (placed in the footer and `/docs` sidebar) without cluttering the landing masthead.
