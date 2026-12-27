'use client';

import React, { useState } from 'react';

export function DataFlowDiagram() {
  const [activeTab, setActiveTab] = useState<'privacy' | 'routing' | 'savings'>('privacy');

  return (
    <div className="w-full border border-[#e2b857]/30 bg-[#0b0d17]">
      {/* Header with sharp underline/box tabs */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5 border-b border-[#2a2419] px-6 py-6 md:px-8">
        <div>
          <h2 className="font-display font-bold text-2xl md:text-3xl text-[#f2edd9] tracking-tight">
            In-Flight Packet Pipeline
          </h2>
          <p className="text-sm text-[#9e9684] mt-1">
            Inspect how every prompt traverses DLP redaction, tier switching, and hard spend caps.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Pipeline stages"
          className="inline-flex border border-[#2a2419] bg-[#07070d] p-0.5 self-start lg:self-auto"
        >
          {(
            [
              { id: 'privacy', label: 'Privacy Guard' },
              { id: 'routing', label: 'Dynamic Router' },
              { id: 'savings', label: 'Tokenomics Cap' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 text-xs font-mono uppercase tracking-[0.08em] transition-colors cursor-pointer ${
                activeTab === tab.id
                  ? 'bg-[#e2b857] text-[#07070d] font-semibold'
                  : 'text-[#b8b09c] hover:text-[#28e5ff]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Tab Content */}
      <div className="p-6 md:p-8">
        {activeTab === 'privacy' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-0 border border-[#2a2419]">
            <div className="flex flex-col p-6 bg-[#07070d] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#e13b5a] mb-3">
                Raw Client Prompt
              </div>
              <pre className="font-mono text-xs text-[#d8d0bc] bg-[#0d0f1a] border border-[#2a2419] p-3.5 overflow-x-auto leading-relaxed whitespace-pre-wrap">
                {`"Fix auth bug in `}
                <span className="text-[#e13b5a] font-semibold">sk-ant-api03...</span>
                {` for `}
                <span className="text-[#e13b5a] font-semibold">alice@corp.internal</span>
                {` with SSN `}
                <span className="text-[#e13b5a] font-semibold">123-45-6789</span>
                {`."`}
              </pre>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                Contains live API credentials, internal identity strings, and regulated personal identifiers.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#0a0e1b] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#28e5ff] mb-3">
                Eluvix Sovereign Guard
              </div>
              <div className="space-y-2.5 font-mono text-xs tabular-nums">
                <div className="border border-[#163a52] bg-[#070914] px-3 py-2 text-[#d8d0bc] flex items-center justify-between gap-2">
                  <span>API Key</span>
                  <span className="text-[#e13b5a]">[REDACTED_KEY]</span>
                </div>
                <div className="border border-[#163a52] bg-[#070914] px-3 py-2 text-[#d8d0bc] flex items-center justify-between gap-2">
                  <span>Email Hash</span>
                  <span className="text-[#28e5ff]">[SHA256:8f3c]</span>
                </div>
                <div className="border border-[#163a52] bg-[#070914] px-3 py-2 text-[#d8d0bc] flex items-center justify-between gap-2">
                  <span>Threat Scan</span>
                  <span className="text-[#e2b857]">Injection Stripped</span>
                </div>
              </div>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                In-memory redaction runs locally before any outbound request leaves your host or LAN.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#07070d]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#e2b857] mb-3">
                Sanitized Upstream Dispatch
              </div>
              <pre className="font-mono text-xs text-[#d8d0bc] bg-[#0d0f1a] border border-[#2a2419] p-3.5 overflow-x-auto leading-relaxed whitespace-pre-wrap">
                {`"Fix auth bug in [REDACTED_KEY] for [SHA256:8f3c] with [REDACTED_SSN]."`}
              </pre>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                Zero raw secrets cross the WAN boundary. Reversible vault mappings stay encrypted at rest.
              </p>
            </div>
          </div>
        )}

        {activeTab === 'routing' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-0 border border-[#2a2419]">
            <div className="flex flex-col p-6 bg-[#07070d] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#e2b857] mb-3">
                Tier 0 &middot; Modality Classifier
              </div>
              <div className="font-mono text-xs text-[#d8d0bc] space-y-2 tabular-nums">
                <div className="border-b border-[#1d1c19] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Intent</span>
                  <span>Code / Refactor</span>
                </div>
                <div className="border-b border-[#1d1c19] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Context Window</span>
                  <span>14,200 tok</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#9e9684]">Loop Guard Hops</span>
                  <span className="text-[#28e5ff]">x-eluvix-hops: 0</span>
                </div>
              </div>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                Deterministic zero-cost route simulation evaluates token length, modality, and recursion depth.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#0a0e1b] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#28e5ff] mb-3">
                Tier 1 &middot; Local Silicon
              </div>
              <div className="font-mono text-xs text-[#d8d0bc] space-y-2 tabular-nums">
                <div className="border-b border-[#163a52] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Engine</span>
                  <span>vLLM NVFP4 / Ollama</span>
                </div>
                <div className="border-b border-[#163a52] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Fabric</span>
                  <span>Clos / SRv6 uSID</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#9e9684]">Marginal Cost</span>
                  <span className="text-[#28e5ff]">$0.00 / 1k tok</span>
                </div>
              </div>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                Routine synthesis, tool-calling loops, and summarization execute locally inside your enclave.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#07070d]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#e2b857] mb-3">
                Tier 2 &middot; Guarded Escalation
              </div>
              <div className="font-mono text-xs text-[#d8d0bc] space-y-2 tabular-nums">
                <div className="border-b border-[#1d1c19] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Trigger</span>
                  <span>Deep Reasoning / Cap OK</span>
                </div>
                <div className="border-b border-[#1d1c19] pb-2 flex justify-between">
                  <span className="text-[#9e9684]">Privacy Gate</span>
                  <span className="text-[#e13b5a]">DLP Enforced</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#9e9684]">Fallback</span>
                  <span>Hard Daily Quota</span>
                </div>
              </div>
              <p className="text-xs text-[#9e9684] mt-4 leading-relaxed">
                Cloud frontier models remain standby fallbacks gated by strict spend ceilings and sanitization.
              </p>
            </div>
          </div>
        )}

        {activeTab === 'savings' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-0 border border-[#2a2419]">
            <div className="flex flex-col p-6 bg-[#07070d] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684] mb-2">
                Local Offload Ratio
              </div>
              <div className="font-display font-bold text-4xl text-[#28e5ff] tabular-nums">
                85%+
              </div>
              <p className="text-xs text-[#9e9684] mt-3 leading-relaxed">
                Agentic retry loops, drafting, RAG reranking, and context compaction absorbed by owned GPUs.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#0a0e1b] border-b md:border-b-0 md:border-r border-[#2a2419]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684] mb-2">
                Hard Budget Circuit Breaker
              </div>
              <div className="font-display font-bold text-4xl text-[#e2b857] tabular-nums">
                0 Leaks
              </div>
              <p className="text-xs text-[#9e9684] mt-3 leading-relaxed">
                Per-key daily and monthly token caps trip automatically back to local queues before runaway bills hit.
              </p>
            </div>

            <div className="flex flex-col p-6 bg-[#07070d]">
              <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684] mb-2">
                Recursion Firewall
              </div>
              <div className="font-display font-bold text-4xl text-[#e13b5a] tabular-nums">
                x-eluvix-hops
              </div>
              <p className="text-xs text-[#9e9684] mt-3 leading-relaxed">
                Nested sub-agent and reverse-loopback calls increment hop headers to eliminate infinite token spirals.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function CostComparisonWidget() {
  const [monthlyTokensM, setMonthlyTokensM] = useState<number>(120);
  const cloudRatePerM = 3.5; // illustrative baseline blended rate per 1M tokens
  const localShiftRatio = 0.85;

  const cloudOnlyCost = monthlyTokensM * cloudRatePerM;
  const eluvixCost = monthlyTokensM * (1 - localShiftRatio) * cloudRatePerM;
  const savedCost = cloudOnlyCost - eluvixCost;

  return (
    <div className="w-full border border-[#2a2419] bg-[#0b0d17] p-6 md:p-8">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-[#2a2419] pb-6 mb-8">
        <div>
          <h3 className="font-display font-bold text-2xl text-[#f2edd9]">
            Tokenomics Mitigation Estimator
          </h3>
          <p className="text-sm text-[#9e9684] mt-1">
            Synthetic scenario assuming an 85% local GPU shift and $3.50 / 1M blended cloud rate.
          </p>
        </div>
        <div className="w-full md:w-72 space-y-2">
          <div className="flex items-center justify-between text-xs font-mono tabular-nums">
            <label htmlFor="token-volume" className="text-[#b8b09c] uppercase tracking-[0.08em]">
              Monthly Volume
            </label>
            <span className="text-[#28e5ff]">{monthlyTokensM}M tok</span>
          </div>
          <input
            id="token-volume"
            type="range"
            min={20}
            max={500}
            step={10}
            value={monthlyTokensM}
            onChange={(e) => setMonthlyTokensM(Number(e.target.value))}
            className="w-full accent-[#e2b857] cursor-pointer"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-0 border border-[#2a2419]">
        <div className="p-6 border-b md:border-b-0 md:border-r border-[#2a2419]">
          <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684]">
            Cloud-Only Baseline
          </div>
          <div className="font-display font-bold text-3xl text-[#e13b5a] mt-2 tabular-nums">
            ${cloudOnlyCost.toLocaleString('en-US', { maximumFractionDigits: 0 })}
          </div>
          <div className="text-xs font-mono text-[#9e9684] mt-1">per month (illustrative)</div>
        </div>

        <div className="p-6 border-b md:border-b-0 md:border-r border-[#2a2419] bg-[#0a0e1b]">
          <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684]">
            With 85% Local Offload
          </div>
          <div className="font-display font-bold text-3xl text-[#28e5ff] mt-2 tabular-nums">
            ${eluvixCost.toLocaleString('en-US', { maximumFractionDigits: 0 })}
          </div>
          <div className="text-xs font-mono text-[#9e9684] mt-1">remaining escalation tier</div>
        </div>

        <div className="p-6">
          <div className="font-mono text-[11px] uppercase tracking-[0.12em] text-[#9e9684]">
            Estimated Retainment
          </div>
          <div className="font-display font-bold text-3xl text-[#e2b857] mt-2 tabular-nums">
            ${savedCost.toLocaleString('en-US', { maximumFractionDigits: 0 })}
          </div>
          <div className="text-xs font-mono text-[#9e9684] mt-1">shifted to owned silicon</div>
        </div>
      </div>
    </div>
  );
}
