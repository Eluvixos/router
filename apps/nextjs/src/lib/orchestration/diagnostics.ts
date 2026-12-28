import { Node, Edge } from '@xyflow/react';
import { estimateAudioNodeVramGb } from '@eluvixos/router-core/audio';
import {
  estimateVllmOffloadVramAdjustment,
  isVllmOffloadActive,
  type VllmOffloadConfig,
} from '@eluvixos/router-core/vllm-offload';

export type DiagnosticFixKind =
  | 'reassign-port'
  | 'set-comfy-lowvram'
  | 'connect-to-switchyard'
  | 'enable-quantization'
  | 'enable-vllm-offload'
  | 'align-vllm-offload-connector'
  | 'fix-vllm-offload-prefetch'
  | 'fix-vllm-offload-block-size'
  | 'fix-secretary-times'
  | 'disable-insecure-caldav-write'
  | 'reset-secretary-default-scope';

export interface DiagnosticFixAction {
  kind: DiagnosticFixKind;
  label: string;
  description: string;
}

export interface GraphDiagnostic {
  id: string;
  severity: 'warning' | 'error';
  code:
    | 'PORT_COLLISION'
    | 'VRAM_OVERCOMMIT'
    | 'UNCONNECTED_ENGINE'
    | 'AIRGAP_VIOLATION'
    | 'RECIPE_HARDWARE_ADJUSTED'
    | 'VLLM_OFFLOAD_CONFLICT'
    | 'LLAMACPP_CONTEXT_SQUEEZE'
    | 'ELUVIX_PEER_SELF_LOOP'
    | 'ZTAGENT_INVALID_URL'
    | 'ZTAGENT_WEAK_ENFORCEMENT'
    | 'SECRETARY_INVALID_TIME'
    | 'SECRETARY_WEBHOOK_MISSING_URL'
    | 'SECRETARY_INSECURE_CALDAV_WRITE'
    | 'SECRETARY_PRIVATE_DEFAULT_SCOPE_CLOUD'
    | 'ANTIGRAVITY_SDK_MISCONFIGURED'
    | 'HARNESS2_UNRESTRICTED_EXECUTOR'
    | 'CAI_MISSING_REPO'
    | 'CAI_SHELL_ALLOWED';
  message: string;
  nodeIds: string[];
  details?: Record<string, any>;
  fixAction?: DiagnosticFixAction;
}

export interface GraphDiagnosticsReport {
  diagnostics: GraphDiagnostic[];
  estimatedTotalVramGb: number;
  perNodeVramGb: Record<string, number>;
  portMap: Record<string, string[]>;
}

const LOCAL_ENGINE_NODE_TYPES = new Set([
  'lemonadeNode',
  'litertNode',
  'ollamaNode',
  'llamacppNode',
  'ramalamaNode',
  'comfyuiNode',
  'audioVoiceNode',
  'vllmNode',
  'sglangNode',
]);

function defaultEndpointForNodeType(nodeType?: string): string {
  switch (nodeType) {
    case 'lemonadeNode':
      return 'http://localhost:13305';
    case 'litertNode':
      return 'http://127.0.0.1:9379';
    case 'vllmNode':
      return 'http://localhost:8000';
    case 'sglangNode':
      return 'http://localhost:30000';
    case 'ramalamaNode':
      return 'http://localhost:8080';
    case 'llamacppNode':
      return 'http://localhost:8081';
    case 'comfyuiNode':
      return 'http://localhost:8188';
    case 'audioVoiceNode':
      return 'http://localhost:8005';
    case 'ollamaNode':
    default:
      return 'http://localhost:11434';
  }
}

