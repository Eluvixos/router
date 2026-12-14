import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  Eluvix,
  EluvixProviderAgent,
  TlsPinMismatchError,
  buildEluvixPeerAuthHeaders,
  checkEluvixPeerChainLoop,
  detectUpstreamModelDetails,
  fetchWithPinnedDnsAndRedirects,
  getEffectiveCostPer1kTokens,
  getProviderSettings,
  isLocalUpstream,
  isTrustedRemoteUpstream,
  isPrivateLanOrTailscaleHost,
  normalizeEluvixPeerEndpoint,
  normalizeSha256Fingerprint,
  probeEndpointTlsFingerprint,
  type UpstreamConfig,
} from '../index.js';

function generateSelfSignedCert(tmpDir: string): { cert: Buffer; key: Buffer } {
  const certFile = path.join(tmpDir, 'peer-cert.pem');
  const keyFile = path.join(tmpDir, 'peer-key.pem');
  const res = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '1',
      '-subj',
      '/CN=gpu-eluvix.lan',
      '-addext',
      'subjectAltName=DNS:gpu-eluvix.lan,IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  if (res.status !== 0) {
    throw new Error('openssl failed to generate ephemeral EC test certificate');
  }
  return {
    cert: fs.readFileSync(certFile),
    key: fs.readFileSync(keyFile),
  };
}

