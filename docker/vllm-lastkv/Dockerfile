# Opt-in NVIDIA CUDA vLLM V1 worker with Zefan-Cai/LastKV 10L->1L KV-cache overlay (:8008)
FROM vllm/vllm-openai:v0.11.0@sha256:014a95f21c9edf6abe0aea6b07353f96baa4ec291c427bb1176dc7c93a85845c

ARG LASTKV_REF=main
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
    && git clone --depth 1 --branch "${LASTKV_REF}" https://github.com/Zefan-Cai/LastKV.git /opt/lastkv \
    && pip install --no-cache-dir -e /opt/lastkv

USER 1000:1000
EXPOSE 8008
ENTRYPOINT ["python3", "-m", "vllm.entrypoints.openai.api_server", "--port", "8008", "--block-size", "64", "--enable-prefix-caching"]
