# Security Policy

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues.

Use GitHub's private vulnerability reporting (**Security -> Advisories -> Report a vulnerability**) on `https://github.com/AnyScreenDive/AnyScreenDive` and include:

- Affected component (`core/`, `plugins/*`, `skydive/`, or `web/workbench/`) and commit SHA
- Minimal reproduction steps or proof-of-concept
- Potential impact and suggested mitigation (if known)

## Security Architecture Notes

- Core binds strictly to loopback (`127.0.0.1`) by default and refuses non-loopback binds unless `allowInsecureRemoteBind: true` or `ANYSCREENDIVE_ALLOW_REMOTE_BIND=1` is explicitly configured behind a TLS reverse proxy.
- All HTTP and WebSocket routes sit behind default-deny Host, Origin, and Bearer/cookie auth checks.
- Plugin secrets in hand-edited configs use `*Env` references; UI `format: "secret"` inputs are stored in plugin-private `0o600` files.
- `spawn-provider` plugins are loaded only from trusted user-owned directories (not group- or world-writable) and never receive Core's admin Bearer token.
- Report HTML runs under a per-request CSP nonce; untrusted uploaded media and non-report artifacts are served sandboxed with `X-Content-Type-Options: nosniff`.
