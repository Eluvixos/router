# MemPalace on k3s

Plain Kubernetes manifests for the MemPalace memory hub — the server the
Eluvix MemPalace provider prototype talks to
(`packages/router-core/src/context/mempalace.ts`, see
`MEMPALACE-PROTOTYPE.md` in the repo root). No Helm chart: these are
standalone manifests for `kubectl apply`. Labels and conventions follow
the repo's Helm chart (`helm/eluvix/templates/_helpers.tpl`,
`deployment-ollama.yaml`, `pvc-ollama.yaml`) where they apply — same
`app.kubernetes.io/name: eluvix` labels, ClusterIP service, `local-path`
storage class, `automountServiceAccountToken: false`, dropped
capabilities. Names are short (`mempalace`, not `eluvix-mempalace`)
because plain manifests have no Helm release name to prefix with.

## What is here

| File | What it is |
| --- | --- |
| `namespace.yaml` | Namespace `eluvix` (the repo's k3d default). |
| `secret.yaml` | Bearer-token Secret — **placeholder only, see below**. |
| `pvc.yaml` | 10Gi `ReadWriteOnce` PVC, `local-path`, mounted at `/data`. |
| `deployment.yaml` | `replicas: 1`, image `ghcr.io/mempalace/mempalace:latest`, `serve --host 0.0.0.0 --port 8765`, `/healthz` probes. |
| `service.yaml` | ClusterIP Service on 8765. **Not** NodePort/LoadBalancer. |
| `ingress.yaml.example` | TLS Ingress example — **not applied** unless copied to `ingress.yaml`. |

Default backend is Chroma (embedded). No Qdrant is deployed here; that
is an optional follow-up, as in the Compose setup.

## Apply order

```bash
kubectl apply -f k8s/mempalace/namespace.yaml
kubectl apply -f k8s/mempalace/pvc.yaml
# Token first (see below), then:
kubectl apply -f k8s/mempalace/deployment.yaml
kubectl apply -f k8s/mempalace/service.yaml
```

Or `kubectl apply -f k8s/mempalace/` — but that also applies
`secret.yaml`, so create the Secret imperatively first (below) and skip
the file, or replace its placeholder value before applying.

## Token (do this before the Deployment)

The hub requires a bearer token on every request. Preferred path —
create the Secret imperatively so no token value ever lands in a file:

```bash
openssl rand -hex 32 > /tmp/mempalace-token
kubectl -n eluvix create secret generic mempalace-token \
  --from-file=token=/tmp/mempalace-token
rm /tmp/mempalace-token
```

`secret.yaml` in this directory carries the placeholder
`REPLACE-ME-before-applying` — never apply it as-is. For production,
prefer sealed-secrets or External Secrets over a file-managed Secret
(see `helm/eluvix/templates/secret.yaml` header for why).

The Eluvix side needs the **same** token: set it as the MemPalace
provider's `apiKey`, or `MEMPALACE_MCP_HTTP_TOKEN` in its environment.

## Health checks

```bash
kubectl -n eluvix get pods -l app.kubernetes.io/component=mempalace
kubectl -n eluvix logs -l app.kubernetes.io/component=mempalace

# /healthz needs no auth; port-forward, then curl it:
kubectl -n eluvix port-forward svc/mempalace 8765:8765
curl http://127.0.0.1:8765/healthz   # -> ok
```

First start is slow: the embedding model (~80–300MB) downloads into
`/data` on first use. The probes allow 30–60s before they start failing
the pod; do not shorten them.

## How Eluvix reaches it in-cluster

From any pod in the `eluvix` namespace:

```
http://mempalace:8765/mcp
```

The prototype provider does **not** default to that — its default is
`http://127.0.0.1:8765/mcp` (loopback, for local/Compose use). In-cluster,
set the provider endpoint to `http://mempalace:8765/mcp` explicitly
(Memory node endpoint field, or `MEMPALACE_ENDPOINT`), plus the token
above as `apiKey`.

## Rules that must not be changed casually

- **Replicas stay 1.** One hub owns the palace; MemPalace has no
  multi-writer coordination, and the `ReadWriteOnce` PVC cannot be
  mounted by two pods. The Deployment also uses `strategy: Recreate`
  for the same reason.
- **Service stays ClusterIP.** Never expose 8765 directly. External
  access goes through the TLS Ingress example (`ingress.yaml.example`)
  or a private tunnel such as Tailscale — plain HTTP outside a trusted
  private network is a misconfiguration, not a default.
- **The PVC is the palace.** Deleting it deletes all stored memory.
  Back it up like any other primary data store.

## Remove

```bash
kubectl -n eluvix delete deployment mempalace svc mempalace secret mempalace-token
kubectl -n eluvix delete pvc mempalace-data   # destroys stored memory
```