describe('Remote Eluvix Federation (Axonwall CPU -> Remote GPU Eluvix) & Billama Sync', () => {
  let prevXdgConfig: string | undefined;
  let prevXdgData: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    prevXdgData = process.env.XDG_DATA_HOME;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eluvix-remote-peer-test-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('treats LAN and Tailscale Remote Eluvix GPU peers as $0.00 sovereign local while blocking Alibaba IMDS 100.100.100.200', () => {
    expect(isPrivateLanOrTailscaleHost('10.0.0.50')).toBe(true);
    expect(isPrivateLanOrTailscaleHost('100.64.12.34')).toBe(true);
    expect(isPrivateLanOrTailscaleHost('gpu-rig.tail1234.ts.net')).toBe(true);
    expect(isPrivateLanOrTailscaleHost('100.100.100.200')).toBe(false);
    expect(isPrivateLanOrTailscaleHost('0.0.0.0')).toBe(false);

    const tailscalePeer: UpstreamConfig = {
      id: 'gpu-tailscale-peer',
      name: 'Tailscale GPU Eluvix',
      type: 'eluvix',
      endpoint: 'https://100.64.10.20:3588',
      apiKey: 'elx_gpu_secret',
      priority: 25,
      models: ['Qwen/Qwen3-32B-FP8', 'llama3.3:70b'],
      eluvixPeer: { sovereignLocal: true },
    };
    expect(isLocalUpstream(tailscalePeer)).toBe(true);
    expect(getEffectiveCostPer1kTokens(tailscalePeer)).toBe(0);

    // Public unpinned peer cannot spoof sovereignLocal to bypass egressPolicy: 'local-only'
    const unpinnedPublicPeer: UpstreamConfig = {
      ...tailscalePeer,
      endpoint: 'https://public-eluvix.example.com:3588',
      eluvixPeer: { sovereignLocal: true },
    };
    expect(isLocalUpstream(unpinnedPublicPeer)).toBe(false);
    expect(getEffectiveCostPer1kTokens(unpinnedPublicPeer)).toBe(0.005);

    // H14: public peer pinned via SHA-256 fingerprint is trusted-remote
    // (operator hardware, $0) but NOT local — it must not satisfy
    // egressPolicy: 'local-only'.
    const pinnedPublicPeer: UpstreamConfig = {
      ...unpinnedPublicPeer,
      eluvixPeer: {
        sovereignLocal: true,
        tlsFingerprintSha256: 'a'.repeat(64),
      },
    };
    expect(isLocalUpstream(pinnedPublicPeer)).toBe(false);
    expect(isTrustedRemoteUpstream(pinnedPublicPeer)).toBe(true);
    expect(getEffectiveCostPer1kTokens(pinnedPublicPeer)).toBe(0);
  });

  it('federates Axonwall (CPU-only, egressPolicy: local-only) -> Remote GPU Eluvix (vLLM + Ollama + ComfyUI) end-to-end', async () => {
    // Second Eluvix instance running on the GPU machine with vLLM (:8000) and Ollama (:11434)
    const gpuRouterFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1:8000/v1/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-vllm-gpu',
            object: 'chat.completion',
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `Served by GPU vLLM (${body.model})` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('127.0.0.1:11434/v1/chat/completions')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-ollama-gpu',
            object: 'chat.completion',
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `Served by GPU Ollama (${body.model})` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('127.0.0.1:11434/v1/embeddings')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: [0.6, 0.8, 0.0, 0.0] }],
            model: 'nomic-embed-text',
            usage: { prompt_tokens: 5, total_tokens: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected GPU engine URL: ${url}`);
    });

    const gpuEluvix = new Eluvix(
      {
        instanceId: 'gpu-machine-eluvix',
        egressPolicy: 'local-only',
        upstreams: [
          {
            id: 'gpu-vllm',
            name: 'GPU Machine vLLM',
            type: 'vllm',
            endpoint: 'http://127.0.0.1:8000',
            priority: 25,
            models: ['Qwen/Qwen3-32B-FP8'],
          },
          {
            id: 'gpu-ollama',
            name: 'GPU Machine Ollama',
            type: 'ollama',
            endpoint: 'http://127.0.0.1:11434',
            priority: 22,
            models: ['llama3.3:70b', 'nomic-embed-text'],
          },
        ],
      },
      { fetch: gpuRouterFetch as unknown as typeof fetch }
    );

    // Transport bridge simulating HTTPS :3588 on the GPU machine (`https://10.0.0.50:3588`)
    const axonwallToGpuBridgeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const reqHeaders = new Headers(init?.headers);
      expect(reqHeaders.get('authorization')).toBe('Bearer elx_gpu_peer_key');
      const incomingHops = Number(reqHeaders.get('x-eluvix-hops') || '0');
      const incomingPeerChain = reqHeaders.get('x-eluvix-peer-chain');

      if (url.endsWith('/api/v1/models') || url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'auto', owned_by: 'eluvix' },
              { id: 'Qwen/Qwen3-32B-FP8', owned_by: 'vllm' },
              { id: 'llama3.3:70b', owned_by: 'ollama' },
              { id: 'nomic-embed-text', owned_by: 'ollama' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://10.0.0.50:3588/v1/chat/completions') {
        const body = JSON.parse(String(init?.body || '{}'));
        return gpuEluvix.routeChatCompletion(body, {
          hops: incomingHops,
          peerChain: incomingPeerChain,
        });
      }

      if (url === 'https://10.0.0.50:3588/v1/embeddings') {
        const body = JSON.parse(String(init?.body || '{}'));
        return gpuEluvix.routeEmbeddings(body, {
          hops: incomingHops,
          peerChain: incomingPeerChain,
        });
      }

      if (url === 'https://10.0.0.50:3588/v1/images/generations') {
        return new Response(
          JSON.stringify({
            created: 1730000000,
            data: [{ b64_json: 'iVBORw0KGgo=', revised_prompt: 'gpu comfy render' }],
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'x-eluvix-upstream': 'gpu-comfyui',
              'x-eluvix-model': 'flux1-dev.safetensors',
            },
          }
        );
      }

      throw new Error(`Unexpected peer URL: ${url}`);
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(axonwallToGpuBridgeFetch as unknown as typeof fetch);

    const peerUpstream: UpstreamConfig = {
      id: 'remote-gpu-eluvix',
      name: 'GPU Machine Eluvix (:3588)',
      type: 'eluvix',
      endpoint: 'https://10.0.0.50:3588',
      apiKey: 'elx_gpu_peer_key',
      priority: 25,
      models: ['*'],
      eluvixPeer: {
        authMode: 'api-key',
        sovereignLocal: true,
        excludeVirtualAliases: true,
      },
    };

    // 1. Model discovery imports vLLM + Ollama models from the GPU Eluvix and filters bare 'auto'
    const discovered = await detectUpstreamModelDetails(peerUpstream);
    expect(discovered.models).toEqual([
      'Qwen/Qwen3-32B-FP8',
      'llama3.3:70b',
      'nomic-embed-text',
    ]);

    // 2. Axonwall CPU Eluvix (no local engines at all, strict local-only egress!)
    const axonwallEluvix = new Eluvix(
      {
        instanceId: 'axonwall-cpu-eluvix',
        egressPolicy: 'local-only',
        upstreams: [{ ...peerUpstream, models: [...discovered.models, '*'] }],
      },
      { fetch: axonwallToGpuBridgeFetch as unknown as typeof fetch }
    );

    // 2a. Route explicit Ollama model on GPU machine
    const ollamaRes = await axonwallEluvix.routeChatCompletion({
      model: 'llama3.3:70b',
      messages: [{ role: 'user', content: 'Run on GPU Ollama' }],
    });
    expect(ollamaRes.status).toBe(200);
    expect(ollamaRes.headers.get('x-eluvix-upstream')).toBe('remote-gpu-eluvix');
    expect(ollamaRes.headers.get('x-eluvix-remote-upstream')).toBe('gpu-ollama');
    expect(ollamaRes.headers.get('x-eluvix-cost-usd')).toBe('0.000000');
    const ollamaJson = await ollamaRes.json();
    expect(ollamaJson.choices[0].message.content).toContain('Served by GPU Ollama (llama3.3:70b)');

    // 2b. Legitimate Agent Harness (hops = 1) -> Axonwall -> GPU Eluvix vLLM succeeds cleanly!
    const vllmRes = await axonwallEluvix.routeChatCompletion(
      {
        model: 'auto',
        messages: [{ role: 'user', content: 'Route auto from agent harness' }],
      },
      { hops: 1 }
    );
    expect(vllmRes.status).toBe(200);
    expect(vllmRes.headers.get('x-eluvix-upstream')).toBe('remote-gpu-eluvix');
    expect(vllmRes.headers.get('x-eluvix-remote-upstream')).toBe('gpu-vllm');
    const vllmJson = await vllmRes.json();
    expect(vllmJson.choices[0].message.content).toContain('Served by GPU vLLM (Qwen/Qwen3-32B-FP8)');

    // 2c. Embeddings & Image Generation forward cleanly across the Remote Eluvix peer
    const embRes = await axonwallEluvix.routeEmbeddings({
      model: 'nomic-embed-text',
      input: 'axonwall federated embedding',
    });
    expect(embRes.status).toBe(200);
    expect(embRes.headers.get('x-eluvix-upstream')).toBe('remote-gpu-eluvix');
    expect(embRes.headers.get('x-eluvix-remote-upstream')).toBe('gpu-ollama');

    const imgRes = await axonwallEluvix.routeImageGeneration({
      prompt: 'Grace Hopper rack diagram',
      response_format: 'b64_json',
    });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('x-eluvix-upstream')).toBe('remote-gpu-eluvix');
    expect(imgRes.headers.get('x-eluvix-remote-upstream')).toBe('gpu-comfyui');

    // 2d. Mutual peer cycle (`gpu-machine-eluvix -> axonwall-cpu-eluvix -> gpu-machine-eluvix`) rejects with 429
    await expect(
      axonwallEluvix.routeChatCompletion(
        {
          model: 'auto',
          messages: [{ role: 'user', content: 'Cycle check' }],
        },
        { hops: 1, peerChain: 'gpu-machine-eluvix,axonwall-cpu-eluvix' }
      )
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'peer_routing_cycle_detected',
    });
  });

  it('enforces real socket-pinned SHA-256 TLS certificate pinning before transmitting any HTTP credentials', async () => {
    const { cert, key } = generateSelfSignedCert(tempDir);
    let serverSawRequest = false;
    let receivedAuthHeader: string | undefined;
    let connectionCount = 0;

    const httpsServer = https.createServer({ cert, key }, (req, res) => {
      serverSawRequest = true;
      receivedAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    httpsServer.on('connection', () => {
      connectionCount++;
    });

    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const peerUrl = `https://127.0.0.1:${port}/api/v1/models`;

    try {
      // 1. Probe live SHA-256 certificate fingerprint (sends zero HTTP requests!)
      const probed = await probeEndpointTlsFingerprint(peerUrl);
      expect(normalizeSha256Fingerprint(probed.fingerprintSha256)).toHaveLength(64);
      expect(serverSawRequest).toBe(false);

      // 2. Wrong SHA-256 pin rejects with TlsPinMismatchError BEFORE sending Authorization header!
      const wrongPin = probed.fingerprintSha256Hex.startsWith('0')
        ? `f${probed.fingerprintSha256Hex.slice(1)}`
        : `0${probed.fingerprintSha256Hex.slice(1)}`;
      await expect(
        fetchWithPinnedDnsAndRedirects(peerUrl, {
          method: 'GET',
          headers: { Authorization: 'Bearer elx_super_secret_should_never_leak' },
          tlsOptions: { tlsFingerprintSha256: wrongPin },
          forceSocketPin: true,
        })
      ).rejects.toBeInstanceOf(TlsPinMismatchError);
      expect(serverSawRequest).toBe(false);
      expect(receivedAuthHeader).toBeUndefined();

      // 3. Matching SHA-256 pin succeeds and delivers credentials safely
      const okRes = await fetchWithPinnedDnsAndRedirects(peerUrl, {
        method: 'GET',
        headers: buildEluvixPeerAuthHeaders('elx_pinned_secret', 'desktop-token'),
        tlsOptions: { tlsFingerprintSha256: probed.fingerprintSha256 },
        forceSocketPin: true,
      });
      expect(okRes.status).toBe(200);
      await okRes.text();
      expect(serverSawRequest).toBe(true);
      expect(receivedAuthHeader).toBe('Bearer elx_pinned_secret');
      // The request must ride the SAME socket that was pin-verified: exactly
      // one connection per step (probe + wrong pin + correct pin). A second
      // connection for the correct-pin fetch would mean credentials crossed
      // an unverified socket while the verified one leaked open (the
      // agent:false createConnection bug this guards against).
      expect(connectionCount).toBe(3);

      // 4. allowSelfSignedLan is strictly refused if DNS resolves to a public internet IP
      await expect(
        fetchWithPinnedDnsAndRedirects('https://public-peer.example.com/v1/models', {
          method: 'GET',
          tlsOptions: { allowSelfSignedLan: true },
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
          forceSocketPin: true,
        })
      ).rejects.toBeInstanceOf(TlsPinMismatchError);
    } finally {
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    }
  });

  it('allowSelfSignedLan without a pin is refused (C1); with the probed pin it delivers over the single pre-verified socket', async () => {
    const { cert, key } = generateSelfSignedCert(tempDir);
    let receivedAuthHeader: string | undefined;
    let connectionCount = 0;

    const httpsServer = https.createServer({ cert, key }, (req, res) => {
      receivedAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    httpsServer.on('connection', () => {
      connectionCount++;
    });

    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // C1: allowSelfSignedLan alone must not accept an arbitrary LAN
      // certificate — no credential may be sent.
      await expect(
        fetchWithPinnedDnsAndRedirects(`https://gpu-eluvix.lan:${port}/api/v1/models`, {
          method: 'GET',
          headers: buildEluvixPeerAuthHeaders('elx_lan_secret', 'desktop-token'),
          tlsOptions: { allowSelfSignedLan: true },
          lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
          forceSocketPin: true,
        })
      ).rejects.toBeInstanceOf(TlsPinMismatchError);
      expect(receivedAuthHeader).toBeUndefined();

      const probed = await probeEndpointTlsFingerprint(`https://127.0.0.1:${port}/api/v1/models`);
      connectionCount = 0;
      const okRes = await fetchWithPinnedDnsAndRedirects(
        `https://gpu-eluvix.lan:${port}/api/v1/models`,
        {
          method: 'GET',
          headers: buildEluvixPeerAuthHeaders('elx_lan_secret', 'desktop-token'),
          tlsOptions: { allowSelfSignedLan: true, tlsFingerprintSha256: probed.fingerprintSha256 },
          lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
          forceSocketPin: true,
        }
      );
      expect(okRes.status).toBe(200);
      await okRes.text();
      expect(receivedAuthHeader).toBe('Bearer elx_lan_secret');
      // Same single-socket guarantee as the pin path: the pre-verified
      // socket carries the request; no second unverified connection.
      expect(connectionCount).toBe(1);
    } finally {
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    }
  });

  it('synchronizes Billama node registration contract and fails over immediately on Billama HTTP 402 balance_depleted', async () => {
    // 1. Billama Provider Registration contract (`token`, clamped VRAM, normalized https:// publicIp, <= 50 models)
    let capturedRegisterBody: any = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.endsWith('/api/nodes/register')) {
        capturedRegisterBody = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            node: { id: 'node_billama_99', reputationScore: 99.5 },
            token: 'blm_node_rotated_token_xyz',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/nodes/heartbeat')) {
        return new Response(JSON.stringify({ ok: true, reputationScore: 99.5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch);

    const agent = new EluvixProviderAgent({
      serverUrl: 'https://93.184.216.34', // IP literal: no DNS for fixture hosts
      nodeToken: 'blm_node_initial_token',
      publicIp: 'gpu-host.example.com:3588',
    });
    (agent as any).gpuInfo = {
      vendor: 'NVIDIA',
      model: 'NVIDIA GH200 120GB',
      count: 1,
      vramTotalGb: 96,
      vramFreeGb: 120, // Exceeds total -> must be clamped to 96 for Billama validation!
    };
    (agent as any).installedModels = Array.from({ length: 65 }, (_, i) => ({
      name: `model-${i}`,
      vramUsageMb: 4096,
    }));

    await (agent as any).registerNode();
    expect(capturedRegisterBody.publicIp).toBe('https://gpu-host.example.com:3588');
    expect(capturedRegisterBody.vramFreeGb).toBeLessThanOrEqual(capturedRegisterBody.vramTotalGb);
    expect(capturedRegisterBody.models.length).toBe(50);
    expect(getProviderSettings()?.node_token).toBe('blm_node_rotated_token_xyz');

    // 2. Consumer HTTP 402 Payment Required from Billama immediately fails over to Remote Eluvix GPU Peer without retrying Billama
    let billamaAttempts = 0;
    const router = new Eluvix(
      {
        strategy: 'priority',
        switchyard: { strategy: 'priority', retryCount: 3 },
        upstreams: [
          {
            id: 'billama-primary',
            name: 'Billama Cloud',
            type: 'billama',
            // Use IANA example.com public IP literal so offline test containers never make live DNS lookups
            endpoint: 'https://93.184.216.34',
            apiKey: 'blm_live_depleted',
            priority: 30,
            models: ['*'],
          },
          {
            id: 'remote-gpu-fallback',
            name: 'Remote GPU Eluvix',
            type: 'eluvix',
            endpoint: 'https://10.0.0.50:3588',
            apiKey: 'elx_gpu_fallback',
            priority: 20,
            models: ['Qwen/Qwen3-32B-FP8', '*'],
            eluvixPeer: { sovereignLocal: true },
          },
        ],
      },
      {
        fetch: (async (input: any) => {
          const url = typeof input === 'string' ? input : String(input);
          if (url.includes('93.184.216.34')) {
            billamaAttempts++;
            return new Response(
              JSON.stringify({
                error: { message: 'Organization balance depleted', code: 'balance_depleted' },
              }),
              { status: 402, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-gpu-fallback',
              object: 'chat.completion',
              model: 'Qwen/Qwen3-32B-FP8',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Recovered seamlessly on Remote GPU Eluvix' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'x-eluvix-upstream': 'gpu-vllm-1',
              },
            }
          );
        }) as typeof fetch,
      }
    );

    const res = await router.routeChatCompletion({
      model: 'auto',
      messages: [{ role: 'user', content: 'Test 402 failover' }],
    });
    expect(res.status).toBe(200);
    expect(billamaAttempts).toBe(1); // Broke immediately on 402 instead of burning 3 retries!
    expect(res.headers.get('x-eluvix-upstream')).toBe('remote-gpu-fallback');
    expect(res.headers.get('x-eluvix-remote-upstream')).toBe('gpu-vllm-1');

    // Helper unit checks
    expect(normalizeEluvixPeerEndpoint('https://10.0.0.50:3588/v1/').v1Base).toBe(
      'https://10.0.0.50:3588/v1'
    );
    expect(checkEluvixPeerChainLoop('a,b', 'c', 3).ok).toBe(true);
    expect(checkEluvixPeerChainLoop('a,b,c', 'd', 3).ok).toBe(false);
  });
});
