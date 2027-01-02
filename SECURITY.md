# Security Policy

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues.

Use GitHub's private vulnerability reporting (**Security -> Advisories -> Report a vulnerability**) on `https://github.com/AnyScreenDive/AnyScreenDive` and include:

- Affected component (`core/`, `plugins/*`, `skydive/`, or `web/workbench/`) and commit SHA
- Minimal reproduction steps or proof-of-concept
- Potential impact and suggested mitigation (if known)

## Security Architecture Notes

- Core binds strictly to loopback (`127.0.0.1`) by default. Non-loopback binds default to `--tls auto` and refuse plaintext HTTP unless `allowInsecureHttp: true` or `ANYSCREENDIVE_ALLOW_INSECURE_HTTP=1` (legacy alias: `allowInsecureRemoteBind: true` / `ANYSCREENDIVE_ALLOW_REMOTE_BIND=1`) is explicitly configured behind a TLS reverse proxy.
- All HTTP and WebSocket routes sit behind default-deny Host, Origin, and Bearer/cookie auth checks.
- Remote browser-profile push scripts (`/profiles/push.sh`, `/profiles/push.ps1`) enforce HTTPS-only transport for profile uploads (verifying the Root CA SHA-256 fingerprint when using `local-ca` mode) and require short-lived single-use push tickets.
- Outbound URL and endpoint guards block link-local and cloud metadata addresses to prevent SSRF, including `169.254.*`, `fe80::/10`, `metadata.google.internal`, `metadata.goog`, IPv4-mapped IPv6 metadata forms (`[::ffff:169.254.*]` / `[::ffff:a9fe:a9fe]`), `fd00:ec2::254`, and `100.100.100.200`.
- Plugin secrets in hand-edited configs use `*Env` references; UI `format: "secret"` inputs are stored in plugin-private `0o600` files.
- `spawn-provider` plugins are loaded only from trusted user-owned directories (not group- or world-writable) and never receive Core's admin Bearer token.
- Report HTML runs under a per-request CSP nonce; untrusted uploaded media and non-report artifacts are served sandboxed with `X-Content-Type-Options: nosniff`.
