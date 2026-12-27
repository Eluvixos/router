import type { Metadata } from 'next';
import './globals.css';
import Link from 'next/link';
import { Logo } from '@/components/Logo';
import { ThemeSwitcher } from '@/components/ThemeSwitcher';
import { THEME_INIT_SCRIPT } from '@/lib/themes';

export const metadata: Metadata = {
  title: 'Eluvix | Sovereign AI Router, Brain & Cluster Stack',
  description:
    'Local-first AI routing (:3588), encrypted multi-tenant executive vaults (:3590 / :3591), and Ring-0 EluvixOS / Axonwall firewalling for cluster and homelab operators.',
  icons: {
    icon: '/favicon.svg',
    shortcut: '/favicon.svg',
    apple: '/icon.svg',
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

  return (
    <html lang="en" className="dark scroll-smooth" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="antialiased min-h-screen flex flex-col bg-[#07070d] text-[#f2edd9]">
        {/* Top Navigation Bar backed by the approved cyberpunk masthead plate */}
        <header className="sticky top-0 z-50 w-full h-[64px] relative overflow-hidden bg-[#060812]">
          <img
            src={`${basePath}/plates/masthead.png`}
            alt=""
            aria-hidden="true"
            className="masthead-plate-img absolute inset-0 w-full h-full object-cover object-bottom pointer-events-none select-none"
          />
          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-0 h-[72%] bg-gradient-to-b from-[#050711]/95 via-[#060814]/82 to-transparent pointer-events-none"
          />
          <div className="relative z-10 mx-auto max-w-[1440px] flex h-[48px] items-center justify-between px-4 md:px-10">
            <Link
              href="/"
              className="transition-opacity hover:opacity-90 shrink-0"
              aria-label="Eluvix home"
            >
              <Logo size="md" />
            </Link>

            <nav
              aria-label="Primary navigation"
              className="hidden md:flex items-center gap-6 lg:gap-8 text-[12px] tracking-[0.06em] font-mono text-[#d8d0bc]"
            >
              <Link
                href="/app"
                className="hover:text-[#28e5ff] transition-colors"
              >
                Simulator
              </Link>
              <Link
                href="/docs/architecture"
                className="hover:text-[#28e5ff] transition-colors"
              >
                Architecture
              </Link>
              <Link
                href="/docs/clos-fabric"
                className="hover:text-[#28e5ff] transition-colors"
              >
                Clos Fabrics
              </Link>
              <Link
                href="/docs/quantization"
                className="hover:text-[#28e5ff] transition-colors"
              >
                NVFP4
              </Link>
              <Link
                href="/docs/getting-started"
                className="hover:text-[#28e5ff] transition-colors"
              >
                Docs
              </Link>
              <Link
                href="/docs/releases"
                className="hover:text-[#28e5ff] transition-colors"
              >
                Releases
              </Link>
              <a
                href="https://eluvix.com"
                className="text-[#e2b857] hover:text-[#28e5ff] transition-colors"
              >
                eluvix.com
              </a>
            </nav>

            <div className="flex items-center gap-4 shrink-0">
              <a
                href="https://github.com/Eluvixos/router"
                target="_blank"
                rel="noreferrer"
                className="hidden sm:inline-flex items-center text-[12px] font-mono tracking-[0.04em] text-[#d8d0bc] hover:text-[#28e5ff] transition-colors"
              >
                GitHub
              </a>
              <Link
                href="/app"
                className="inline-flex items-center justify-center border border-[#e2b857]/75 bg-[#070812]/80 hover:bg-[#e2b857] hover:text-[#07070d] px-3.5 py-1.5 text-[11px] font-mono font-medium tracking-[0.06em] text-[#f2edd9] transition-colors whitespace-nowrap"
              >
                Launch Simulator
              </Link>
            </div>
          </div>
        </header>

        {/* Page Content */}
        <main className="flex-1">{children}</main>

        {/* Codex Footer */}
        <footer className="border-t border-[#e2b857]/25 bg-[#06070d] pt-16 pb-12">
          <div className="mx-auto max-w-[1344px] px-5 md:px-10">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-10 pb-12 border-b border-[#2a2419]">
              <div className="md:col-span-4 space-y-4">
                <Logo size="md" />
                <p className="text-sm text-[#9e9684] leading-relaxed max-w-sm">
                  Sovereign local-first AI ecosystem uniting Switchyard routing (:3588), encrypted executive AI vaults (:3590 / :3591), and EluvixOS / Axonwall Ring-0 defense.
                </p>
                <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] font-mono text-[#c9c0a9]">
                  <span className="border border-[#e2b857]/35 px-2.5 py-1">
                    Router v1.0.24
                  </span>
                  <span className="border border-[#28e5ff]/35 px-2.5 py-1 text-[#28e5ff]">
                    Ecosystem v2.0
                  </span>
                  <span className="border border-[#2a2419] px-2.5 py-1">
                    MIT Licensed
                  </span>
                </div>
                <div className="pt-2">
                  <ThemeSwitcher />
                </div>
              </div>

              <div className="md:col-span-2">
                <h4 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-4">
                  Platform
                </h4>
                <ul className="space-y-2.5 text-sm text-[#b8b09c]">
                  <li>
                    <Link href="/app" className="hover:text-[#28e5ff] transition-colors">
                      Visual Routing Demo
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/releases" className="hover:text-[#28e5ff] transition-colors">
                      Release Notes
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/getting-started" className="hover:text-[#28e5ff] transition-colors">
                      Quickstart &amp; Install
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/architecture" className="hover:text-[#28e5ff] transition-colors">
                      Architecture
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/switchyard" className="hover:text-[#28e5ff] transition-colors">
                      Switchyard L7
                    </Link>
                  </li>
                </ul>
              </div>

              <div className="md:col-span-3">
                <h4 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-4">
                  Security &amp; Sovereignty
                </h4>
                <ul className="space-y-2.5 text-sm text-[#b8b09c]">
                  <li>
                    <Link href="/docs/confidential-computing" className="hover:text-[#28e5ff] transition-colors">
                      SEV-SNP / TDX Enclaves
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/security" className="hover:text-[#28e5ff] transition-colors">
                      Privacy Guard &amp; DLP
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/layouts" className="hover:text-[#28e5ff] transition-colors">
                      18 Topology Presets
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/memory" className="hover:text-[#28e5ff] transition-colors">
                      Memory &amp; Context Engine
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/observability" className="hover:text-[#28e5ff] transition-colors">
                      SQLite Telemetry
                    </Link>
                  </li>
                </ul>
              </div>

              <div className="md:col-span-3">
                <h4 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e2b857] mb-4">
                  Silicon &amp; Fabrics
                </h4>
                <ul className="space-y-2.5 text-sm text-[#b8b09c]">
                  <li>
                    <Link href="/docs/clos-fabric" className="hover:text-[#28e5ff] transition-colors">
                      Rail-Optimized Clos &amp; SRv6
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/quantization" className="hover:text-[#28e5ff] transition-colors">
                      Blackwell NVFP4 / W4A4
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/disaggregated-serving" className="hover:text-[#28e5ff] transition-colors">
                      Disaggregated RDMA P/D
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/neuro-symbolic-crs" className="hover:text-[#28e5ff] transition-colors">
                      Neuro-Symbolic CRS Slicer
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/desktop" className="hover:text-[#28e5ff] transition-colors">
                      Desktop App (Electron)
                    </Link>
                  </li>
                </ul>
              </div>
            </div>

            <div className="pt-8 flex flex-col sm:flex-row items-center justify-between text-xs font-mono text-[#8e8674] gap-4">
              <p>
                &copy; {new Date().getFullYear()} Eluvix Project. Sovereign local-first AI infrastructure.
              </p>
              <div className="flex flex-wrap items-center gap-5">
                <a
                  href="https://github.com/Eluvixos/router"
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-[#28e5ff] transition-colors"
                >
                  Eluvixos/router
                </a>
                <a
                  href="https://github.com/Eluvixos/eluvix"
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-[#28e5ff] transition-colors"
                >
                  Eluvixos/eluvix
                </a>
                <a
                  href="https://github.com/Eluvixos/eluvixos"
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-[#28e5ff] transition-colors"
                >
                  Eluvixos/eluvixos
                </a>
                <a href="https://router.eluvix.com" className="hover:text-[#e2b857] transition-colors">
                  router.eluvix.com
                </a>
                <a href="https://eluvix.com" className="hover:text-[#e2b857] transition-colors">
                  eluvix.com
                </a>
              </div>
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}
