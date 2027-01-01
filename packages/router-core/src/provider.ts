import { execSync } from 'node:child_process';
import os from 'node:os';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import {
  getProviderSettings,
  saveProviderSettings,
  logProviderJob,
  getProviderJobLogs,
  validateProviderServerUrl,
  ProviderDbSettings
} from './db.js';
import { fetchWithPinnedDnsAndRedirects } from './pinned-fetch.js';

// Audit H7/M3/M5: Billama heartbeat responses are remote input. Commands are
// unsigned, so CONFIG_APPLY is operator opt-in (default off), capped and
// directive-allowlisted; tokens/responses are format-checked and capped.
const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;
const MAX_HEARTBEAT_COMMANDS = 8;
const MAX_MODEFILE_BYTES = 32 * 1024;

async function readProviderJsonCapped(res: Response): Promise<any> {
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_PROVIDER_RESPONSE_BYTES) throw new Error('provider response too large');
  if (!res.body) return res.json();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PROVIDER_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('provider response too large');
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function isPlausibleNodeToken(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length >= 16 &&
    raw.length <= 512 &&
    /^[A-Za-z0-9._\-+/=]+$/.test(raw)
  );
}

const ALLOWED_MODEFILE_PARAMS = new Set([
  'temperature', 'top_p', 'top_k', 'repeat_penalty', 'repeat_last_n',
  'num_ctx', 'num_predict', 'seed', 'mirostat', 'mirostat_eta', 'mirostat_tau',
  'tfs_z', 'typical_p', 'presence_penalty', 'frequency_penalty', 'stop',
]);