function normalizeHostPort(endpointRaw: string): string | null {
  try {
    const trimmed = endpointRaw.trim();
    if (!trimmed || trimmed.startsWith('cli://') || trimmed.startsWith('acp://')) {
      return null;
    }
    const url = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    const host =
      url.hostname === '127.0.0.1' || url.hostname === '0.0.0.0' || url.hostname === '[::1]'
        ? 'localhost'
        : url.hostname.toLowerCase();
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${host}:${port}`;
  } catch {
    return null;
  }
}

/**
 * Estimates GPU VRAM usage (weights + KV cache overhead) in GB for a local engine node.
 */
export function estimateNodeVramGb(node: Node): number {
  const data = (node.data || {}) as Record<string, any>;
  if (
    node.type === 'vllmNode' &&
    typeof data.vllmRecipe?.vramMinimumGb === 'number' &&
    Number.isFinite(data.vllmRecipe.vramMinimumGb) &&
    data.vllmRecipe.vramMinimumGb > 0
  ) {
    const vramMin = data.vllmRecipe.vramMinimumGb;
    if (isVllmOffloadActive(data.vllmOffload)) {
      return estimateVllmOffloadVramAdjustment(
        vramMin * 0.8,
        vramMin * 0.2,
        data.vllmOffload as VllmOffloadConfig
      ).totalGb;
    }
    return Number(vramMin.toFixed(2));
  }
  if (node.type === 'audioVoiceNode') {
    return estimateAudioNodeVramGb(data.audio || {});
  }
  if (node.type === 'comfyuiNode') {
    const cCfg = (data.comfyui || {}) as Record<string, any>;
    const vramMode = String(cCfg.vramMode || data.vramMode || 'normalvram');
    if (vramMode === 'cpu') return 0;
    const preset = String(cCfg.workflowPreset || data.workflowPreset || 'flux-txt2img');
    const ckpt = String(cCfg.checkpoint || data.selectedModel || '').toLowerCase();
    let baseGb = 12.0;
    if (preset === 'sdxl-txt2img' || ckpt.includes('sdxl') || ckpt.includes('sd_xl')) {
      baseGb = 6.5;
    } else if (preset === 'wan21-txt2vid' || ckpt.includes('wan')) {
      baseGb = 14.0;
    } else if (preset === 'hunyuan3d-mesh' || ckpt.includes('hunyuan')) {
      baseGb = 10.0;
    }
    if (vramMode === 'lowvram' || vramMode === 'novram') {
      baseGb *= 0.6;
    }
    return Number(baseGb.toFixed(2));
  }

  const modelStr = String(
    data.selectedModel ||
      (Array.isArray(data.models) && data.models[0]) ||
      '7b'
  ).toLowerCase();

  // Extract parameter count in billions (e.g. "70b", "14b", "8b", "3.2b", "1.5b", "0.5b")
  let paramsB = 7;
  const paramMatch = modelStr.match(/(?:^|[^0-9])(\d+(?:\.\d+)?)\s*b(?:[^a-z]|$)/i);
  if (paramMatch) {
    const parsed = parseFloat(paramMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1000) {
      paramsB = parsed;
    }
  } else if (modelStr.includes('mini') || modelStr.includes('tiny') || modelStr.includes('small')) {
    paramsB = 3.8;
  } else if (modelStr.includes('large')) {
    paramsB = 32;
  }

  // Determine bytes per parameter from quantization / engine format
  const quantFmt = String(data.quantization?.format || '').toLowerCase();
  let bytesPerParam = 0.65; // Default ~4.5-bit GGUF/AWQ
  if (quantFmt === 'nvfp4' || quantFmt === 'mxfp4' || modelStr.includes('q4') || modelStr.includes('fp4')) {
    bytesPerParam = 0.55;
  } else if (quantFmt === 'fp8' || modelStr.includes('fp8') || modelStr.includes('q8')) {
    bytesPerParam = 1.05;
  } else if (
    quantFmt === 'bf16' ||
    quantFmt === 'fp16' ||
    ((node.type === 'vllmNode' || node.type === 'sglangNode') && !quantFmt && !modelStr.includes('gguf') && !modelStr.includes('awq') && !modelStr.includes('gptq'))
  ) {
    bytesPerParam = 2.0;
  }

  const weightsGb = paramsB * bytesPerParam;
  const ctxTokens = Number(data.maxContextTokens || data.ramalama?.ctxSize || 8192);
  const kvCacheGb = Math.max(0.5, (ctxTokens / 8192) * (paramsB / 7) * 0.8);

  if (node.type === 'vllmNode' && isVllmOffloadActive(data.vllmOffload)) {
    return estimateVllmOffloadVramAdjustment(
      weightsGb,
      kvCacheGb,
      data.vllmOffload as VllmOffloadConfig
    ).totalGb;
  }

  return Number((weightsGb + kvCacheGb).toFixed(2));
}

export function analyzeGraphDiagnostics(
  nodes: Node[],
  edges: Edge[],
  vramBudgetGb = 24
): GraphDiagnosticsReport {
  const diagnostics: GraphDiagnostic[] = [];
  const perNodeVramGb: Record<string, number> = {};
  const portMap: Record<string, string[]> = {};
  const portEnginesMap: Record<string, Map<string, string[]>> = {};

  const localNodes = nodes.filter((n) => n.type && LOCAL_ENGINE_NODE_TYPES.has(n.type));
  const countedModelKeys = new Set<string>();
  let totalVram = 0;

  for (const node of localNodes) {
    const vram = estimateNodeVramGb(node);
    perNodeVramGb[node.id] = vram;

    const data = (node.data || {}) as Record<string, any>;
    const endpoint = String(data.endpoint || defaultEndpointForNodeType(node.type));
    const hostPort = normalizeHostPort(endpoint);
    const modelKey = `${node.type}:${hostPort || endpoint}:${String(data.selectedModel || '*')}`;
    if (!countedModelKeys.has(modelKey)) {
      countedModelKeys.add(modelKey);
      totalVram += vram;
    }

    if (hostPort) {
      if (!portMap[hostPort]) portMap[hostPort] = [];
      portMap[hostPort].push(node.id);

      if (!portEnginesMap[hostPort]) portEnginesMap[hostPort] = new Map();
      const byType = portEnginesMap[hostPort];
      const engineType = String(node.type);
      byType.set(engineType, [...(byType.get(engineType) || []), node.id]);
    }
  }

  // Check port collisions across different local engine types on the same host:port
  for (const [hostPort, byType] of Object.entries(portEnginesMap)) {
    if (byType.size > 1) {
      const affectedNodeIds: string[] = [];
      const engineTypes: string[] = [];
      for (const [engineType, ids] of Array.from(byType.entries())) {
        engineTypes.push(engineType.replace(/Node$/, ''));
        affectedNodeIds.push(...ids);
      }
      diagnostics.push({
        id: `port-collision-${hostPort}`,
        severity: 'error',
        code: 'PORT_COLLISION',
        message: `Port collision on ${hostPort}: distinct local engines (${engineTypes.join(' vs ')}) are configured to bind the same endpoint.`,
        nodeIds: affectedNodeIds,
        details: { hostPort, engineTypes },
        fixAction: {
          kind: 'reassign-port',
          label: 'Reassign Conflicting Port',
          description: 'Moves conflicting engine(s) to the next free localhost port.',
        },
      });
    }
  }

  // Check VRAM budget overcommit
  const roundedTotalVram = Number(totalVram.toFixed(2));
  if (roundedTotalVram > vramBudgetGb && localNodes.length > 0) {
    diagnostics.push({
      id: 'vram-overcommit',
      severity: 'warning',
      code: 'VRAM_OVERCOMMIT',
      message: `Estimated aggregate local VRAM (${roundedTotalVram} GB) exceeds target GPU budget (${vramBudgetGb} GB).`,
      nodeIds: localNodes.map((n) => n.id),
      details: { estimatedTotalVramGb: roundedTotalVram, vramBudgetGb },
      fixAction: {
        kind: 'enable-quantization',
        label: 'Apply 4-Bit Quantization & Trim Context',
        description: 'Enables 4-bit quantization (nvfp4) on LLM engines, switches ComfyUI to --lowvram, and caps context to 8192 tokens.',
      },
    });
  }

  // Pillar 4: Warn when ComfyUI uses --highvram or --gpu-only alongside a local LLM
  const comfyNodes = localNodes.filter((n) => n.type === 'comfyuiNode');
  const otherLocalLlms = localNodes.filter(
    (n) => n.type !== 'comfyuiNode' && n.type !== 'audioVoiceNode'
  );
  if (comfyNodes.length > 0 && otherLocalLlms.length > 0) {
    for (const cNode of comfyNodes) {
      const cData = (cNode.data || {}) as Record<string, any>;
      const vramMode = String(cData.comfyui?.vramMode || cData.vramMode || 'normalvram');
      if (vramMode === 'highvram' || vramMode === 'gpu-only') {
        diagnostics.push({
          id: `comfyui-vram-pin-${cNode.id}`,
          severity: 'warning',
          code: 'VRAM_OVERCOMMIT',
          message: `ComfyUI node "${cNode.id}" is set to --${vramMode} while co-hosted with local LLM engine(s); switch to --normalvram or --lowvram with --reserve-vram to prevent CUDA/ROCm OOM.`,
          nodeIds: [cNode.id, ...otherLocalLlms.map((n) => n.id)],
          details: { vramMode, targetComfyNodeId: cNode.id },
          fixAction: {
            kind: 'set-comfy-lowvram',
            label: 'Set ComfyUI --lowvram + 6GB Reserve',
            description: 'Updates ComfyUI VRAM policy to --lowvram with --reserve-vram 6 for safe LLM co-hosting.',
          },
        });
      }
    }
  }

  // Check unconnected local engines and remote Eluvix peers when edges exist on the canvas
  const engineAndPeerNodes = [
    ...localNodes,
    ...nodes.filter((n) => n.type === 'eluvixPeerNode'),
  ];
  if (edges.length > 0 && nodes.length > 1) {
    for (const node of engineAndPeerNodes) {
      const hasIncoming = edges.some((e) => e.target === node.id);
      if (!hasIncoming) {
        diagnostics.push({
          id: `unconnected-${node.id}`,
          severity: 'warning',
          code: 'UNCONNECTED_ENGINE',
          message: `Local engine "${String((node.data as any)?.label || node.id)}" has no incoming routing edge.`,
          nodeIds: [node.id],
          fixAction: {
            kind: 'connect-to-switchyard',
            label: 'Wire to Switchyard / Input',
            description: 'Connects the orphaned local engine to Switchyard Balancer (or Client Input).',
          },
        });
      }
    }
  }

  for (const node of localNodes) {
    const data = (node.data || {}) as Record<string, any>;
    if (
      node.type === 'vllmNode' &&
      Array.isArray(data.vllmRecipe?.adjusted) &&
      data.vllmRecipe.adjusted.length > 0
    ) {
      const summary = data.vllmRecipe.adjusted
        .map((a: any) => `${a.param}: requested ${a.requested} -> ${a.used} (${a.reason})`)
        .join('; ');
      diagnostics.push({
        id: `vllm-recipe-adjusted-${node.id}`,
        severity: 'warning',
        code: 'RECIPE_HARDWARE_ADJUSTED',
        message: `vLLM recipe for "${String(data.vllmRecipe.hfId || data.label || node.id)}" adjusted parameters for hardware compatibility: ${summary}`,
        nodeIds: [node.id],
        details: { hfId: data.vllmRecipe.hfId, adjusted: data.vllmRecipe.adjusted },
      });
    }

    if (node.type === 'vllmNode') {
      if (isVllmOffloadActive(data.vllmOffload)) {
        const offloadCfg = data.vllmOffload as VllmOffloadConfig;
        const kvConn = offloadCfg.kvOffload?.connector;
        if (
          data.disaggregation?.role &&
          data.disaggregation.role !== 'colocated' &&
          data.disaggregation.kvConnector === 'NixlConnector' &&
          offloadCfg.kvOffload?.enabled === true &&
          (kvConn === 'OffloadingConnector' || kvConn === 'LMCacheConnectorV1')
        ) {
          diagnostics.push({
            id: `vllm-offload-connector-conflict-${node.id}`,
            severity: 'warning',
            code: 'VLLM_OFFLOAD_CONFLICT',
            message: `vLLM node "${String(data.label || node.id)}" configures Disaggregation kvConnector="NixlConnector" while HBM+NVRAM Offloading selects "${kvConn}". Align connectors so --kv-transfer-config does not collide.`,
            nodeIds: [node.id],
            details: { disaggConnector: data.disaggregation.kvConnector, offloadConnector: kvConn },
            fixAction: {
              kind: 'align-vllm-offload-connector',
              label: `Use ${kvConn}`,
              description: `Aligns disaggregation.kvConnector with vllmOffload.kvOffload.connector (${kvConn}).`,
            },
          });
        }

        if (
          offloadCfg.weightOffload?.mode === 'prefetch' &&
          Number(offloadCfg.weightOffload.numInGroup) >
            Number(offloadCfg.weightOffload.groupSize || 4)
        ) {
          const groupSize = Math.max(1, Number(offloadCfg.weightOffload.groupSize || 4));
          diagnostics.push({
            id: `vllm-offload-prefetch-bounds-${node.id}`,
            severity: 'error',
            code: 'VLLM_OFFLOAD_CONFLICT',
            message: `vLLM node "${String(data.label || node.id)}" async prefetch offload num_in_group (${offloadCfg.weightOffload.numInGroup}) exceeds offload_group_size (${groupSize}).`,
            nodeIds: [node.id],
            details: { numInGroup: offloadCfg.weightOffload.numInGroup, groupSize },
            fixAction: {
              kind: 'fix-vllm-offload-prefetch',
              label: 'Clamp Prefetch Group Count',
              description: 'Sets offload_num_in_group within offload_group_size bounds.',
            },
          });
        }

        if (
          offloadCfg.kvOffload?.enabled === true &&
          offloadCfg.kvOffload.specName === 'CPUOffloadingSpec' &&
          data.disaggregation?.kvCacheDtype === 'nvfp4' &&
          (offloadCfg.kvOffload.blockSize ?? 16) < 64
        ) {
          diagnostics.push({
            id: `vllm-offload-64k-padding-${node.id}`,
            severity: 'warning',
            code: 'VLLM_OFFLOAD_CONFLICT',
            message: `vLLM node "${String(data.label || node.id)}" uses CPUOffloadingSpec with NVFP4 KV cache and blockSize=${offloadCfg.kvOffload.blockSize ?? 16}; on 64 KiB ARM64 kernels this wastes up to 25% of /dev/shm padding.`,
            nodeIds: [node.id],
            details: { blockSize: offloadCfg.kvOffload.blockSize ?? 16, recommendedBlockSize: 64 },
            fixAction: {
              kind: 'fix-vllm-offload-block-size',
              label: 'Set block_size: 64',
              description: 'Sets vllmOffload.kvOffload.blockSize to 64 for zero 64 KiB page padding waste.',
            },
          });
        }
      } else {
        const qFmt = String(data.quantization?.format || '').toLowerCase();
        if ((qFmt === 'nvfp4' || qFmt === 'mxfp4') && perNodeVramGb[node.id] > vramBudgetGb) {
          const overcommitGb = Number((perNodeVramGb[node.id] - vramBudgetGb).toFixed(2));
          diagnostics.push({
            id: `vllm-offload-recommended-${node.id}`,
            severity: 'warning',
            code: 'VRAM_OVERCOMMIT',
            message: `4-bit quantized vLLM node "${String(data.label || node.id)}" still requires ~${perNodeVramGb[node.id]} GB VRAM (> ${vramBudgetGb} GB budget). Enable HBM + NVRAM Offloading to spill excess weights and KV blocks.`,
            nodeIds: [node.id],
            details: { nodeVramGb: perNodeVramGb[node.id], vramBudgetGb, overcommitGb },
            fixAction: {
              kind: 'enable-vllm-offload',
              label: 'Enable HBM + NVRAM Offloading',
              description:
                'Enables --gpu-memory-utilization 0.90, TieringOffloadingSpec KV spill to STORAGE/NVRAM, and zero-copy UVA --cpu-offload-gb.',
            },
          });
        }
      }
    }
  }

  for (const node of nodes.filter((n) => n.type === 'llamacppNode')) {
    const d = (node.data || {}) as Record<string, any>;
    const lc = (d.llamacpp || {}) as Record<string, any>;
    const parallelSlots = Number(lc.parallelSlots ?? 4);
    const ctxSize = Number(lc.ctxSize ?? 8192);
    if (parallelSlots > 4 && ctxSize < parallelSlots * 2048) {
      diagnostics.push({
        id: `llamacpp-ctx-squeeze-${node.id}`,
        severity: 'warning',
        code: 'LLAMACPP_CONTEXT_SQUEEZE',
        message: `llama.cpp node "${String(d.label || node.id)}" has parallelSlots=${parallelSlots} with ctxSize=${ctxSize} (< ${parallelSlots * 2048}); per-slot KV context window may truncate long prompts.`,
        nodeIds: [node.id],
        details: { parallelSlots, ctxSize, recommendedCtxSize: parallelSlots * 2048 },
      });
    }
  }

  for (const ztNode of nodes.filter((n) => n.type === 'ztAgentNode')) {
    const d = (ztNode.data || {}) as Record<string, any>;
    if (d.opa?.enabled) {
      const opaUrl = String(d.opa.url || '').trim();
      if (!opaUrl || !/^https?:\/\//i.test(opaUrl)) {
        diagnostics.push({
          id: `ztagent-invalid-opa-${ztNode.id}`,
          severity: 'error',
          code: 'ZTAGENT_INVALID_URL',
          message: `ZTAgent node "${ztNode.id}" enables OPA Rego policy evaluation without a valid http(s):// URL.`,
          nodeIds: [ztNode.id],
        });
      }
    }
    if (d.sidecar?.enabled) {
      const sidecarEp = String(d.sidecar.endpoint || '').trim();
      if (!sidecarEp || !/^https?:\/\//i.test(sidecarEp)) {
        diagnostics.push({
          id: `ztagent-invalid-sidecar-${ztNode.id}`,
          severity: 'error',
          code: 'ZTAGENT_INVALID_URL',
          message: `ZTAgent node "${ztNode.id}" enables a ZTAgent Core sidecar without a valid http(s):// endpoint.`,
          nodeIds: [ztNode.id],
        });
      }
    }
    if ((d.mode || 'enforced') === 'enforced' && d.containment?.enabled === false && !d.opa?.enabled) {
      diagnostics.push({
        id: `ztagent-enforced-unconfigured-${ztNode.id}`,
        severity: 'warning',
        code: 'ZTAGENT_WEAK_ENFORCEMENT',
        message: `ZTAgent node "${ztNode.id}" is in enforced mode with both containment blocklist and OPA disabled.`,
        nodeIds: [ztNode.id],
      });
    }
  }

  for (const secNode of nodes.filter((n) => n.type === 'secretaryPersonaNode')) {
    const d = (secNode.data || {}) as Record<string, any>;
    const rawTimes: string[] = Array.isArray(d.times)
      ? d.times.map((t: unknown) => String(t).trim()).filter(Boolean)
      : typeof d.times === 'string'
        ? d.times.split(',').map((t: string) => t.trim()).filter(Boolean)
        : [];
    const invalidTimes = rawTimes.filter((t) => !/^([01]?\d|2[0-3]):([0-5]\d)$/.test(t));
    if (invalidTimes.length > 0) {
      diagnostics.push({
        id: `secretary-invalid-time-${secNode.id}`,
        severity: 'error',
        code: 'SECRETARY_INVALID_TIME',
        message: `Secretary node "${secNode.id}" has invalid briefing time(s): ${invalidTimes.join(', ')}. Use 24h HH:MM format.`,
        nodeIds: [secNode.id],
        fixAction: {
          kind: 'fix-secretary-times',
          label: 'Reset to 08:00, 17:30',
          description: 'Remove malformed entries and fall back to valid HH:MM briefing times.',
        },
      });
    }
    if (d.schedulerEnabled && !String(d.webhookUrl || '').trim()) {
      diagnostics.push({
        id: `secretary-missing-webhook-${secNode.id}`,
        severity: 'warning',
        code: 'SECRETARY_WEBHOOK_MISSING_URL',
        message: `Secretary node "${secNode.id}" enables the scheduler without a webhookUrl.`,
        nodeIds: [secNode.id],
      });
    }
    if (d.caldav?.enabled && d.caldav?.writeEnabled) {
      const colUrl = String(d.caldav.collectionUrl || '').trim();
      try {
        const u = new URL(colUrl);
        const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        const isLoop = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
        if (u.protocol === 'http:' && !isLoop) {
          diagnostics.push({
            id: `secretary-insecure-caldav-${secNode.id}`,
            severity: 'error',
            code: 'SECRETARY_INSECURE_CALDAV_WRITE',
            message: `Secretary node "${secNode.id}" enables bidirectional CalDAV writes over plain http:// on non-loopback host "${host}".`,
            nodeIds: [secNode.id],
            fixAction: {
              kind: 'disable-insecure-caldav-write',
              label: 'Disable CalDAV Writes',
              description: 'Turn off writeEnabled until collectionUrl uses HTTPS.',
            },
          });
        }
      } catch {
        // Ignore unparseable URL when still typing
      }
    }
    const defaultScope = String(d.defaultScope || 'personal').trim().toLowerCase();
    if (defaultScope === 'health' || defaultScope === 'family') {
      const hasLocalInference = nodes.some((n) => {
        if (!n.type) return false;
        if (n.type === 'comfyuiNode' || n.type === 'audioVoiceNode') return false;
        if (LOCAL_ENGINE_NODE_TYPES.has(n.type)) return true;
        if (n.type === 'eluvixPeerNode' && (n.data as any)?.trustAsLocalSovereign !== false) return true;
        return false;
      });
      if (!hasLocalInference) {
        diagnostics.push({
          id: `secretary-private-scope-cloud-${secNode.id}`,
          severity: 'warning',
          code: 'SECRETARY_PRIVATE_DEFAULT_SCOPE_CLOUD',
          message: `Secretary node "${secNode.id}" defaults to private scope "${defaultScope}" (modelCeiling=local-only), but no local inference engine is on the canvas. Requests will return local_model_required.`,
          nodeIds: [secNode.id],
          fixAction: {
            kind: 'reset-secretary-default-scope',
            label: 'Reset to personal',
            description: 'Reset defaultScope to "personal" or add a local sovereign engine node.',
          },
        });
      }
    }
  }

  for (const harnessNode of nodes.filter((n) => n.type === 'harnessNode')) {
    const d = (harnessNode.data || {}) as Record<string, any>;
    if (d.kind === 'harness2') {
      const executor = String(d.harness2?.executor || 'opencode');
      diagnostics.push({
        id: `harness2-unrestricted-executor-${harnessNode.id}`,
        severity: 'warning',
        code: 'HARNESS2_UNRESTRICTED_EXECUTOR',
        message:
          `Harness² node "${String(d.label || harnessNode.id)}" runs an autonomous ` +
          `executor (${executor}) with unrestricted network access` +
          (executor === 'codex'
            ? ' and Codex approvals/sandbox disabled upstream'
            : '') +
          `. It is cloud-classified for egress unless you assert locality, ` +
          `and the gateway key it holds reaches the agent shell — use a ` +
          `chat-scoped, spend-capped elx_ key and an isolated workspace.`,
        nodeIds: [harnessNode.id],
        details: { executor },
      });
    }
    if (d.kind === 'cai') {
      const repoPath = String(d.cai?.repoPath || d.cwd || '').trim();
      if (!repoPath) {
        diagnostics.push({
          id: `cai-missing-repo-${harnessNode.id}`,
          severity: 'error',
          code: 'CAI_MISSING_REPO',
          message:
            `CrewsAIdarr (cai) node "${String(d.label || harnessNode.id)}" has no target ` +
            `repo configured (harness.cai.repoPath or cwd) — dispatch will refuse. ` +
            `Set the git repo the driven run should edit.`,
          nodeIds: [harnessNode.id],
        });
      }
      if (d.cai?.allowShell === true) {
        diagnostics.push({
          id: `cai-shell-allowed-${harnessNode.id}`,
          severity: 'warning',
          code: 'CAI_SHELL_ALLOWED',
          message:
            `CrewsAIdarr (cai) node "${String(d.label || harnessNode.id)}" allows shell ` +
            `commands in driven runs (--yes-always-commands). The agent is steered by ` +
            `prompt text and holds a scoped gateway key — keep the key chat-scoped and ` +
            `spend-capped, and review the working-tree diff before committing.`,
          nodeIds: [harnessNode.id],
        });
      }
    }
  }

  for (const peerNode of nodes.filter((n) => n.type === 'eluvixPeerNode')) {
    const d = (peerNode.data || {}) as Record<string, any>;
    const rawEp = String(d.endpoint || 'https://10.0.0.50:3588').trim();
    const hp = normalizeHostPort(rawEp);
    if (hp === 'localhost:3588') {
      diagnostics.push({
        id: `eluvix-peer-self-loop-${peerNode.id}`,
        severity: 'error',
        code: 'ELUVIX_PEER_SELF_LOOP',
        message: `Remote Eluvix peer "${String(d.label || peerNode.id)}" points to ${rawEp} (this host's default :3588 port), which will trigger x-eluvix-peer-chain cycle rejection.`,
        nodeIds: [peerNode.id],
        details: { endpoint: rawEp },
      });
    }
  }

  for (const pc of nodes.filter((n) => n.type === 'paperclipBridgeNode')) {
    const d = (pc.data || {}) as Record<string, any>;
    const crit = d.priorityPolicy?.critical;
    if (crit && crit.allowCloud === false) {
      const hasLocalFrontier = nodes.some(
        (n) =>
          (LOCAL_ENGINE_NODE_TYPES.has(n.type || '') ||
            (n.type === 'eluvixPeerNode' && (n.data as any)?.eluvixPeer?.sovereignLocal !== false)) &&
          Number((n.data as any)?.maxComplexityScore || 2) >= 4
      );
      if (!hasLocalFrontier) {
        diagnostics.push({
          id: `paperclip-critical-no-local-frontier-${pc.id}`,
          severity: 'warning',
          code: 'AIRGAP_VIOLATION',
          message:
            'Paperclip critical priority policy sets allowCloud=false, but no local engine node has maxComplexityScore >= 4.',
          nodeIds: [pc.id],
        });
      }
    }
    const pct = d.budgetPressure?.thresholdPct;
    if (typeof pct === 'number' && (pct < 0 || pct > 100)) {
      diagnostics.push({
        id: `paperclip-budget-pct-${pc.id}`,
        severity: 'error',
        code: 'UNCONNECTED_ENGINE',
        message: `Paperclip budgetPressure.thresholdPct (${pct}) must be between 0 and 100.`,
        nodeIds: [pc.id],
      });
    }
  }

  for (const node of nodes.filter(
    (n) => n.type === 'harnessNode' && (n.data as any)?.kind === 'antigravity-sdk'
  )) {
    const d = (node.data || {}) as Record<string, any>;
    const sdk = (d.antigravitySdk || {}) as Record<string, any>;
    const mode = String(sdk.mode || '');
    const problems: string[] = [];
    if (mode !== 'litert' && mode !== 'openai' && mode !== 'gemini') {
      problems.push('mode must be litert, openai, or gemini');
    } else if (mode === 'litert' && !String(sdk.modelPath || '').trim()) {
      problems.push('litert mode needs a modelPath (.litertlm checkpoint)');
    } else if (mode === 'openai') {
      if (!String(sdk.baseUrl || '').trim()) problems.push('openai mode needs a baseUrl');
      if (!String(sdk.model || '').trim()) problems.push('openai mode needs a model');
      if (/:3588\b|:3001\b/.test(String(sdk.baseUrl || ''))) {
        problems.push(
          'baseUrl points at Eluvix itself (:3588/:3001) — the SDK cannot send auth headers, so nested dispatch is refused'
        );
      }
    } else if (mode === 'gemini' && !String(sdk.model || '').trim()) {
      problems.push('gemini mode needs a model (and an apiKey on the upstream)');
    }
    if (problems.length > 0) {
      diagnostics.push({
        id: `antigravity-sdk-misconfigured-${node.id}`,
        severity: 'error',
        code: 'ANTIGRAVITY_SDK_MISCONFIGURED',
        message: `Antigravity SDK harness "${String(d.label || node.id)}" is misconfigured: ${problems.join('; ')}.`,
        nodeIds: [node.id],
        details: { mode, problems },
      });
    }
  }

  return {
    diagnostics,
    estimatedTotalVramGb: roundedTotalVram,
    perNodeVramGb,
    portMap,
  };
}

