/**
 * Browser-safe Block-Boundary KV Prefix-Cache Radix Tree (`@eluvixos/router-core/prefix-radix`).
 *
 * Models PagedAttention / RadixAttention fixed-size token blocks (~64 tokens / 256 chars)
 * so partial-prefix hits still steer requests to the warmest GPU replica instead of falling
 * back to full-message exact matching alone.
 *
 * IMPORTANT: ZERO `node:*` imports so browser bundles can import safely.
 */

export interface RadixPrefixMatch {
  upstreamId: string | null;
  matchedBlocks: number;
  totalBlocks: number;
  hitRatio: number;
}

interface RadixNode {
  children: Map<string, RadixNode>;
  upstreamId?: string;
  updatedAtMs: number;
}

const DEFAULT_BLOCK_CHARS = 256; // ~64 tokens per block
const DEFAULT_MAX_BLOCKS = 256;
const DEFAULT_MAX_NODES = 4096;
const DEFAULT_TTL_MS = 300_000;

/**
 * LastKV (`Zefan-Cai/LastKV`) processes global KV donor cache in 1,024-token
 * chunks (`16 x 64-token` PagedAttention blocks = `4,096` chars) while keeping
 * the trailing `<= 2,048` tokens (`32` blocks) in Full-KV local window attention.
 */
export const LASTKV_DONOR_CHUNK_BLOCKS = 16;
export const LASTKV_DONOR_CHUNK_TOKENS = 1024;
export const LASTKV_DONOR_CHUNK_CHARS = DEFAULT_BLOCK_CHARS * LASTKV_DONOR_CHUNK_BLOCKS; // 4096

function fnv1a64Hex(input: string, seedHi = 0x811c9dc5, seedLo = 0x84222325): string {
  let h1 = seedHi >>> 0;
  let h2 = seedLo >>> 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c >>> 8) ^ (c & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function extractMsgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

/**
 * Chunks the stable conversation prefix + leading blocks of long final prompts
 * into chained 256-character (~64-token) block hashes.
 */
export function chunkMessagesToBlockHashes(
  messages: Array<{ role: string; content: unknown }>,
  blockChars: number = DEFAULT_BLOCK_CHARS,
  maxBlocks: number = DEFAULT_MAX_BLOCKS
): string[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const step = Math.max(64, Math.floor(blockChars));

  let prefixText = '';
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const txt = extractMsgText(m?.content);
    if (!txt) continue;
    const isFinalUser = i === messages.length - 1 && m.role === 'user';
    if (isFinalUser) {
      // Include leading chunks of long final prompts (e.g., pasted codebase / RAG docs >= 512 chars)
      // while leaving short varying question tails excluded.
      if (txt.length >= step * 2) {
        const prefixPortionLen = Math.floor((txt.length - step) / step) * step;
        if (prefixPortionLen > 0) {
          prefixText += `|${m.role}:${txt.slice(0, prefixPortionLen)}`;
        }
      }
    } else {
      prefixText += `|${m.role}:${txt}`;
    }
  }

  prefixText = prefixText.trim();
  if (!prefixText) return [];

  const hashes: string[] = [];
  let prev = '0000000000000000';
  for (let offset = 0; offset < prefixText.length && hashes.length < maxBlocks; offset += step) {
    const slice = prefixText.slice(offset, offset + step);
    const nextHash = fnv1a64Hex(`${prev}:${slice}`);
    hashes.push(nextHash);
    prev = nextHash;
  }
  return hashes;
}

/**
 * Trims a block-hash array down to complete 1,024-token (`16`-block) LastKV donor
 * chunk boundaries while excluding the trailing Full-KV local window (`32` blocks)
 * so vLLM V1's zero-byte APC adapter achieves deterministic cross-turn donor hits.
 */
export function alignBlockHashesToLastKvDonorChunks(
  blockHashes: string[],
  trailingFullKvBlocks: number = 32
): string[] {
  if (!Array.isArray(blockHashes) || blockHashes.length <= trailingFullKvBlocks) {
    return [];
  }
  const coldCandidateLen = blockHashes.length - Math.max(0, trailingFullKvBlocks);
  const alignedLen =
    Math.floor(coldCandidateLen / LASTKV_DONOR_CHUNK_BLOCKS) * LASTKV_DONOR_CHUNK_BLOCKS;
  return alignedLen > 0 ? blockHashes.slice(0, alignedLen) : [];
}

export class PrefixRadixTree {
  private root: RadixNode = { children: new Map(), updatedAtMs: 0 };
  private nodeCount = 1;
  private readonly maxNodes: number;
  private readonly ttlMs: number;

  constructor(options?: { maxNodes?: number; ttlMs?: number }) {
    this.maxNodes = Math.max(64, options?.maxNodes ?? DEFAULT_MAX_NODES);
    this.ttlMs = Math.max(1_000, options?.ttlMs ?? DEFAULT_TTL_MS);
  }

  clear(): void {
    this.root = { children: new Map(), updatedAtMs: 0 };
    this.nodeCount = 1;
  }

  recordPrefix(blockHashes: string[], upstreamId: string, nowMs: number = Date.now()): void {
    if (!upstreamId || blockHashes.length === 0) return;
    if (this.nodeCount >= this.maxNodes) {
      // Prune expired top-level branches first; reset if still full
      for (const [k, child] of this.root.children.entries()) {
        if (nowMs - child.updatedAtMs > this.ttlMs) {
          this.root.children.delete(k);
        }
      }
      this.nodeCount = this.recountNodes(this.root);
      if (this.nodeCount >= this.maxNodes) {
        this.clear();
      }
    }

    let cur = this.root;
    cur.updatedAtMs = nowMs;
    for (const h of blockHashes) {
      let next = cur.children.get(h);
      if (!next) {
        if (this.nodeCount >= this.maxNodes) break;
        next = { children: new Map(), upstreamId, updatedAtMs: nowMs };
        cur.children.set(h, next);
        this.nodeCount++;
      } else {
        next.upstreamId = upstreamId;
        next.updatedAtMs = nowMs;
      }
      cur = next;
    }
  }

  matchPrefix(
    blockHashes: string[],
    allowedUpstreamIds?: Set<string> | string[],
    nowMs: number = Date.now()
  ): RadixPrefixMatch {
    const totalBlocks = blockHashes.length;
    if (totalBlocks === 0) {
      return { upstreamId: null, matchedBlocks: 0, totalBlocks: 0, hitRatio: 0 };
    }
    const allowedSet = allowedUpstreamIds
      ? allowedUpstreamIds instanceof Set
        ? allowedUpstreamIds
        : new Set(allowedUpstreamIds)
      : null;

    let cur = this.root;
    let matchedBlocks = 0;
    let bestUpstream: string | null = null;

    for (const h of blockHashes) {
      const next = cur.children.get(h);
      if (!next || nowMs - next.updatedAtMs > this.ttlMs) {
        break;
      }
      matchedBlocks++;
      if (next.upstreamId && (!allowedSet || allowedSet.has(next.upstreamId))) {
        bestUpstream = next.upstreamId;
      }
      cur = next;
    }

    const hitRatio = matchedBlocks > 0 ? Number((matchedBlocks / totalBlocks).toFixed(4)) : 0;
    return {
      upstreamId: bestUpstream,
      matchedBlocks: bestUpstream ? matchedBlocks : 0,
      totalBlocks,
      hitRatio: bestUpstream ? hitRatio : 0,
    };
  }

  private recountNodes(node: RadixNode): number {
    let count = 1;
    for (const child of node.children.values()) {
      count += this.recountNodes(child);
    }
    return count;
  }
}