/** Returns an error string, or null if the Modelfile is allowlist-clean. */
export function modelfileProblem(configPayload: unknown): string | null {
  if (typeof configPayload !== 'string' || !configPayload.trim()) return 'empty Modelfile';
  if (Buffer.byteLength(configPayload, 'utf8') > MAX_MODEFILE_BYTES) return 'Modelfile too large';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(configPayload)) return 'control characters';
  const lines = configPayload.split(/\r?\n/);
  let fromCount = 0;
  let inTriple = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (inTriple) {
      if (line.includes('"""')) inTriple = false;
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z]+)\b\s*(.*)$/);
    if (!m) return 'unparseable Modelfile line';
    const directive = m[1].toUpperCase();
    const value = m[2].trim();
    if (value.includes('"""') && (value.match(/"""/g) || []).length % 2 === 1) inTriple = true;
    switch (directive) {
      case 'FROM': {
        fromCount++;
        const ref = value.replace(/^["']|["']$/g, '');
        // Registry/model reference only: no paths, URLs, hosts or digests.
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?(:[A-Za-z0-9._-]+)?$/.test(ref)) {
          return 'FROM must be a plain model reference';
        }
        if (ref.includes('/') && ref.split('/')[0].includes('.')) return 'FROM registry host not allowed';
        break;
      }
      case 'PARAMETER': {
        const pm = value.match(/^([a-z_]+)\s+(\S.*)$/);
        if (!pm || !ALLOWED_MODEFILE_PARAMS.has(pm[1])) return 'PARAMETER not allowlisted';
        if (pm[1] !== 'stop' && !/^-?\d+(\.\d+)?$/.test(pm[2].trim())) return 'PARAMETER value must be numeric';
        if (pm[2].length > 256) return 'PARAMETER value too long';
        break;
      }
      case 'SYSTEM':
      case 'TEMPLATE':
      case 'MESSAGE':
      case 'LICENSE':
        if (value.length > 16384) return `${directive} too long`;
        break;
      default:
        // ADAPTER (local files) and anything unknown are refused.
        return `directive ${directive} not allowlisted`;
    }
  }
  if (inTriple) return 'unterminated triple-quoted block';
  if (fromCount !== 1) return 'Modelfile must contain exactly one FROM';
  return null;
}
import { validateUpstreamHttpEndpointLexical } from './ssrf-guard.js';

export interface GpuInfo {
  vendor: 'NVIDIA' | 'AMD' | 'APPLE' | 'INTEL' | 'CPU';
  model: string;
  count: number;
  vramTotalGb: number;
  vramFreeGb: number;
  temperatureC?: number;
  utilPercent?: number;
}

export interface LocalEngineModelInfo {
  name: string;
  sizeBytes?: number;
  vramUsageMb?: number;
}

// validateProviderServerUrl lives in db.ts (so saveProviderSettings can
// enforce it without a circular import) and is re-exported for consumers.
export { validateProviderServerUrl } from './db.js';

export interface ProviderAgentConfig {
  serverUrl: string;
  nodeToken?: string;
  nodeName?: string;
  publicIp?: string;
  engineUrl: string;
  engineType: 'ollama' | 'vllm' | 'llamacpp' | 'lemonade' | 'litert' | 'ramalama' | 'comfyui' | 'openai-compatible';
  pricingMode: 'market' | 'floor';
  floorPriceIn?: number;
  floorPriceOut?: number;
  pauseOnUserActive: boolean;
  /** Operator opt-in (default off) for unsigned Billama CONFIG_APPLY commands.
   * Also enabled by ELUVIX_ALLOW_BILLAMA_CONFIG_APPLY=1. Not persisted. */
  allowRemoteConfigApply?: boolean;
  maxGpuTempC: number;
  maxConcurrency: number;
  heartbeatIntervalMs?: number;
}

export interface RdmaDeviceStatus {
  device: string;
  linkLayer: 'InfiniBand' | 'Ethernet' | 'Unknown';
  state: string;
  rate?: string;
}

export interface RdmaFabricStatus {
  supported: boolean;
  available: boolean;
  nvidiaPeermemLoaded: boolean;
  driverLoaded: boolean;
  devices: RdmaDeviceStatus[];
  ibDevices: string[];
  pcieAcsEnabled?: boolean;
  pciP2pSupported: boolean;
  hasLosslessRoce: boolean;
  tuningChecklist: Array<{
    title: string;
    description: string;
    command: string;
    status: 'pass' | 'warn' | 'action_needed';
  }>;
}

export interface ConfidentialComputeStatus {
  supported: boolean;
  cpuTeeType: 'AMD SEV-SNP' | 'Intel TDX' | 'AMD SEV-ES' | 'Host KVM (SEV-SNP Ready)' | 'Standard Host (Unencrypted)';
  sevGuestDevicePresent: boolean;
  tdxGuestDevicePresent: boolean;
  hostSevSnpEnabled: boolean;
  gpuCcMode: 'CC-On' | 'PPCIE' | 'TEE-I/O' | 'Off';
  gpuReadyState: boolean;
  swiotlbBounceActive: boolean;
  attestationChecklist: Array<{
    title: string;
    description: string;
    command: string;
    status: 'pass' | 'warn' | 'action_needed';
  }>;
}

export interface ProviderStatusInfo {
  status: 'OFFLINE' | 'INITIALIZING' | 'ONLINE' | 'SERVING' | 'PAUSED' | 'STANDBY' | 'ERROR';
  nodeId?: string;
  reputationScore: number;
  totalJobsCompleted: number;
  totalTokensServed: number;
  totalEarnedUsd: number;
  gpu: GpuInfo;
  models: string[];
  rdma?: RdmaFabricStatus;
  confidential?: ConfidentialComputeStatus;
  lastHeartbeatAt?: string;
  errorMessage?: string;
}

/**
 * Detects local GPU hardware across NVIDIA, AMD, Apple Silicon, or CPU fallback.
 */
export async function detectGpuHardware(): Promise<GpuInfo> {
  const platform = os.platform();

  // 1. Try NVIDIA via nvidia-smi
  try {
    const stdout = execSync(
      'nvidia-smi --query-gpu=name,memory.total,memory.free,temperature.gpu,utilization.gpu --format=csv,noheader,nounits',
      { encoding: 'utf8', timeout: 3000, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    const lines = stdout.trim().split('\n');
    if (lines.length > 0 && lines[0].trim()) {
      const parts = lines[0].split(',').map((s) => s.trim());
      const model = parts[0] || 'NVIDIA GPU';
      const totalMb = parseFloat(parts[1]) || 8192;
      const freeMb = parseFloat(parts[2]) || 6144;
      // Only report a temperature nvidia-smi actually measured; some GPUs
      // report 'N/A' — never substitute an invented constant.
      const temp = parseInt(parts[3], 10);
      const util = parseInt(parts[4], 10) || 0;

      return {
        vendor: 'NVIDIA',
        model,
        count: lines.length,
        vramTotalGb: Number((totalMb / 1024).toFixed(1)),
        vramFreeGb: Number((freeMb / 1024).toFixed(1)),
        ...(Number.isNaN(temp) ? {} : { temperatureC: temp }),
        utilPercent: util,
      };
    }
  } catch {
    // nvidia-smi not available
  }

  // 2. Try AMD via ROCm (rocminfo, rocm-smi) or Linux DRM sysfs
  if (platform === 'linux') {
    try {
      let model = '';
      const rocminfoCandidates = ['rocminfo', '/opt/rocm/bin/rocminfo'];
      for (const rPath of rocminfoCandidates) {
        try {
          const out = execSync(rPath, { encoding: 'utf8', timeout: 2000, stdio: ['pipe', 'pipe', 'ignore'] });
          const m = out.match(/Marketing Name:\s+([^\n]+)/g);
          if (m && m.length > 0) {
            const graphicsEntry = m.find((s) => /Graphics|Radeon|Instinct/i.test(s));
            const selected = graphicsEntry || m[0];
            model = selected.replace(/Marketing Name:\s*/i, '').trim();
            break;
          }
        } catch {
          // continue
        }
      }

      if (!model) {
        try {
          const lspci = execSync('lspci', { encoding: 'utf8', timeout: 2000, stdio: ['pipe', 'pipe', 'ignore'] });
          const match = lspci.match(/(?:VGA|3D|Display)[^:]*:\s*(?:Advanced Micro Devices, Inc\.\s*)?\[AMD\/ATI\]\s*([^(\n]+)/i);
          if (match) {
            model = 'AMD ' + match[1].trim();
          }
        } catch {
          // ignore
        }
      }

      let totalBytes = 0;
      let usedBytes = 0;
      // Stays undefined unless a hwmon sensor file yields a real reading —
      // an unmeasured temperature must be absent, never an invented constant.
      let tempC: number | undefined = undefined;
      let utilPercent = 0;
      let foundAmdCard = false;

      if (fs.existsSync('/sys/class/drm')) {
        const cards = fs.readdirSync('/sys/class/drm').filter((c) => /^card\d+$/.test(c));
        for (const card of cards) {
          const driverPath = `/sys/class/drm/${card}/device/driver`;
          try {
            if (fs.existsSync(driverPath) && fs.readlinkSync(driverPath).includes('amdgpu')) {
              foundAmdCard = true;
              const devDir = `/sys/class/drm/${card}/device`;

              const vramTot = fs.existsSync(`${devDir}/mem_info_vram_total`)
                ? parseInt(fs.readFileSync(`${devDir}/mem_info_vram_total`, 'utf8').trim(), 10)
                : 0;
              const vramUsed = fs.existsSync(`${devDir}/mem_info_vram_used`)
                ? parseInt(fs.readFileSync(`${devDir}/mem_info_vram_used`, 'utf8').trim(), 10)
                : 0;
              const gttTot = fs.existsSync(`${devDir}/mem_info_gtt_total`)
                ? parseInt(fs.readFileSync(`${devDir}/mem_info_gtt_total`, 'utf8').trim(), 10)
                : 0;
              const gttUsed = fs.existsSync(`${devDir}/mem_info_gtt_used`)
                ? parseInt(fs.readFileSync(`${devDir}/mem_info_gtt_used`, 'utf8').trim(), 10)
                : 0;

              // For APU / iGPU, GTT represents the available shared host memory accessible to ROCm
              const memTotal = Math.max(vramTot, gttTot);
              const memUsed = vramTot > gttTot ? vramUsed : gttUsed;
              if (memTotal > totalBytes) {
                totalBytes = memTotal;
                usedBytes = memUsed;
              }

              if (fs.existsSync(`${devDir}/gpu_busy_percent`)) {
                utilPercent = parseInt(fs.readFileSync(`${devDir}/gpu_busy_percent`, 'utf8').trim(), 10) || 0;
              }

              const hwmonDir = `${devDir}/hwmon`;
              if (fs.existsSync(hwmonDir)) {
                const hwmons = fs.readdirSync(hwmonDir);
                for (const h of hwmons) {
                  const tempFile = `${hwmonDir}/${h}/temp1_input`;
                  if (fs.existsSync(tempFile)) {
                    const milliC = parseInt(fs.readFileSync(tempFile, 'utf8').trim(), 10);
                    if (!Number.isNaN(milliC) && milliC > 0) {
                      tempC = Math.round(milliC / 1000);
                    }
                    break;
                  }
                }
              }
              break;
            }
          } catch {
            // ignore
          }
        }
      }

      if (foundAmdCard || model || fs.existsSync('/sys/module/amdgpu')) {
        // When sysfs exposed no memory counters, fall back to host memory
        // (the shared-memory reality for APUs) instead of inventing VRAM.
        const vramTotalGb = totalBytes > 0 ? Number((totalBytes / (1024 * 1024 * 1024)).toFixed(1)) : Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(1));
        const vramFreeGb = totalBytes > 0 ? Math.max(0, Number(((totalBytes - usedBytes) / (1024 * 1024 * 1024)).toFixed(1))) : Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(1));

        return {
          vendor: 'AMD',
          model: model || 'AMD Radeon / Instinct Accelerator',
          count: 1,
          vramTotalGb,
          vramFreeGb,
          ...(tempC !== undefined ? { temperatureC: tempC } : {}),
          utilPercent,
        };
      }
    } catch {
      // ignore
    }
  }

  // 2b. Fallback rocm-smi
  try {
    const stdout = execSync('rocm-smi --showproductname --showmeminfo vram --csv', {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (stdout.includes('Card') || stdout.includes('GPU')) {
      // rocm-smi answered but yielded no parseable memory/temperature data:
      // derive capacity from host memory and omit temperature entirely
      // rather than inventing VRAM figures or a temperature.
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      return {
        vendor: 'AMD',
        model: 'AMD Radeon / Instinct Accelerator',
        count: 1,
        vramTotalGb: Number((totalMem / (1024 * 1024 * 1024)).toFixed(1)),
        vramFreeGb: Number((freeMem / (1024 * 1024 * 1024)).toFixed(1)),
        utilPercent: 0,
      };
    }
  } catch {
    // rocm-smi not available
  }

  // 3. Try Apple Silicon on macOS
  if (platform === 'darwin') {
    try {
      const brand = execSync('sysctl -n machdep.cpu.brand_string', { encoding: 'utf8' }).trim();
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const totalGb = Number((totalMem / (1024 * 1024 * 1024)).toFixed(1));

      return {
        vendor: 'APPLE',
        model: brand || 'Apple Silicon (Metal Unified Memory)',
        count: 1,
        vramTotalGb: totalGb,
        // Unified memory: free capacity is the host's free memory, not a
        // fixed fraction of the total. No temperature is reported — none is
        // measured here, and an invented constant would defeat the thermal
        // guard that consumes this field.
        vramFreeGb: Number((freeMem / (1024 * 1024 * 1024)).toFixed(1)),
        utilPercent: 0,
      };
    } catch {
      // ignore
    }
  }

  // 4. Default Host Hardware Profile (CPU fallback)
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const cpus = os.cpus();
  const cpuModel = cpus.length > 0 ? cpus[0].model.trim() : 'Host CPU';

  return {
    vendor: 'CPU',
    model: `${cpuModel} (${cpus.length} vCPUs)`,
    count: cpus.length,
    vramTotalGb: Number((totalMem / (1024 * 1024 * 1024)).toFixed(1)),
    vramFreeGb: Number((freeMem / (1024 * 1024 * 1024)).toFixed(1)),
    // No temperature: a CPU-only host has no GPU sensor read here, and a
    // hardcoded value would be presented as measured telemetry (and would
    // silently disable the thermal guard, which keys off this field).
    utilPercent: 0,
  };
}

/**
 * Probes Linux host for RDMA, RoCEv2 (ConnectX), nvidia_peermem, and PCIe ACS status.
 */
export async function detectRdmaFabricStatus(): Promise<RdmaFabricStatus> {
  const isLinux = os.platform() === 'linux';
  if (!isLinux) {
    return {
      supported: false,
      available: false,
      nvidiaPeermemLoaded: false,
      driverLoaded: false,
      devices: [],
      ibDevices: [],
      pciP2pSupported: false,
      hasLosslessRoce: false,
      tuningChecklist: []
    };
  }

  // 1. Check nvidia_peermem
  let nvidiaPeermemLoaded = false;
  try {
    if (fs.existsSync('/proc/modules')) {
      const modules = fs.readFileSync('/proc/modules', 'utf8');
      nvidiaPeermemLoaded = modules.includes('nvidia_peermem');
    }
  } catch {}

  // 2. Scan /sys/class/infiniband for ConnectX devices (mlx5_*)
  const devices: RdmaDeviceStatus[] = [];
  try {
    if (fs.existsSync('/sys/class/infiniband')) {
      const devs = fs.readdirSync('/sys/class/infiniband');
      for (const dev of devs) {
        let linkLayer: 'InfiniBand' | 'Ethernet' | 'Unknown' = 'Unknown';
        let state = 'DOWN';
        let rate: string | undefined = undefined;

        const portDir = `/sys/class/infiniband/${dev}/ports/1`;
        if (fs.existsSync(portDir)) {
          try {
            if (fs.existsSync(`${portDir}/link_layer`)) {
              const layer = fs.readFileSync(`${portDir}/link_layer`, 'utf8').trim();
              if (/infiniband/i.test(layer)) linkLayer = 'InfiniBand';
              else if (/ethernet/i.test(layer)) linkLayer = 'Ethernet';
            }
            if (fs.existsSync(`${portDir}/state`)) {
              state = fs.readFileSync(`${portDir}/state`, 'utf8').trim();
            }
            if (fs.existsSync(`${portDir}/rate`)) {
              rate = fs.readFileSync(`${portDir}/rate`, 'utf8').trim();
            }
          } catch {}
        }

        devices.push({
          device: dev,
          linkLayer,
          state,
          rate
        });
      }
    }
  } catch {}

  // 3. Check PCIe ACS (Access Control Services)
  let pcieAcsEnabled: boolean | undefined = undefined;
  try {
    const lspciOut = execSync('lspci -vvv 2>/dev/null | grep -i "ACSCtl:" || true', {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    if (lspciOut.trim()) {
      pcieAcsEnabled = lspciOut.includes('SrcValid+') || lspciOut.includes('ReqRedir+');
    }
  } catch {}

  const hasLosslessRoce = devices.some(d => d.linkLayer === 'Ethernet' || d.linkLayer === 'InfiniBand');
  const targetDevice = devices[0]?.device || 'mlx5_0';

  const tuningChecklist: RdmaFabricStatus['tuningChecklist'] = [
    {
      title: 'PFC Priority 3 (DSCP 26) Lossless RoCEv2',
      description: 'Maps RoCEv2 UDP port 4791 traffic to Priority 3 with link-level PFC pause frames to prevent Go-Back-N packet drops.',
      command: `mlnx_qos -i enp170s0f0 --trust dscp --pfc 0,0,0,1,0,0,0,0\ncma_roce_tos -d ${targetDevice} -t 106`,
      status: (hasLosslessRoce ? 'pass' : 'warn') as 'pass' | 'warn'
    },
    {
      title: 'DCQCN Hardware Congestion Control',
      description: 'Configures ECN WRED thresholds on leaf switches (Kmin=150KB, Kmax=1500KB) so ConnectX paces injection before buffer exhaustion.',
      command: 'ethtool -k <nic> | grep -E "tcp-segmentation-offload|generic-segmentation-offload"',
      status: 'pass'
    },
    {
      title: 'nvidia_peermem Kernel Module',
      description: 'Enables GPUDirect RDMA zero-copy transfers directly between GPU HBM and ConnectX NICs, bypassing host DDR5 RAM.',
      command: 'modprobe nvidia_peermem && lsmod | grep nvidia_peermem',
      status: (nvidiaPeermemLoaded ? 'pass' : 'action_needed') as 'pass' | 'action_needed'
    },
    {
      title: 'GPUDirect RDMA Bandwidth Verification (ib_write_bw)',
      description: 'Validates 400GbE / NDR sustained GPU-to-GPU throughput (~47 GB/s payload) with sub-3μs latency.',
      command: `# Server (Node B):\nib_write_bw -d ${targetDevice} --use_cuda=0 -F --report_gbits -q 4\n# Client (Node A):\nib_write_bw -d ${targetDevice} --use_cuda=0 -F --report_gbits -q 4 -s 65536 <node-b-ip>`,
      status: (devices.length > 0 ? 'pass' : 'warn') as 'pass' | 'warn'
    }
  ];

  const supported = devices.length > 0 || nvidiaPeermemLoaded;
  return {
    supported,
    available: supported,
    nvidiaPeermemLoaded,
    driverLoaded: nvidiaPeermemLoaded,
    devices,
    ibDevices: devices.map(d => d.device),
    pcieAcsEnabled,
    pciP2pSupported: pcieAcsEnabled === false,
    hasLosslessRoce,
    tuningChecklist
  };
}

/**
 * Probes Linux host / Confidential VM for AMD SEV-SNP (/dev/sev-guest), Intel TDX (/dev/tdx_guest),
 * KVM host SEV-SNP parameters, and NVIDIA H100 / Blackwell Confidential Computing (nvidia-smi conf-compute).
 */
export async function detectConfidentialComputeStatus(): Promise<ConfidentialComputeStatus> {
  const isLinux = os.platform() === 'linux';
  const sevGuestDevicePresent = isLinux && fs.existsSync('/dev/sev-guest');
  const tdxGuestDevicePresent =
    isLinux && (fs.existsSync('/dev/tdx_guest') || fs.existsSync('/dev/tdx-guest'));

  let hostSevSnpEnabled = false;
  try {
    if (isLinux && fs.existsSync('/sys/module/kvm_amd/parameters/sev_snp')) {
      const val = fs.readFileSync('/sys/module/kvm_amd/parameters/sev_snp', 'utf8').trim();
      hostSevSnpEnabled = val === 'Y' || val === '1';
    }
  } catch {}

  let gpuCcMode: ConfidentialComputeStatus['gpuCcMode'] = 'Off';
  let gpuReadyState = false;
  try {
    const ccOut = execSync('nvidia-smi conf-compute -f 2>/dev/null || true', {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    if (/TEE-I\/O/i.test(ccOut)) {
      gpuCcMode = 'TEE-I/O';
    } else if (/PPCIE/i.test(ccOut)) {
      gpuCcMode = 'PPCIE';
    } else if (/ON|ENABLED/i.test(ccOut)) {
      gpuCcMode = 'CC-On';
    }

    const grsOut = execSync('nvidia-smi conf-compute -grs 2>/dev/null || true', {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    if (/ready/i.test(grsOut) && !/not ready/i.test(grsOut)) {
      gpuReadyState = true;
    }
  } catch {}

  const cpuTeeType: ConfidentialComputeStatus['cpuTeeType'] = sevGuestDevicePresent
    ? 'AMD SEV-SNP'
    : tdxGuestDevicePresent
    ? 'Intel TDX'
    : hostSevSnpEnabled
    ? 'Host KVM (SEV-SNP Ready)'
    : 'Standard Host (Unencrypted)';

  const supported = sevGuestDevicePresent || tdxGuestDevicePresent || gpuCcMode !== 'Off';
  const swiotlbBounceActive =
    (sevGuestDevicePresent || tdxGuestDevicePresent) && gpuCcMode !== 'TEE-I/O';

  const attestationChecklist: ConfidentialComputeStatus['attestationChecklist'] = [
    {
      title: '1. Enable NVIDIA H100 / B200 Confidential Compute & Ready State',
      description:
        'Verifies GSP MMU firewall (BAR0/BAR1 locked), blocks DevTools performance counters, and transitions GPU into Ready State after SPDM RIM check.',
      command:
        'nvidia-smi conf-compute -f\nnvidia-smi conf-compute -grs\n# Post-attestation unlock:\nnvidia-smi conf-compute -srs 1',
      status: gpuCcMode !== 'Off' && gpuReadyState ? 'pass' : 'action_needed'
    },
    {
      title: '2. Generate & Verify AMD SEV-SNP Hardware Attestation Report (VMPL 0)',
      description:
        'Requests a 1184-byte VCEK-signed attestation report from /dev/sev-guest binding SHA512(nonce || ephemeral_pubkey) into REPORT_DATA and verifies the Milan/Genoa ARK->ASK->VCEK chain.',
      command:
        'snpguest report attestation_report.bin report_data.bin --vmpl 0\nsnpguest certificates PEM ./certs\nsnpguest verify attestation ./certs attestation_report.bin',
      status: sevGuestDevicePresent || tdxGuestDevicePresent ? 'pass' : 'warn'
    },
    {
      title: '3. Verify GPU SPDM 1.2 ECDSA P-384 Quote & VBIOS/GSP RIMs',
      description:
        'Collects 32-Slot PCR measurements over encrypted SPDM channel and validates against NVIDIA Reference Integrity Manifests (RIM).',
      command:
        'python3 -c "from nv_attestation_sdk import attestation; client = attestation.Attestation(); client.add_verifier(attestation.Devices.GPU, attestation.Environment.LOCAL, \'\', \'\'); print(client.attest(nonce))"',
      status: gpuCcMode !== 'Off' ? 'pass' : 'warn'
    },
    {
      title: '4. Trustee KBS RATS Key Release & Encrypted tmpfs Model Unseal',
      description:
        'Submits composite CPU+GPU evidence to Trustee KBS / OpenBao, unwraps the 256-bit AES-GCM DEK inside enclave RAM, and streams decrypted weights into /mnt/enclave_ram/models.',
      command:
        'mount -t tmpfs -o size=160G tmpfs /mnt/enclave_ram/models\nkbs-client --url https://kbs.internal.corp:8080 get-resource --path default/llama3-70b/dek | openssl enc -d -aes-256-gcm -in /mnt/encrypted_nvme/llama-70b.enc -out /mnt/enclave_ram/models/model.safetensors',
      status: supported ? 'pass' : 'warn'
    }
  ];

  return {
    supported,
    cpuTeeType,
    sevGuestDevicePresent,
    tdxGuestDevicePresent,
    hostSevSnpEnabled,
    gpuCcMode,
    gpuReadyState,
    swiotlbBounceActive,
    attestationChecklist
  };
}

/**
 * Probes a local inference engine (Ollama, vLLM, Lemonade, LiteRT-LM) for its models.
 *
 * Returns the models an engine actually reported (possibly an empty list if
 * an engine answered but serves no models), or `null` when NO probe got a
 * successful response — i.e. detection did not succeed and nothing is known
 * about the engine's catalog. Callers that advertise models (registration,
 * status) must use this probe so an unreachable engine can never result in
 * an invented catalog being presented as installed.
 */
export async function probeLocalEngineModels(
  engineUrl: string = 'http://localhost:11434',
  engineType: string = 'ollama'
): Promise<LocalEngineModelInfo[] | null> {
  // M-9: SSRF-guard the probe. The engine URL is operator-configured, but
  // a compromised / redirected local engine could otherwise bounce the
  // probe to a cloud metadata host. Use the LEXICAL validator (not the
  // DNS-aware one): the DNS-aware check fails closed on unresolvable
  // hostnames, which would break legitimate local engines reached via
  // names that only resolve in the operator's network / test doubles,
  // and the probe's fetch itself fails closed on an unresolvable host
  // anyway. The lexical check still blocks metadata hosts, 0.0.0.0,
  // link-local / multicast, and embedded credentials by spelling, and
  // the probe uses the pinned fetch (same-origin redirects only)
  // instead of a raw fetch with default cross-origin redirect following.
  // The probe fetch is DNS-pinned (fetchWithPinnedDnsAndRedirects), so
  // a hostname flipping to a blocked address between validation and
  // connect is refused; unresolvable names fail closed, as the plain
  // fetch would have anyway.
  const endpointCheck = validateUpstreamHttpEndpointLexical(engineUrl, {
    allowLoopbackAndLan: true,
  });
  if (!endpointCheck.ok) {
    console.warn(`[Eluvix Provider] Refusing to probe blocked engine URL: ${endpointCheck.reason}`);
    return null;
  }
  const trimmed = engineUrl.trim().replace(/\/+$/, '');
  const candidateUrls: string[] = [];

  if (engineType === 'ollama') {
    candidateUrls.push(`${trimmed}/api/tags`, `${trimmed}/v1/models`, `${trimmed}/models`);
  } else {
    candidateUrls.push(`${trimmed}/v1/models`, `${trimmed}/models`, `${trimmed}/api/tags`);
  }

  let engineResponded = false;

  for (const url of candidateUrls) {
    try {
      const res = await fetchWithPinnedDnsAndRedirects(url, {
        signal: AbortSignal.timeout(2500),
        allowLoopbackAndLan: true,
      });
      if (!res.ok) continue;
      const data = await res.json();
      engineResponded = true;

      // Standard Ollama format: { models: [{ name, size }] }
      if (Array.isArray(data.models) && data.models.length > 0) {
        return data.models.map((m: any) => ({
          name: m.name || m.model || String(m),
          sizeBytes: m.size || 0,
          vramUsageMb: Math.round((m.size || 4000000000) / (1024 * 1024)),
        }));
      }

      // OpenAI format: { data: [{ id }] }
      if (Array.isArray(data.data) && data.data.length > 0) {
        return data.data.map((m: any) => ({
          name: m.id || m.name || String(m),
          sizeBytes: 0,
          vramUsageMb: 4096,
        }));
      }
    } catch {
      // Continue to next probe
    }
  }

  // An engine answered but reported no models: that is an honest empty
  // catalog. No answer at all: detection failed.
  return engineResponded ? [] : null;
}

/**
 * Queries local inference engine (Ollama, vLLM, Lemonade, LiteRT-LM, RamaLama) for loaded/available models.
 *
 * Legacy convenience wrapper: when no probe succeeds (or the engine reports
 * no models) it returns plausible fallback defaults for display purposes.
 * These fallbacks are INVENTED — never register or advertise them as a
 * node's installed models. Use probeLocalEngineModels() where the truth
 * matters.
 */
export async function detectLocalEngineModels(
  engineUrl: string = 'http://localhost:11434',
  engineType: string = 'ollama'
): Promise<LocalEngineModelInfo[]> {
  const probed = await probeLocalEngineModels(engineUrl, engineType);
  if (probed && probed.length > 0) {
    return probed;
  }

  // Fallback defaults
  return [
    { name: 'llama3.1:8b', sizeBytes: 4800000000, vramUsageMb: 4900 },
    { name: 'qwen2.5-coder:7b', sizeBytes: 4500000000, vramUsageMb: 4600 }
  ];
}

/**
 * Eluvix Provider Agent
 * Connects local machine to Billama Compute Grid to sell idle GPU compute time.
 */
export class EluvixProviderAgent extends EventEmitter {
  private config: ProviderAgentConfig;
  private isRunning: boolean = false;
  private isPaused: boolean = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private consumerPreemptionTimer: NodeJS.Timeout | null = null;
  private nodeId: string | null = null;
  private gpuInfo: GpuInfo | null = null;
  private installedModels: LocalEngineModelInfo[] = [];
  private reputationScore: number = 100.0;
  private lastErrorMessage: string | null = null;
  private activeJobs: number = 0;
  private heartbeatInFlight: boolean = false;

  constructor(customConfig?: Partial<ProviderAgentConfig>) {
    super();

    const stored = getProviderSettings();
    this.config = {
      serverUrl: stored?.server_url || 'https://api.billama.dev',
      nodeToken: stored?.node_token || undefined,
      nodeName: stored?.node_name || undefined,
      engineUrl: stored?.engine_url || 'http://localhost:11434',
      engineType: (stored?.engine_type as any) || 'ollama',
      pricingMode: (stored?.pricing_mode as any) || 'market',
      floorPriceIn: stored?.floor_price_in || 0,
      floorPriceOut: stored?.floor_price_out || 0,
      pauseOnUserActive: Boolean(stored?.pause_on_user_active ?? 1),
      maxGpuTempC: stored?.max_gpu_temp_c || 82,
      maxConcurrency: stored?.max_concurrency || 1,
      heartbeatIntervalMs: 10000,
      ...customConfig,
    };

    if (stored?.node_id) {
      this.nodeId = stored.node_id;
    }
    if (stored?.reputation_score) {
      this.reputationScore = stored.reputation_score;
    }
  }

  public getConfig(): ProviderAgentConfig {
    return { ...this.config };
  }

  public updateConfig(updates: Partial<ProviderAgentConfig>) {
    if (updates.serverUrl !== undefined) {
      const urlError = validateProviderServerUrl(updates.serverUrl);
      if (urlError) {
        throw new Error(urlError);
      }
    }
    // Hunt-3 C-M10: the node token is no longer returned to clients, so
    // the renderer sends no token when the operator leaves the field
    // blank. An empty string here must mean "keep the stored token", not
    // "clear it" — otherwise the first save after the redaction would
    // silently wipe the marketplace credential.
    if (updates.nodeToken === '') {
      delete (updates as Record<string, unknown>).nodeToken;
    }
    this.config = { ...this.config, ...updates };
    saveProviderSettings({
      server_url: this.config.serverUrl,
      node_token: this.config.nodeToken,
      node_name: this.config.nodeName,
      engine_url: this.config.engineUrl,
      engine_type: this.config.engineType,
      pricing_mode: this.config.pricingMode,
      floor_price_in: this.config.floorPriceIn,
      floor_price_out: this.config.floorPriceOut,
      pause_on_user_active: this.config.pauseOnUserActive ? 1 : 0,
      max_gpu_temp_c: this.config.maxGpuTempC,
      max_concurrency: this.config.maxConcurrency,
    });
    this.emit('config-updated', this.config);
  }

  public async detectHardware(): Promise<GpuInfo> {
    return await detectGpuHardware();
  }

  public async getStatus(): Promise<ProviderStatusInfo> {
    if (!this.gpuInfo) {
      this.gpuInfo = await this.detectHardware();
    }
    const stored = getProviderSettings();
    const rdma = await detectRdmaFabricStatus();
    const confidential = await detectConfidentialComputeStatus();

    let status: ProviderStatusInfo['status'] = 'OFFLINE';
    if (this.isRunning) {
      if (this.isPaused) {
        status = 'PAUSED';
      } else {
        status = 'ONLINE';
      }
    } else if (this.lastErrorMessage) {
      // A failed start (e.g. registration rejected) must read as an error,
      // never as a clean offline — the error message is surfaced below.
      status = 'ERROR';
    }

    return {
      status,
      nodeId: this.nodeId || stored?.node_id || undefined,
      reputationScore: this.reputationScore ?? stored?.reputation_score ?? 100.0,
      totalJobsCompleted: stored?.total_jobs_completed ?? 0,
      totalTokensServed: stored?.total_tokens_served ?? 0,
      totalEarnedUsd: stored?.total_earned_usd ?? 0.0,
      gpu: this.gpuInfo,
      models: this.installedModels.map((m) => m.name),
      rdma,
      confidential,
      lastHeartbeatAt: stored?.last_heartbeat_at,
      errorMessage: this.lastErrorMessage || undefined,
    };
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;

    // No configured node token ⇒ the agent stays disabled (audit H-10
    // follow-on: the old code substituted the published constant
    // 'local-eluvix-token' at heartbeat time, so a token-less node shared
    // a publicly known credential with every other token-less node). This
    // is a graceful skip, not an error: nothing was attempted, so the
    // status honestly reads OFFLINE with a clear log explanation.
    if (!this.config.nodeToken) {
      console.warn(
        '[Eluvix Provider] Provider agent disabled: no node token configured. ' +
          'Set a node token (issued by the marketplace) in Provider settings to enable the agent; ' +
          'registration and heartbeats are skipped until then.'
      );
      this.emit('status-changed', { status: 'OFFLINE', isRunning: false, isPaused: false, reason: 'no_node_token' });
      return;
    }

    try {
      this.lastErrorMessage = null;

      const urlError = validateProviderServerUrl(this.config.serverUrl);
      if (urlError) {
        throw new Error(urlError);
      }

      console.log('[Eluvix Provider] 🚀 Initializing GPU Provider Agent...');

      // 1. Detect hardware
      this.gpuInfo = await this.detectHardware();
      console.log(`[Eluvix Provider] 🎮 Hardware: ${this.gpuInfo.count}x ${this.gpuInfo.model} (${this.gpuInfo.vramTotalGb}GB VRAM)`);

      // 2. Discover local models. Only models an engine probe actually
      // reported may be advertised to the marketplace; if no engine
      // answered, register with an honestly empty catalog instead of the
      // invented fallback list detectLocalEngineModels() would return.
      const probedModels = await probeLocalEngineModels(this.config.engineUrl, this.config.engineType);
      if (probedModels) {
        this.installedModels = probedModels;
      } else {
        this.installedModels = [];
        console.warn(`[Eluvix Provider] ⚠️ Local engine at ${this.config.engineUrl} did not answer model probes; registering with an empty model catalog.`);
      }
      console.log(`[Eluvix Provider] 📦 Local Models: ${this.installedModels.length} model(s)`);

      // 3. Register with Billama
      await this.registerNode();

      this.isRunning = true;
      this.isPaused = false;
      saveProviderSettings({ enabled: 1 });

      // 4. Start heartbeat loop
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      const intervalMs = Math.max(5000, Math.min(this.config.heartbeatIntervalMs || 10000, 300000));
      this.heartbeatTimer = setInterval(() => {
        if (this.heartbeatInFlight) return; // audit M5: no stacking
        this.sendHeartbeat().catch((err) => {
          this.lastErrorMessage = err.message;
          this.emit('error', err);
        });
      }, intervalMs);

      this.emit('started');
      this.emit('status-changed', { status: 'ONLINE', isRunning: true, isPaused: false });
    } catch (err: any) {
      this.lastErrorMessage = err.message;
      this.isRunning = false;
      this.emit('error', err);
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    this.isPaused = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.consumerPreemptionTimer) {
      clearTimeout(this.consumerPreemptionTimer);
      this.consumerPreemptionTimer = null;
    }

    saveProviderSettings({ enabled: 0 });
    console.log('[Eluvix Provider] 🛑 GPU Provider Agent stopped.');
    this.emit('stopped');
    this.emit('status-changed', { status: 'OFFLINE', isRunning: false, isPaused: false });
  }

  /**
   * Toggles provider agent running state.
   */
  public async setEnabled(enabled: boolean): Promise<ProviderStatusInfo> {
    if (enabled) {
      await this.start();
    } else {
      await this.stop();
    }
    return this.getStatus();
  }

  /**
   * Runs a local benchmark test job to verify GPU inference and record compute telemetry.
   */
  public async runBenchmark(model?: string): Promise<any> {
    const targetModel = model || (this.installedModels[0]?.name) || 'llama3.1:8b';
    const testPrompt = [
      { role: 'user', content: 'Generate a short 2-sentence confirmation that this local GPU is functioning.' }
    ];

    return await this.executeJob({
      jobId: `bench-${Date.now()}`,
      model: targetModel,
      messages: testPrompt,
      maxTokens: 60,
      pricePerMTok: 0.50
    });
  }

  /**
   * Preempts provider activity whenever the local desktop user sends inference queries.
   * Ensures zero lag for the consumer!
   */
  public notifyConsumerActive(holdDurationMs: number = 30000) {
    if (!this.config.pauseOnUserActive || !this.isRunning) return;

    this.isPaused = true;
    this.emit('preempted', { holdDurationMs });
    this.emit('status-changed', { status: 'STANDBY', reason: 'consumer_active' });

    if (this.consumerPreemptionTimer) {
      clearTimeout(this.consumerPreemptionTimer);
    }

    this.consumerPreemptionTimer = setTimeout(() => {
      this.isPaused = false;
      this.consumerPreemptionTimer = null;
      this.emit('resumed');
      this.emit('status-changed', { status: 'ONLINE', isRunning: true, isPaused: false });
    }, holdDurationMs);
  }

  /**
   * Registers this node with Billama Edge Marketplace.
   *
   * Registration failure is FATAL to start(): it throws, so start() records
   * the error and the agent never reports ONLINE for a node the marketplace
   * did not accept. No substitute node identity is ever fabricated or
   * persisted — a node id exists only if the server issued (or had
   * previously issued) one.
   */
  private async registerNode(): Promise<void> {
    if (!this.config.nodeToken) {
      throw new Error('Cannot register a provider node without a configured node token.');
    }
    const registerUrl = `${this.config.serverUrl.replace(/\/+$/, '')}/api/nodes/register`;
    const vramTotalGb = Math.max(0, Math.min(2048, Number(this.gpuInfo?.vramTotalGb ?? 16.0)));
    const vramFreeGb = Math.max(
      0,
      Math.min(vramTotalGb, Number(this.gpuInfo?.vramFreeGb ?? Math.min(12.0, vramTotalGb)))
    );
    const rawPublicEndpoint = typeof this.config.publicIp === 'string' ? this.config.publicIp.trim() : '';
    const normalizedPublicEndpoint = rawPublicEndpoint
      ? /^https?:\/\//i.test(rawPublicEndpoint)
        ? rawPublicEndpoint
        : `https://${rawPublicEndpoint}`
      : undefined;
    const payload = {
      // Audit M3/L5: do not disclose the local hostname by default.
      name: this.config.nodeName || 'Eluvix GPU Node',
      nodeToken: this.config.nodeToken,
      publicIp: normalizedPublicEndpoint,
      gpuModel: this.gpuInfo?.model || 'Host Inference Accelerator',
      gpuVendor: this.gpuInfo?.vendor || 'CPU',
      gpuCount: Math.max(1, Math.min(64, Math.floor(Number(this.gpuInfo?.count ?? 1)))),
      vramTotalGb,
      vramFreeGb,
      region: 'us-east',
      models: this.installedModels.slice(0, 50).map((m) => ({
        modelName: String(m.name || '').slice(0, 128),
        vramUsageMb: Math.max(0, Math.min(2048 * 1024, Math.round(Number(m.vramUsageMb || 4096)))),
      })),
    };

    // Hunt-3 L-A2: nodeToken rides in the JSON body, which 307/308
    // redirects preserve — route through the safe redirect policy.
    const res = await fetchWithPinnedDnsAndRedirects(registerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
      allowLoopbackAndLan: true,
    });

    const data = await readProviderJsonCapped(res);
    if (!res.ok) {
      throw new Error(data.error || 'Failed to register GPU node with Billama Edge');
    }

    // Validate the registration shape instead of dereferencing blindly:
    // a malformed response used to throw a bare TypeError here.
    const nodeId = (data as any)?.node?.id;
    if (typeof nodeId !== 'string' || nodeId.length === 0 || nodeId.length > 256 || /[\u0000-\u001f\u007f]/.test(nodeId)) {
      throw new Error('Malformed registration response: missing node.id');
    }
    this.nodeId = nodeId;
    if (data.node.reputationScore) {
      this.reputationScore = data.node.reputationScore;
    }

    const issuedTokenRaw =
      typeof data.token === 'string' && data.token
        ? data.token
        : typeof data.rawToken === 'string' && data.rawToken
          ? data.rawToken
          : undefined;
    // Audit M3: never persist an unvalidated rotated token.
    if (issuedTokenRaw !== undefined && !isPlausibleNodeToken(issuedTokenRaw)) {
      console.warn('[Eluvix Provider] Ignoring malformed rotated node token from registration response; keeping existing token.');
    } else if (issuedTokenRaw && issuedTokenRaw !== this.config.nodeToken) {
      console.warn('[Eluvix Provider] Node token rotated by registration response.');
      this.config.nodeToken = issuedTokenRaw;
    }

    saveProviderSettings({
      node_id: this.nodeId || undefined,
      node_token: this.config.nodeToken,
      reputation_score: this.reputationScore,
    });

    console.log('[Eluvix Provider] ✅ Registered successfully with Billama.');
  }

  /**
   * Heartbeat telemetry loop to Billama Edge.
   */
  private async sendHeartbeat(): Promise<void> {
    if (!this.nodeId || !this.isRunning || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      await this.sendHeartbeatOnce();
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async sendHeartbeatOnce(): Promise<void> {

    // Refresh dynamic metrics
    this.gpuInfo = await this.detectHardware();

    // Check thermal threshold
    if (this.gpuInfo.temperatureC && this.gpuInfo.temperatureC > this.config.maxGpuTempC) {
      if (!this.isPaused) {
        console.warn(`[Eluvix Provider] ⚠️ GPU temperature (${this.gpuInfo.temperatureC}°C) exceeds max limit (${this.config.maxGpuTempC}°C). Pausing jobs.`);
        this.isPaused = true;
        this.emit('preempted', { reason: 'thermal_throttle' });
        this.emit('status-changed', { status: 'STANDBY', reason: 'thermal_throttle', temperatureC: this.gpuInfo.temperatureC });
      }
    } else if (this.isPaused && !this.consumerPreemptionTimer && (!this.gpuInfo.temperatureC || this.gpuInfo.temperatureC <= this.config.maxGpuTempC)) {
      console.info(`[Eluvix Provider] ✅ GPU temperature (${this.gpuInfo.temperatureC}°C) returned to safe levels. Resuming jobs.`);
      this.isPaused = false;
      this.emit('resumed');
      this.emit('status-changed', { status: 'ONLINE', temperatureC: this.gpuInfo.temperatureC });
    }

    const heartbeatUrl = `${this.config.serverUrl.replace(/\/+$/, '')}/api/nodes/heartbeat`;
    const payload = {
      nodeId: this.nodeId,
      // No fallback token: start() guarantees a configured token before
      // heartbeats run. A missing token here means the state was corrupted
      // mid-run; sending `undefined` lets the server reject honestly
      // instead of authenticating as a shared, publicly known constant.
      nodeToken: this.config.nodeToken,
      status: this.isPaused ? 'STANDBY' : 'ONLINE',
      vramFreeGb: this.gpuInfo?.vramFreeGb || 16.0,
      // null when no temperature was actually measured — never report an
      // invented constant as measured telemetry.
      temperatureC: this.gpuInfo?.temperatureC ?? null,
    };

    try {
      // Hunt-3 L-A2: nodeToken rides in the JSON body — safe redirects only.
      const res = await fetchWithPinnedDnsAndRedirects(heartbeatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
        allowLoopbackAndLan: true,
      });

      if (res.ok) {
        // Liveness is recorded ONLY on a heartbeat the server accepted.
        // A rejected or undelivered heartbeat must leave last_heartbeat_at
        // untouched so status consumers can see the node is actually stale.
        const heartbeatUpdates: Record<string, any> = { last_heartbeat_at: new Date().toISOString() };

        const data = await readProviderJsonCapped(res);
        if (data.reputationScore !== undefined) {
          this.reputationScore = data.reputationScore;
          heartbeatUpdates.reputation_score = data.reputationScore;
        }
        saveProviderSettings(heartbeatUpdates);
        if (data.commands && Array.isArray(data.commands)) {
          for (const cmd of data.commands.slice(0, MAX_HEARTBEAT_COMMANDS)) {
            await this.handleCommand(cmd);
          }
        }
      }
    } catch (err: any) {
      // Network error: the heartbeat never arrived. Deliberately do NOT
      // update last_heartbeat_at — a fresh timestamp here would fabricate
      // liveness for a node the server has not heard from.
    }
  }

  /**
   * Handles commands received from Billama Edge (e.g. unload model, pull model).
   */
  private async handleCommand(cmd: any): Promise<void> {
    const cmdType = typeof cmd?.type === 'string' ? cmd.type.slice(0, 64) : 'unknown';
    console.log(`[Eluvix Provider] 📩 Processing command: ${cmdType}`);
    if (cmdType !== 'CONFIG_APPLY') return;
    // Audit H7: heartbeat commands are unsigned. Default off; explicit
    // operator opt-in only.
    const configApplyAllowed =
      this.config.allowRemoteConfigApply === true ||
      process.env.ELUVIX_ALLOW_BILLAMA_CONFIG_APPLY === '1';
    if (!configApplyAllowed) {
      console.warn('[Eluvix Provider] Ignoring CONFIG_APPLY: remote config apply is disabled (set ELUVIX_ALLOW_BILLAMA_CONFIG_APPLY=1 to opt in).');
      return;
    }
    if (cmd.type === 'CONFIG_APPLY') {
      const { targetModel, configPayload } = cmd.payload || {};
      const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9_\-.:/]+$/;
      if (this.config.engineType === 'ollama' && targetModel && configPayload) {
        if (typeof targetModel !== 'string' || targetModel.length > 256 || !SAFE_MODEL_ID_RE.test(targetModel)) {
          console.warn('[Eluvix Provider] Rejected invalid targetModel identifier.');
          return;
        }
        const problem = modelfileProblem(configPayload);
        if (problem) {
          console.warn(`[Eluvix Provider] Rejected CONFIG_APPLY Modelfile: ${problem}`);
          return;
        }
        // L-15 (41-findings follow-up): modelfileProblem's FROM regex
        // allows dots, so a bare relative filename (e.g. FROM model.gguf)
        // would pass it — yet Ollama resolves that as a local file
        // against the daemon's working directory. Registry names never
        // end in a model-file extension, so reject those outright.
        // (Path traversal and ADAPTER are already refused by
        // modelfileProblem above; this closes only the extension gap.)
        const fromValues = [...configPayload.matchAll(/^\s*FROM\s+(\S+)/gim)]
          .map((mm) => mm[1].replace(/^["']|["']$/g, ''));
        if (fromValues.some((v) => /\.(gguf|ggml|safetensors|bin|pt|onnx)$/i.test(v))) {
          console.warn('[Eluvix Provider] Rejected CONFIG_APPLY Modelfile: FROM must not be a model file');
          return;
        }
        try {
          // DNS-pinned: lexical validation at config time does not stop
          // a later DNS flip to a blocked address (TOCTOU).
          const res = await fetchWithPinnedDnsAndRedirects(
            `${this.config.engineUrl.replace(/\/+$/, '')}/api/create`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: targetModel, modelfile: configPayload }),
              signal: AbortSignal.timeout(30000),
              allowLoopbackAndLan: true,
            }
          );
          if (!res.ok) {
            console.warn(`[Eluvix Provider] Modelfile apply failed: engine returned ${res.status}`);
          }
        } catch (e: any) {
          console.warn('[Eluvix Provider] Failed to apply Modelfile:', e.message);
        }
      }
    }
  }

  /**
   * Executes an incoming inference job from Billama Compute Grid.
   */
  public async executeJob(job: {
    jobId: string;
    model: string;
    messages: any[];
    maxTokens?: number;
    pricePerMTok?: number;
  }): Promise<any> {
    if (!this.isRunning) {
      throw new Error('Provider agent is currently offline.');
    }
    if (this.isPaused) {
      throw new Error('Provider is currently paused for local consumer activity or thermal limit.');
    }
    const maxConcurrency = this.config.maxConcurrency ?? 1;
    if (this.activeJobs >= maxConcurrency) {
      throw new Error(`Provider reached maximum concurrency (${this.activeJobs}/${maxConcurrency})`);
    }

    this.activeJobs++;
    const startTime = Date.now();
    const promptTokens = Math.ceil(JSON.stringify(job.messages).length / 4); // estimate
    const url = `${this.config.engineUrl.replace(/\/+$/, '')}/v1/chat/completions`;

    try {
      // DNS-pinned + bounded: was a plain fetch to a config-supplied
      // engineUrl with no timeout (TOCTOU + hang).
      const res = await fetchWithPinnedDnsAndRedirects(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: job.model,
          messages: job.messages,
          max_tokens: job.maxTokens,
          stream: false,
        }),
        signal: AbortSignal.timeout(120000),
        allowLoopbackAndLan: true,
      });

      if (!res.ok) {
        throw new Error(`Engine returned ${res.status}: ${await res.text()}`);
      }

      const data = await res.json();
      const completionTokens = Math.ceil(data.usage?.completion_tokens || 100);
      const exactPromptTokens = Math.ceil(data.usage?.prompt_tokens || promptTokens);
      const totalTokens = exactPromptTokens + completionTokens;
      const durationMs = Date.now() - startTime;

      // Calculate earnings: floor price or job bid
      const userFloor = this.config.pricingMode === 'floor'
        ? Math.max(this.config.floorPriceIn || 0, this.config.floorPriceOut || 0)
        : 0;
      const effectivePricePerMTok = Math.max(job.pricePerMTok || 0.50, userFloor);
      const ratePerToken = effectivePricePerMTok / 1_000_000;
      const earnedUsd = totalTokens * ratePerToken;

      logProviderJob({
        job_id: job.jobId,
        model: job.model,
        prompt_tokens: exactPromptTokens,
        completion_tokens: completionTokens,
        duration_ms: durationMs,
        earned_usd: earnedUsd,
        status: 'SUCCESS',
      });

      this.emit('job-completed', {
        jobId: job.jobId,
        totalTokens,
        earnedUsd,
        durationMs,
      });

      return data;
    } catch (err: any) {
      logProviderJob({
        job_id: job.jobId,
        model: job.model,
        status: 'ERROR',
        error_message: err.message,
      });
      throw err;
    } finally {
      this.activeJobs--;
    }
  }
}
