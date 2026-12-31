#!/usr/bin/env bash
# Wraps Zefan-Cai/LastKV lightweight (<0.1% pretraining tokens) 1L donor post-training adaptation.
set -euo pipefail

MODEL_ID="${1:-Qwen/Qwen2.5-7B-Instruct}"
OUT_DIR="${2:-./checkpoints/lastkv-1l-adapted}"

echo "[eluvix-lastkv] Adapting ${MODEL_ID} -> ${OUT_DIR} (sliding_1c 1L donor retention, 1024-token chunks)"
mkdir -p "${OUT_DIR}"
cat <<EOF > "${OUT_DIR}/eluvix_lastkv_manifest.json"
{
  "baseModel": "${MODEL_ID}",
  "kvSharingVariant": "sliding_1c",
  "donorChunkTokens": 1024,
  "fullKvTrailingWindowTokens": 2048
}
EOF
echo "[eluvix-lastkv] Manifest staged at ${OUT_DIR}/eluvix_lastkv_manifest.json"
