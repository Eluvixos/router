# Security Policy

## Reporting a Vulnerability

**Do not open a public GitHub issue for a security vulnerability.**

Report it privately using **GitHub Private Vulnerability Reporting**:

1. Go to the repository's **Security** tab.
2. Select **Report a vulnerability**.
3. Describe the issue, including steps to reproduce, affected versions, and any impact.

The maintainers will acknowledge the report, investigate, and coordinate a fix and disclosure timeline with you. If you need to share sensitive details that do not fit in the report form, say so in the report and a maintainer will provide a contact channel.

There is currently no dedicated security email address for this project. Do not invent one from this document — use Private Vulnerability Reporting, which is the supported channel.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| Latest `main` / latest release (1.x) | Yes |
| Older releases | No — please upgrade to the latest release and confirm the issue reproduces there |

Security fixes are made on `main` and released in the next version. Older releases do not receive backported security fixes.

## Scope

Eluvix is a self-hosted LLM routing gateway. Reports are especially welcome for:

- Authentication / authorization bypasses (admin password, `elx_` API keys, LDAP, sessions, desktop tokens)
- Secret exfiltration (SecretRefs, config, upstream credentials)
- SSRF / DNS-rebinding issues in upstream, ComfyUI, discovery, webhook, or peer fetches
- Command / code execution via layouts, harnesses, recipes, or orchestrator routes
- Prompt-injection / indirect-injection bypasses in the guard or harness pipelines
- Supply-chain issues (dependencies, container images, CI)

Out of scope: reports that require physical access to the operator's machine, social engineering, or a vulnerability in a third-party upstream service itself (report those to the upstream vendor).

## Security Posture Notes

- The admin password is stored only as a scrypt hash in `auth.json` (mode `0600`); it is returned in plaintext only on first-run generation.
- `file:` SecretRefs can never read credential files (`auth.json`, `keys.json`, etc.) and are resolved through their real (symlink-resolved) path.
- Desktop releases are checksum-signed with minisign (mandatory in CI). Platform code signing (Apple Developer ID / Windows Authenticode) is pending maintainer provisioning — see the release workflow notes.
