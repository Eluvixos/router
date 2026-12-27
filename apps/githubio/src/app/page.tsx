import Link from 'next/link';
import { DataFlowDiagram, CostComparisonWidget } from '@/components/SovereignVisuals';

const TOPOLOGY_GROUPS = [
  {
    title: 'Clos & SRv6 Cluster Fabrics',
    href: '/docs/clos-fabric',
    detail: 'Rail-optimized ECMP, SRv6 uSID routing, and multi-rack telemetry meshes for sovereign K3s GPU fleets.',
    meta: 'Preset Group A',
  },
  {
    title: 'Blackwell NVFP4 & Hadamard W4A4',
    href: '/docs/quantization',
    detail: 'Zero-cost local quantization routing tiers matching prompt complexity to INT4/FP4/FP8 silicon pools.',
    meta: 'Preset Group B',
  },
  {
    title: 'Confidential Silicon (SEV-SNP / TDX)',
    href: '/docs/confidential-computing',
    detail: 'Attested TEE enclave verification before dispatching proprietary code, PII, or legal memory vaults.',
    meta: 'Preset Group C',
  },
  {
    title: 'Disaggregated RDMA P/D Serving',
    href: '/docs/disaggregated-serving',
    detail: 'Split prefill and decode worker pools over RDMA with deterministic KV-cache locality.',
    meta: 'Preset Group D',
  },
  {
    title: 'Neuro-Symbolic CRS Slicer',
    href: '/docs/neuro-symbolic-crs',
    detail: 'Structured constraint slicing and deterministic verifier fallbacks for autonomous SWE harnesses.',
    meta: 'Preset Group E',
  },
  {
    title: 'Sovereign Homelab & Air-Gapped',
    href: '/docs/local-engines',
    detail: 'Ollama, vLLM, RamaLama, ComfyUI, and Lemonade local engines behind one OpenAI-compatible port.',
    meta: 'Preset Group F',
  },
];

