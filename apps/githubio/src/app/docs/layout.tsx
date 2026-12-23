import Link from 'next/link';

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="container mx-auto flex flex-col md:flex-row px-4 md:px-6 py-8 gap-10">
      
      {/* Sidebar */}
      <aside className="w-full md:w-64 shrink-0">
        <div className="sticky top-24 space-y-6">
          
          <div className="flex items-center gap-2.5 p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 shadow-md">
            <span className="text-xl">🛡️</span>
            <div>
              <div className="text-xs font-bold text-white">Sovereign Gateway</div>
              <div className="text-[10px] text-sky-400 font-mono">v1.0.14 • eluvix.com</div>
            </div>
          </div>

          <div>
            <h3 className="font-bold text-slate-100 mb-3 uppercase tracking-wider text-xs">Getting Started</h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/getting-started" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Installation & Setup
                </Link>
              </li>
              <li>
                <Link href="/docs/architecture" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Architecture & Core
                </Link>
              </li>
              <li>
                <Link href="/docs/releases" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Release Notes</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">v1.0.14</span>
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-bold text-slate-100 mb-3 uppercase tracking-wider text-xs">Core Concepts</h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/editor" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Visual Routing Editor
                </Link>
              </li>
              <li>
                <Link href="/docs/layouts" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Topology Presets &amp; Layouts
                </Link>
              </li>
              <li>
                <Link href="/docs/switchyard" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Switchyard Routing Engine
                </Link>
              </li>
              <li>
                <Link href="/docs/harnesses" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Agent Harnesses &amp; Runtimes</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-sky-500/20 text-sky-400 border border-sky-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/memory" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Memory &amp; Context Engine</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-purple-500/20 text-purple-400 border border-purple-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/security" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Security &amp; Privacy Guards
                </Link>
              </li>
              <li>
                <Link href="/docs/multimodal" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Multimodal (Vision) Routing
                </Link>
              </li>
              <li>
                <Link href="/docs/tools" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Native Tools &amp; MCP
                </Link>
              </li>
              <li>
                <Link href="/docs/secretary" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Secretary Mode 2.0</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/playground" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Trace Playground &amp; Datasets
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-bold text-slate-100 mb-3 uppercase tracking-wider text-xs">Silicon &amp; Cluster Fabrics</h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/clos-fabric" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Rail-Optimized Clos &amp; SRv6</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-indigo-500/20 text-indigo-400 border border-indigo-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/quantization" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>NVFP4 &amp; Hadamard W4A4</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-amber-500/20 text-amber-400 border border-amber-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/confidential-computing" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Confidential Silicon (TEE)</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/neuro-symbolic-crs" className="text-slate-400 hover:text-sky-400 transition-colors flex items-center justify-between">
                  <span>Neuro-Symbolic CRS Slicer</span>
                  <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-sm bg-fuchsia-500/20 text-fuchsia-400 border border-fuchsia-500/30">New</span>
                </Link>
              </li>
              <li>
                <Link href="/docs/disaggregated-serving" className="text-slate-400 hover:text-sky-400 transition-colors">
                  <span>Disaggregated RDMA P/D</span>
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="font-bold text-slate-100 mb-3 uppercase tracking-wider text-xs">Integration & Deployment</h3>
            <ul className="space-y-2 text-sm">
              <li>
                <Link href="/docs/api" className="text-slate-400 hover:text-sky-400 transition-colors">
                  OpenAI Compatible API
                </Link>
              </li>
              <li>
                <Link href="/docs/local-engines" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Local Engines &amp; Docker
                </Link>
              </li>
              <li>
                <Link href="/docs/cloud-providers" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Cloud Providers &amp; Agents
                </Link>
              </li>
              <li>
                <Link href="/docs/configurator" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Client Configurator
                </Link>
              </li>
              <li>
                <Link href="/docs/provider" className="text-slate-400 hover:text-sky-400 transition-colors">
                  GPU Compute Provider
                </Link>
              </li>
              <li>
                <Link href="/docs/observability" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Observability &amp; Activity
                </Link>
              </li>
              <li>
                <Link href="/docs/desktop" className="text-slate-400 hover:text-sky-400 transition-colors">
                  Desktop Application
                </Link>
              </li>
            </ul>
          </div>

        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0">
        <article className="prose prose-invert prose-slate max-w-none">
          {children}
        </article>
      </div>

    </div>
  );
}
