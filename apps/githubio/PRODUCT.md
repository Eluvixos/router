# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Cluster and homelab operators (running K3s, local GPU rigs, OpenZFS, Clos fabrics, NVFP4 quantization, and confidential silicon TEEs) alongside sovereign self-hosters building local-first AI and autonomous agent fleets.

## Product Purpose

`eluvix.com` is the public showcase, interactive simulator, and documentation portal for the full **Eluvix v2.0 ecosystem**:

1. **Eluvix Router (`:3588`, `Eluvixos/router`, current release `v1.0.24`)** — Sovereign L7 Switchyard AI routing gateway, tokenomics mitigation (shifting 85%+ of routine LLM and agent token burn to `$0.00` local hardware with hard budget caps), in-flight PII redaction and prompt-injection firewall, Visual Node Routing Editor, 18 topology presets (Rail-Optimized Clos/SRv6, NVFP4 Hadamard W4A4, SEV-SNP/TDX TEEs, RDMA P/D disaggregation, Remote GPU Peer Federation), 4-tier agent harnesses (`cai`, OpenCode, Antigravity SDK, Harness²), and Billama GPU Provider Mode.
2. **Eluvix Brain (`:3590` / `:3591`, `Eluvixos/eluvix`, `v2.0`)** — Multi-tenant sovereign personal and executive AI brain with per-tenant physical SQLite AES-256-GCM vaults, FTS5 zero-leak encrypted memory and Float32 RRF recall, WebAuthn Passkey tap approvals, 7 real-I/O first-party plugins (EluvixOS Vigilante, Cluster Telemetry, FitDjinn, OpenProject, Matrix, Markdown Vault, JMAP Email), and WatchTalk `:3591` full-duplex voice mux.
3. **EluvixOS / Axonwall** — Immutable host OS, UKI firewall, Commit-Confirm safety, and Vigilante Ring-0 eBPF/XDP SOC integrated into the cluster stack.

## Positioning

End-to-end local-first AI sovereignty from bare-metal kernel/fabric and `$0` local GPU routing all the way up to multi-tenant encrypted personal and executive AI — eliminating Big Tech surveillance and uncapped cloud token bills without sacrificing frontier reasoning when deep tasks require it.

## Operating Context

Operators evaluate Eluvix by inspecting real routing architectures, testing topology presets in the live browser simulator (`/app`), reviewing hardware and fabric docs (`/docs/*`), and deploying via Docker, pnpm, or Kubernetes Helm charts.

## Capabilities and Constraints

- Next.js 16.5.3 static export (`output: 'export'`, `images: { unoptimized: true }`, deployed to GitHub Pages at `eluvix.com` via `public/CNAME`).
- Must preserve `/app` live interactive simulator (`MockupDashboard`, `MockupEditor`, `MockupPlayground`, `MockupObservability`, `MockupConfigurator`, `MockupProvider`), all 28 `/docs/*` MDX pages, and the 20-theme `ThemeSwitcher` (available for `/docs` and `/app`, while the landing page showcases the primary visual world cleanly).
- Fix stale incumbent links/versions: update `v1.0.14` references to `v1.0.24` / Ecosystem `v2.0`, and fix `github.com/Eluvixrouter/eluvix` to `https://github.com/Eluvixos/router` (plus link `https://github.com/Eluvixos/eluvix`).
- Never fabricate customer logos, testimonials, press quotes, or unverified benchmarks; keep the interactive ROI estimator clearly labeled as an interactive model.

## Brand Commitments

- Name: **Eluvix** (`eluvix.com`).
- User-pinned aesthetic commitment: **"way more cyberpunk and sorcery"** — explicitly rejecting the incumbent 1980s BBS / generic flat Tailwind slate-and-emoji look.

## Evidence on Hand

- Existing interactive app simulator at `/app` (`apps/githubio/src/app/app/page.tsx` and `src/components/mockup/*`).
- 28 live MDX documentation pages under `apps/githubio/src/app/docs/*/page.mdx`.
- Interactive `DataFlowDiagram` and `CostComparisonWidget` in `apps/githubio/src/components/SovereignVisuals.tsx`.
- Verified release changelog in `apps/githubio/src/app/docs/releases/page.mdx`.
- Existing visual assets: `apps/githubio/public/hero-banner.jpg`, `apps/githubio/public/privacy-shield.jpg`, `apps/githubio/public/logo.svg`.

## Product Principles

1. **Architecture depth first** — show real fabrics, ports (`:3588` / `:3590` / `:3591`), guards, and topologies rather than vague AI marketing copy.
2. **Local-first sovereignty** — `$0.00` local silicon and cryptographic privacy boundaries are the headline mechanism, not an afterthought.
3. **Interactive proof** — let operators inspect routing paths, topology presets, and tokenomics directly on the page and in `/app`.
4. **Docs stay fast and readable** — editorial restraint on `/docs/*` while the landing page commits boldly to the cyberpunk-sorcery world.