export default function Home() {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

  return (
    <div className="flex flex-col w-full bg-[#07070d]">
      {/* FIRST VIEWPORT: Centered Altar + Bilateral Manuscript Marginalia */}
      <section className="pcb-ground relative w-full overflow-hidden border-b border-[#e2b857]/25">
        <div className="relative mx-auto max-w-[1440px] min-h-[calc(100vh-54px)] lg:min-h-[702px] flex flex-col justify-between">
          {/* Bilateral Hairline Frame */}
          <div className="relative flex-1 grid grid-cols-1 lg:grid-cols-[200px_1fr_200px] xl:grid-cols-[224px_1fr_224px]">
            {/* Left Marginalia Column */}
            <aside className="hidden lg:flex flex-col justify-center px-7 border-r border-[#e2b857]/25 text-right select-none">
              <div className="space-y-6 font-mono text-[11px] tracking-[0.12em] uppercase tabular-nums">
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#e2b857]">01 &middot; :3588</div>
                  <div className="text-[#b8b09c] mt-1">Router</div>
                </div>
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#28e5ff]">02 &middot; :3590</div>
                  <div className="text-[#b8b09c] mt-1">Brain</div>
                </div>
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#e2b857]">03 &middot; :3591</div>
                  <div className="text-[#b8b09c] mt-1">Voice</div>
                </div>
                <div>
                  <div className="text-[#e13b5a]">Privacy Guard</div>
                  <div className="text-[#b8b09c] mt-1">&middot; DLP</div>
                </div>
              </div>
            </aside>

            {/* Center Altar */}
            <div className="relative flex flex-col items-center justify-center px-6 py-12 lg:py-10 min-h-[540px] lg:min-h-[580px] overflow-hidden">
              {/* Astrolabe Mandala Raster Plate */}
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
                <img
                  src={`${basePath}/plates/astrolabe-mandala.png`}
                  alt="Concentric routing-astrolabe silicon wafer mandala"
                  className="astrolabe-spin w-[660px] md:w-[780px] lg:w-[864px] max-w-none h-auto opacity-85 mix-blend-lighten select-none"
                />
                {/* Soft obsidian radial scrim strictly behind center text for crisp legibility */}
                <div
                  aria-hidden="true"
                  className="absolute inset-0"
                  style={{
                    background:
                      'radial-gradient(circle at 50% 48%, rgba(7, 7, 13, 0.86) 0%, rgba(7, 7, 13, 0.62) 22%, rgba(7, 7, 13, 0.04) 48%, rgba(7, 7, 13, 0.35) 100%)',
                  }}
                />
              </div>

              {/* Centerpiece Typography & Axonwall Wax Seal */}
              <div className="relative z-10 flex flex-col items-center text-center max-w-2xl">
                <h1 className="font-display font-bold uppercase text-[#f2edd9] text-[36px] sm:text-[46px] lg:text-[52px] leading-[1.05] tracking-[0.06em] text-balance">
                  Sovereign AI.
                  <br />
                  Etched in Silicon.
                </h1>

                <p className="mt-4 max-w-[440px] text-[15px] sm:text-[16px] leading-[1.55] text-[#c8c0ac]">
                  Local-first routing, encrypted multi-tenant AI vaults, and Ring-0 firewalling for cluster operators.
                </p>

                {/* Approved Axonwall Double-Axes Crimson Wax Seal Plate */}
                <div className="my-5 flex items-center justify-center">
                  <img
                    src={`${basePath}/plates/wax-seal.png`}
                    alt="Axonwall double battle-axes on shield crimson wax seal"
                    className="w-[88px] h-[88px] sm:w-[96px] sm:h-[96px] object-contain drop-shadow-[0_10px_24px_rgba(0,0,0,0.75)] select-none"
                  />
                </div>

                {/* Primary & Secondary Actions */}
                <div className="flex flex-col items-center gap-3">
                  <Link
                    href="/app"
                    className="inline-flex items-center justify-center bg-[#e2b857] hover:bg-[#f0cc74] text-[#07070d] font-sans font-semibold text-[14px] tracking-[0.02em] px-7 py-2.5 transition-colors"
                  >
                    Launch Simulator
                  </Link>
                  <Link
                    href="/docs/getting-started"
                    className="text-[13px] font-sans text-[#d4c49a] hover:text-[#28e5ff] underline underline-offset-4 transition-colors"
                  >
                    Read Quickstart
                  </Link>
                </div>

                {/* Compact Mobile Marginalia Summary */}
                <div className="mt-8 grid grid-cols-2 sm:grid-cols-4 gap-3 lg:hidden w-full border-t border-[#e2b857]/25 pt-5 font-mono text-[11px] tabular-nums text-[#c9c0a9]">
                  <div>
                    <span className="text-[#e2b857] block">:3588</span> Router
                  </div>
                  <div>
                    <span className="text-[#28e5ff] block">:3590</span> Brain
                  </div>
                  <div>
                    <span className="text-[#e2b857] block">18</span> Presets
                  </div>
                  <div>
                    <span className="text-[#28e5ff] block">85%+</span> Local
                  </div>
                </div>
              </div>
            </div>

            {/* Right Marginalia Column */}
            <aside className="hidden lg:flex flex-col justify-center px-7 border-l border-[#e2b857]/25 text-left select-none">
              <div className="space-y-6 font-mono text-[11px] tracking-[0.12em] uppercase tabular-nums">
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#f2edd9]">18</div>
                  <div className="text-[#b8b09c] mt-1">Topology Presets</div>
                </div>
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#28e5ff]">85%+</div>
                  <div className="text-[#b8b09c] mt-1">Local Offload</div>
                </div>
                <div className="pb-5 border-b border-[#e2b857]/20">
                  <div className="text-[#e2b857]">$0/TOK</div>
                  <div className="text-[#b8b09c] mt-1">Local Tiers</div>
                </div>
                <div>
                  <div className="text-[#b8b09c]">Release</div>
                  <div className="text-[#f2edd9] mt-1">v1.0.24</div>
                </div>
              </div>
            </aside>
          </div>

          {/* Ornamental Divider & Bottom Three-Column Codex Band */}
          <div className="relative z-10 border-t border-[#e2b857]/35 bg-[#070810]/95">
            <div className="flex items-center justify-center gap-4 px-6 py-2.5 border-b border-[#e2b857]/20">
              <span className="h-px flex-1 max-w-[340px] bg-[#e2b857]/30" />
              <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-[#e2b857]">
                The Sovereign Stack
              </span>
              <span className="h-px flex-1 max-w-[340px] bg-[#e2b857]/30" />
            </div>

            <div className="mx-auto max-w-[1200px] grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-[#e2b857]/25">
              <Link
                href="/docs/switchyard"
                className="group block px-7 py-5 hover:bg-[#0d1120]/70 transition-colors text-center"
              >
                <div className="font-display font-bold text-[15px] uppercase tracking-[0.12em] text-[#f2edd9] group-hover:text-[#28e5ff] transition-colors">
                  Eluvix Router
                </div>
                <p className="mt-1.5 text-[12px] leading-relaxed text-[#9e9684]">
                  Port :3588 L7 Switchyard shifting 85%+ of token burn to $0 local GPUs.
                </p>
              </Link>

              <Link
                href="/docs/memory"
                className="group block px-7 py-5 hover:bg-[#0d1120]/70 transition-colors text-center"
              >
                <div className="font-display font-bold text-[15px] uppercase tracking-[0.12em] text-[#f2edd9] group-hover:text-[#28e5ff] transition-colors">
                  Eluvix Brain
                </div>
                <p className="mt-1.5 text-[12px] leading-relaxed text-[#9e9684]">
                  Ports :3590 / :3591 encrypted multi-tenant AI vaults with Passkey approvals.
                </p>
              </Link>

              <Link
                href="/docs/confidential-computing"
                className="group block px-7 py-5 hover:bg-[#0d1120]/70 transition-colors text-center"
              >
                <div className="font-display font-bold text-[15px] uppercase tracking-[0.12em] text-[#f2edd9] group-hover:text-[#28e5ff] transition-colors">
                  EluvixOS / Axonwall
                </div>
                <p className="mt-1.5 text-[12px] leading-relaxed text-[#9e9684]">
                  Signed UKI firewall and Ring-0 Vigilante SOC perimeter defense.
                </p>
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* SECTION 2: Interactive In-Flight Pipeline */}
      <section className="mx-auto w-full max-w-[1280px] px-5 md:px-10 py-20">
        <DataFlowDiagram />
      </section>

      {/* SECTION 3: 18 Deterministic Topology Presets Ledger */}
      <section className="border-t border-b border-[#2a2419] bg-[#06070f]">
        <div className="mx-auto max-w-[1280px] px-5 md:px-10 py-20">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 mb-12">
            <div>
              <h2 className="font-display font-bold text-3xl md:text-4xl text-[#f2edd9] tracking-tight">
                18 Deterministic Topology Presets
              </h2>
              <p className="text-base text-[#9e9684] mt-2 max-w-2xl">
                Load production-grade routing graphs directly inside the Eluvix Visual Node Routing Editor — from single-GPU homelabs to multi-rack Clos fabrics.
              </p>
            </div>
            <Link
              href="/docs/layouts"
              className="text-sm font-mono text-[#e2b857] hover:text-[#28e5ff] underline underline-offset-4 shrink-0"
            >
              Browse All 18 Presets
            </Link>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 border-t border-l border-[#2a2419]">
            {TOPOLOGY_GROUPS.map((item) => (
              <Link
                key={item.title}
                href={item.href}
                className="group p-6 border-r border-b border-[#2a2419] bg-[#080a14] hover:bg-[#0d1122] transition-colors flex flex-col justify-between gap-5"
              >
                <div>
                  <h3 className="font-display font-bold text-lg text-[#f2edd9] group-hover:text-[#28e5ff] transition-colors">
                    {item.title}
                  </h3>
                  <p className="text-sm text-[#9e9684] mt-2 leading-relaxed">
                    {item.detail}
                  </p>
                </div>
                <div className="flex items-center justify-between text-xs font-mono text-[#e2b857] pt-3 border-t border-[#1a1a22]">
                  <span>{item.meta}</span>
                  <span>Read Spec</span>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* SECTION 4: Tokenomics Estimator */}
      <section className="mx-auto w-full max-w-[1280px] px-5 md:px-10 py-20">
        <CostComparisonWidget />
      </section>

      {/* SECTION 5: Quickstart Gateway Strip */}
      <section className="pcb-ground border-t border-[#e2b857]/25">
        <div className="mx-auto max-w-[1280px] px-5 md:px-10 py-20 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-10">
          <div className="max-w-xl">
            <h2 className="font-display font-bold text-3xl md:text-4xl text-[#f2edd9]">
              One Gateway. Every Local Engine.
            </h2>
            <p className="text-base text-[#b8b09c] mt-3 leading-relaxed">
              Point Cursor, OpenCode, Claude Code, or any OpenAI SDK at your local Switchyard endpoint. Zero code rewrites required.
            </p>
            <div className="flex flex-wrap items-center gap-4 mt-7">
              <Link
                href="/docs/getting-started"
                className="inline-flex items-center justify-center bg-[#e2b857] hover:bg-[#f0cc74] text-[#07070d] font-semibold text-sm px-6 py-2.5 transition-colors"
              >
                Read Quickstart
              </Link>
              <Link
                href="/app"
                className="inline-flex items-center justify-center border border-[#28e5ff]/60 text-[#28e5ff] hover:bg-[#28e5ff]/10 font-mono text-xs px-5 py-2.5 transition-colors"
              >
                Open Live Simulator
              </Link>
            </div>
          </div>

          <div className="w-full lg:w-[520px] border border-[#e2b857]/35 bg-[#060812]">
            <div className="flex items-center justify-between px-4 py-2 border-b border-[#2a2419] font-mono text-[11px] text-[#9e9684]">
              <span>http://127.0.0.1:3588/v1/chat/completions</span>
              <span className="text-[#28e5ff]">OpenAI Compatible</span>
            </div>
            <pre className="p-5 font-mono text-xs text-[#e6dfd0] overflow-x-auto leading-relaxed">
{`curl http://127.0.0.1:3588/v1/chat/completions \\
  -H "Authorization: Bearer elx_local_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Audit Clos ECMP links"}]
  }'`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}