function collectUsedPorts(nodes: Node[]): Set<number> {
  const used = new Set<number>([3588, 3000]); // Reserve Eluvix Gateway & Next.js UI ports
  for (const n of nodes) {
    const data = (n.data || {}) as Record<string, any>;
    const raw = String(data.endpoint || defaultEndpointForNodeType(n.type));
    const hp = normalizeHostPort(raw);
    if (hp) {
      const port = parseInt(hp.split(':').pop() || '', 10);
      if (Number.isFinite(port) && port > 0) used.add(port);
    }
  }
  return used;
}

function rewriteEndpointPort(endpointRaw: string, nextPort: number): string {
  try {
    const trimmed = endpointRaw.trim();
    const url = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    url.port = String(nextPort);
    return url.toString().replace(/\/$/, '');
  } catch {
    return `http://localhost:${nextPort}`;
  }
}

/**
 * Pure immutable transformer that resolves a single `GraphDiagnostic` via its `fixAction`.
 */
export function applyDiagnosticFix(
  nodes: Node[],
  edges: Edge[],
  diagnostic: GraphDiagnostic
): { nodes: Node[]; edges: Edge[]; summary: string } {
  const kind = diagnostic.fixAction?.kind;
  if (!kind) {
    return { nodes, edges, summary: 'No automatic fix available for this diagnostic.' };
  }

  if (kind === 'reassign-port') {
    const usedPorts = collectUsedPorts(nodes);
    // Keep the first node on its current port and reassign subsequent colliding engine types
    const affectedSet = new Set(diagnostic.nodeIds);
    let keptFirst = false;
    const reassigned: string[] = [];

    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id)) return n;
      if (!keptFirst) {
        keptFirst = true;
        return n;
      }
      const data = { ...(n.data || {}) } as Record<string, any>;
      const currentEp = String(data.endpoint || defaultEndpointForNodeType(n.type));
      const hp = normalizeHostPort(currentEp);
      const basePort = hp ? parseInt(hp.split(':').pop() || '8080', 10) || 8080 : 8080;
      let candidatePort = basePort + 1;
      while (usedPorts.has(candidatePort) && candidatePort < 65530) {
        candidatePort++;
      }
      usedPorts.add(candidatePort);
      data.endpoint = rewriteEndpointPort(currentEp, candidatePort);
      reassigned.push(`${n.id} → :${candidatePort}`);
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary:
        reassigned.length > 0
          ? `Reassigned conflicting port(s): ${reassigned.join(', ')}`
          : 'No port reassignment required.',
    };
  }

  if (kind === 'set-comfy-lowvram') {
    const targetId = diagnostic.details?.targetComfyNodeId || diagnostic.nodeIds[0];
    const nextNodes = nodes.map((n) => {
      if (n.id !== targetId || n.type !== 'comfyuiNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      const prevComfy = (data.comfyui || {}) as Record<string, any>;
      data.vramMode = 'lowvram';
      data.comfyui = {
        ...prevComfy,
        vramMode: 'lowvram',
        reserveVramGb: Math.max(6, Number(prevComfy.reserveVramGb || 0)),
      };
      return { ...n, data };
    });
    return {
      nodes: nextNodes,
      edges,
      summary: `Switched ComfyUI "${targetId}" to --lowvram with 6 GB VRAM reserve.`,
    };
  }

  if (kind === 'connect-to-switchyard') {
    const orphanId = diagnostic.nodeIds[0];
    const orphanNode = nodes.find((n) => n.id === orphanId);
    if (!orphanNode) {
      return { nodes, edges, summary: 'Orphaned node no longer exists.' };
    }
    const sourceNode =
      nodes.find((n) => n.type === 'switchyardNode') ||
      nodes.find((n) => n.type === 'speculativeCascadeNode') ||
      nodes.find((n) => n.type === 'fallbackChainNode') ||
      nodes.find((n) => n.type === 'consensusNode') ||
      nodes.find((n) => n.type === 'inputNode');

    if (!sourceNode || sourceNode.id === orphanId) {
      return { nodes, edges, summary: 'No upstream Switchyard or Input node found to wire from.' };
    }

    const alreadyWired = edges.some(
      (e) => e.source === sourceNode.id && e.target === orphanId
    );
    if (alreadyWired) {
      return { nodes, edges, summary: `${orphanId} is already connected.` };
    }

    const sourceHandle =
      sourceNode.type === 'switchyardNode'
        ? Array.isArray((sourceNode.data as any)?.routes) &&
          (sourceNode.data as any).routes.length > 0
          ? (sourceNode.data as any).routes[0].id
          : 'tier-1'
        : undefined;

    const newEdge: Edge = {
      id: `e-autofix-${sourceNode.id}-${orphanId}`,
      source: sourceNode.id,
      ...(sourceHandle ? { sourceHandle } : {}),
      target: orphanId,
      animated: true,
      style: { stroke: '#10b981', strokeWidth: 3.5 },
    };

    return {
      nodes,
      edges: [...edges, newEdge],
      summary: `Wired ${sourceNode.id}${sourceHandle ? ` (${sourceHandle})` : ''} → ${orphanId}.`,
    };
  }

  if (kind === 'enable-quantization') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id)) return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      if (n.type === 'audioVoiceNode') {
        return n;
      }
      if (n.type === 'comfyuiNode') {
        const prevComfy = (data.comfyui || {}) as Record<string, any>;
        data.vramMode = 'lowvram';
        data.comfyui = {
          ...prevComfy,
          vramMode: 'lowvram',
          reserveVramGb: Math.max(6, Number(prevComfy.reserveVramGb || 4)),
        };
        return { ...n, data };
      }
      data.quantization = {
        ...(data.quantization || {}),
        format: 'nvfp4',
        outlierMitigation: data.quantization?.outlierMitigation || 'hadamard-quarot',
      };
      if (!data.maxContextTokens || Number(data.maxContextTokens) > 8192) {
        data.maxContextTokens = 8192;
      }
      if (data.ramalama && Number(data.ramalama.ctxSize || 0) > 8192) {
        data.ramalama = { ...data.ramalama, ctxSize: 8192 };
      }
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary: 'Applied 4-bit quantization (nvfp4), --lowvram on ComfyUI, and 8K context cap on local engines.',
    };
  }

  if (kind === 'enable-vllm-offload') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const overcommitGb = Number(diagnostic.details?.overcommitGb || 16);
    const recommendedCpuOffloadGb = Math.max(16, Math.ceil(overcommitGb + 8));
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'vllmNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      data.vllmOffload = {
        enabled: true,
        gpuMemoryUtilization: 0.9,
        kvOffload: {
          enabled: true,
          connector: 'OffloadingConnector',
          kvRole: 'kv_both',
          cpuBytesToUseGb: 32,
          secondaryTiers: ['STORAGE'],
        },
        weightOffload: {
          mode: 'uva',
          cpuOffloadGb: recommendedCpuOffloadGb,
        },
        nvramMountPath: '/mnt/nvme/vllm-kv',
        applyToCompose: true,
      };
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary: `Enabled HBM + NVRAM Offloading (TieringOffloadingSpec + ${recommendedCpuOffloadGb} GB UVA weight spill).`,
    };
  }

  if (kind === 'align-vllm-offload-connector') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'vllmNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      const targetConnector =
        data.vllmOffload?.kvOffload?.connector || 'OffloadingConnector';
      data.disaggregation = {
        ...(data.disaggregation || {}),
        kvConnector: targetConnector,
      };
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary: 'Aligned vLLM disaggregation KV connector with HBM + NVRAM offload connector.',
    };
  }

  if (kind === 'fix-vllm-offload-prefetch') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'vllmNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      const prevOffload = (data.vllmOffload || {}) as VllmOffloadConfig;
      const prevWeight = prevOffload.weightOffload || {};
      const groupSize = Math.max(1, Number(prevWeight.groupSize || 4));
      data.vllmOffload = {
        ...prevOffload,
        weightOffload: {
          ...prevWeight,
          mode: 'prefetch',
          groupSize,
          numInGroup: Math.max(1, Math.floor(groupSize / 2)),
        },
      };
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary: 'Clamped vLLM async prefetch offload num_in_group within group_size bounds.',
    };
  }

  if (kind === 'fix-vllm-offload-block-size') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'vllmNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      const prevOffload = (data.vllmOffload || {}) as VllmOffloadConfig;
      data.vllmOffload = {
        ...prevOffload,
        enabled: true,
        kvOffload: {
          ...(prevOffload.kvOffload || {}),
          blockSize: 64,
        },
      };
      return { ...n, data };
    });

    return {
      nodes: nextNodes,
      edges,
      summary: 'Set vllmOffload.kvOffload.blockSize = 64 for 64 KiB ARM64 page alignment.',
    };
  }

  if (kind === 'fix-secretary-times') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'secretaryPersonaNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      const valid = (Array.isArray(data.times) ? data.times : [])
        .map((t: unknown) => String(t).trim())
        .filter((t: string) => /^([01]?\d|2[0-3]):([0-5]\d)$/.test(t));
      data.times = valid.length > 0 ? valid : ['08:00', '17:30'];
      return { ...n, data };
    });
    return {
      nodes: nextNodes,
      edges,
      summary: 'Sanitized Secretary briefing times to valid 24h HH:MM values.',
    };
  }

  if (kind === 'disable-insecure-caldav-write') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'secretaryPersonaNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      data.caldav = { ...(data.caldav || {}), writeEnabled: false };
      return { ...n, data };
    });
    return {
      nodes: nextNodes,
      edges,
      summary: 'Disabled bidirectional CalDAV writes over insecure non-loopback HTTP.',
    };
  }

  if (kind === 'reset-secretary-default-scope') {
    const affectedSet = new Set(diagnostic.nodeIds);
    const nextNodes = nodes.map((n) => {
      if (!affectedSet.has(n.id) || n.type !== 'secretaryPersonaNode') return n;
      const data = { ...(n.data || {}) } as Record<string, any>;
      data.defaultScope = 'personal';
      return { ...n, data };
    });
    return {
      nodes: nextNodes,
      edges,
      summary: 'Reset Secretary defaultScope to "personal".',
    };
  }

  return { nodes, edges, summary: 'Unsupported diagnostic fix action.' };
}

/**
 * Iteratively applies all available one-click diagnostic fixes until clean or no further fixes apply.
 */
export function applyAllDiagnosticFixes(
  nodes: Node[],
  edges: Edge[],
  vramBudgetGb = 24
): { nodes: Node[]; edges: Edge[]; appliedCount: number; summaries: string[] } {
  let curNodes = nodes;
  let curEdges = edges;
  const summaries: string[] = [];
  const seenIds = new Set<string>();

  for (let pass = 0; pass < 12; pass++) {
    const report = analyzeGraphDiagnostics(curNodes, curEdges, vramBudgetGb);
    const nextFixable = report.diagnostics.find(
      (d) => d.fixAction && !seenIds.has(`${d.id}:${d.fixAction.kind}`)
    );
    if (!nextFixable) break;
    seenIds.add(`${nextFixable.id}:${nextFixable.fixAction!.kind}`);
    const res = applyDiagnosticFix(curNodes, curEdges, nextFixable);
    curNodes = res.nodes;
    curEdges = res.edges;
    summaries.push(res.summary);
  }

  return {
    nodes: curNodes,
    edges: curEdges,
    appliedCount: summaries.length,
    summaries,
  };
}
