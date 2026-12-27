import Link from 'next/link';
import { ThemeSwitcher } from '@/components/ThemeSwitcher';

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="mx-auto max-w-[1344px] flex flex-col md:flex-row px-5 md:px-10 py-10 gap-10">
      {/* Sidebar */}
      <aside className="w-full md:w-64 shrink-0">
        <div className="sticky top-20 space-y-7">
          <div className="border border-[#e2b857]/30 bg-[#0b0d17] p-4 space-y-3">
            <div>
              <div className="font-display font-bold text-sm uppercase tracking-[0.12em] text-[#f2edd9]">
                Eluvix Router
              </div>
              <div className="text-[11px] text-[#28e5ff] font-mono tabular-nums mt-0.5">
                v1.0.24 &middot; router.eluvix.com
              </div>
              <a
                href="https://eluvix.com"
                className="inline-block text-[11px] font-mono text-[#e2b857] hover:text-[#28e5ff] mt-1"
              >
                &larr; eluvix.com
              </a>
            </div>
            <ThemeSwitcher />
          </div>

          <div>
            <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-3 pb-1.5 border-b border-[#2a2419]">
              Getting Started
            </h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/getting-started" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Installation &amp; Setup
                </Link>
              </li>
              <li>
                <Link href="/docs/architecture" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Architecture &amp; Core
                </Link>
              </li>
              <li>
                <Link href="/docs/releases" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors flex items-center justify-between gap-2">
                  <span>Release Notes</span>
                  <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 border border-[#e2b857]/40 text-[#e2b857]">
                    v1.0.24
                  </span>
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-3 pb-1.5 border-b border-[#2a2419]">
              Core Concepts
            </h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/editor" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Visual Routing Editor
                </Link>
              </li>
              <li>
                <Link href="/docs/layouts" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Topology Presets &amp; Layouts
                </Link>
              </li>
              <li>
                <Link href="/docs/switchyard" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Switchyard Routing Engine
                </Link>
              </li>
              <li>
                <Link href="/docs/harnesses" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Agent Harnesses &amp; Runtimes
                </Link>
              </li>
              <li>
                <Link href="/docs/memory" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Memory &amp; Context Engine
                </Link>
              </li>
              <li>
                <Link href="/docs/security" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Security &amp; Privacy Guards
                </Link>
              </li>
              <li>
                <Link href="/docs/multimodal" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Multimodal (Vision) Routing
                </Link>
              </li>
              <li>
                <Link href="/docs/tools" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Native Tools &amp; MCP
                </Link>
              </li>
              <li>
                <Link href="/docs/secretary" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Secretary Mode 2.0
                </Link>
              </li>
              <li>
                <Link href="/docs/playground" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Trace Playground &amp; Datasets
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-3 pb-1.5 border-b border-[#2a2419]">
              Silicon &amp; Cluster Fabrics
            </h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/clos-fabric" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Rail-Optimized Clos &amp; SRv6
                </Link>
              </li>
              <li>
                <Link href="/docs/quantization" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  NVFP4 &amp; Hadamard W4A4
                </Link>
              </li>
              <li>
                <Link href="/docs/confidential-computing" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Confidential Silicon (TEE)
                </Link>
              </li>
              <li>
                <Link href="/docs/neuro-symbolic-crs" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Neuro-Symbolic CRS Slicer
                </Link>
              </li>
              <li>
                <Link href="/docs/disaggregated-serving" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Disaggregated RDMA P/D
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-3 pb-1.5 border-b border-[#2a2419]">
              Integration &amp; Deployment
            </h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/api" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  OpenAI Compatible API
                </Link>
              </li>
              <li>
                <Link href="/docs/local-engines" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Local Engines &amp; Docker
                </Link>
              </li>
              <li>
                <Link href="/docs/cloud-providers" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Cloud Providers &amp; Agents
                </Link>
              </li>
              <li>
                <Link href="/docs/configurator" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Client Configurator
                </Link>
              </li>
              <li>
                <Link href="/docs/provider" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  GPU Compute Provider
                </Link>
              </li>
              <li>
                <Link href="/docs/observability" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Observability &amp; Activity
                </Link>
              </li>
              <li>
                <Link href="/docs/desktop" className="text-[#b8b09c] hover:text-[#28e5ff] transition-colors">
                  Desktop Application
                </Link>
              </li>
            </ul>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0">
        <article className="prose prose-invert prose-slate max-w-none prose-headings:font-display prose-headings:text-[#f2edd9] prose-a:text-[#28e5ff] prose-a:no-underline hover:prose-a:underline prose-strong:text-[#f2edd9] prose-code:text-[#e2b857] prose-pre:bg-[#0b0d17] prose-pre:border prose-pre:border-[#2a2419]">
          {children}
        </article>
      </div>
    </div>
  );
}
