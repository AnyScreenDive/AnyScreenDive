# Remote Linux Auto-HTTPS & Free ACME Setup

AnyScreenDive Core supports zero-touch HTTPS when running remotely on a Linux server or headless workstation. Both HTTP and HTTPS share the same port: plain HTTP requests receive a `308 Permanent Redirect` to HTTPS (ACME HTTP-01 runs an ephemeral responder on port `80`, or `--acme-http-port`).

Loopback runs (`127.0.0.1` / `localhost`) stay plain HTTP by default (`--tls off`). Passing `--remote` (or binding to a non-loopback host) defaults to `--tls auto`.

## 1. Four-Tier Auto-HTTPS Cascade

When `--tls auto` is active, Core selects the highest available tier automatically:

1. **Tier 1 — Custom Certificate (`custom`)**: Used when `--tls-cert` and `--tls-key` (or `ANYSCREENDIVE_TLS_CERT` / `ANYSCREENDIVE_TLS_KEY`) are provided.
2. **Tier 2 — Free ACME v2 / Let's Encrypt (`acme`)**: Used when `--domain`, `--acme-ip`, or `--acme-directory` is set.
   - Accounts and certificates persist under `<configDir>/tls/acme/` (`0o700` directory, `0o600` private keys) to avoid rate limits across restarts.
   - Certificates renew automatically in the background (12-hour check interval) with zero-downtime `SNICallback` hot-swapping—no restart and no dropped WebSocket or VNC streams.
   - Standard certificates renew when `< 30 days` remain; short-lived IP certificates renew when `< 33%` lifetime remains.
   - Public CAs never issue certificates for private RFC 1918 LAN IPs. Use a domain with DNS-01 (see below), Tailscale, or Tier 4 for private-only networks.
3. **Tier 3 — Tailscale (`tailscale`)**: When no custom cert or explicit ACME options are configured, Core probes `tailscale status --json`. If a MagicDNS certificate domain is available, it runs `tailscale cert` into `<configDir>/tls/tailscale/` (`0o600`).
4. **Tier 4 — Auto Local Root CA (`local-ca`)**: Zero-config fallback under `<configDir>/tls/` (`0o700` / `0o600`). Core generates a 10-year ECDSA P-256 Root CA and a 365-day leaf certificate containing SANs for `localhost`, `127.0.0.1`, `::1`, the hostname, active non-internal LAN IPv4/IPv6 addresses, and any `--public-host` / `--allowed-hosts` entries.

If Tier 2 ACME fails transiently at startup, Core logs a warning and falls back to Tier 3 / Tier 4 so the server remains reachable.

## 2. Quick Start Commands

### Remote LAN server (zero config, Auto Local CA or Tailscale)

```bash
node core/dist/cli.mjs serve --remote
```

Inspect the active certificate and print OS trust commands:

```bash
node core/dist/cli.mjs tls info
node core/dist/cli.mjs tls trust-cmd
```

Print a one-time bootstrap URL without launching a browser on headless Linux:

```bash
node core/dist/cli.mjs open --print-url
```

### Public domain with Let's Encrypt HTTP-01

Requires inbound port `80` reachable by the CA (or override with `--acme-http-port`).

```bash
node core/dist/cli.mjs serve \
  --remote \
  --domain asd.example.com \
  --acme-email admin@example.com
```

### Private LAN server with green-lock Let's Encrypt (DNS-01, zero inbound ports)

#### Built-in Cloudflare DNS-01

```bash
export CLOUDFLARE_API_TOKEN="<your-cloudflare-dns-edit-token>"
# Optional: export CLOUDFLARE_ZONE_ID="<zone-id>"

node core/dist/cli.mjs serve \
  --remote \
  --domain asd.example.com \
  --public-host asd.example.com \
  --acme-email admin@example.com \
  --acme-dns-provider cloudflare
```

#### Generic DNS-01 hook script

Core invokes your hook command with `present` or `cleanup` as `$1` and passes `ASD_DNS_DOMAIN`, `ASD_DNS_RECORD`, and `ASD_DNS_VALUE` in the environment:

```bash
node core/dist/cli.mjs serve \
  --remote \
  --domain asd.example.com \
  --acme-dns-hook /usr/local/bin/my-dns-hook
```

### Public IP literal (short-lived ACME profile)

```bash
node core/dist/cli.mjs serve \
  --remote \
  --acme-ip 203.0.113.10 \
  --acme-email admin@example.com
```

### Custom certificate

```bash
node core/dist/cli.mjs serve \
  --remote \
  --tls custom \
  --tls-cert /etc/ssl/anyscreendive/fullchain.pem \
  --tls-key /etc/ssl/anyscreendive/privkey.pem \
  --public-host asd.example.com
```

## 3. Trusting the Auto Local Root CA (`local-ca`)

When using Tier 4, download the public CA certificate from `https://<server-host>:<port>/tls/ca.crt` (private keys are never served) or copy `<configDir>/tls/ca.crt`, then install it once on your client machine:

- **macOS**:
  ```bash
  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain '/path/to/ca.crt'
  ```
- **Linux (Debian / Ubuntu)**:
  ```bash
  sudo cp '/path/to/ca.crt' /usr/local/share/ca-certificates/anyscreendive-ca.crt && sudo update-ca-certificates
  ```
- **Windows (PowerShell)**:
  ```powershell
  certutil -addstore -user Root "C:\path\to\ca.crt"
  ```

The exact platform commands with your current CA path are always available via `anyscreendive tls trust-cmd`.

## 4. Browser Authentication

Remote servers keep default-deny Bearer/Cookie auth enabled:

- Use the short-lived (300 s) bootstrap link printed by `serve` or `open --print-url`.
- Or open `https://<server-host>:<port>` directly in a browser and sign in via the token login screen (`POST /api/v1/auth/session`, rate-limited to 10 failed attempts per minute per IP, issuing an `HttpOnly; SameSite=Strict; Secure` cookie).

## 5. `systemd` Service Example

Create `/etc/systemd/system/anyscreendive.service`:

```ini
[Unit]
Description=AnyScreenDive Core Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/anyscreendive
Environment=ANYSCREENDIVE_CONFIG_DIR=/etc/anyscreendive
Environment=ANYSCREENDIVE_DATA_DIR=/var/lib/anyscreendive
# Optional for Cloudflare DNS-01 (use mode 0600 file):
# EnvironmentFile=-/etc/anyscreendive/acme.env
ExecStart=/usr/bin/node /opt/anyscreendive/core/dist/cli.mjs serve --remote --port 19627
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Enable and inspect logs:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now anyscreendive
sudo journalctl -u anyscreendive -f
```
