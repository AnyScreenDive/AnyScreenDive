/**
 * Self-contained plaintext HTTP `/setup` onboarding page and one-line trust scripts
 * served exclusively when `tlsTier === "local-ca"`. Reusable by downstream brands
 * via `brandName` and `certFileName`.
 */

export type SetupPageLang = "zh-CN" | "en";

export interface LocalCaSetupPageOptions {
  /** Bare host or bracketed IPv6 literal (e.g. `198.51.100.5` or `[::1]`). */
  readonly host: string;
  /** Listening port on this host. */
  readonly port: number;
  /** Colon-separated or hex SHA-256 fingerprint of the local Root CA cert. */
  readonly caFingerprintSha256?: string | null;
  /** Display product name (defaults to `AnyScreenDive`). */
  readonly brandName?: string;
  /** Downloaded CA certificate filename (defaults to `anyscreendive-ca.crt`). */
  readonly certFileName?: string;
  /** Optional initial locale override (auto-detected from Accept-Language / browser otherwise). */
  readonly initialLang?: SetupPageLang;
  /** Raw `Accept-Language` header used for flicker-free initial SSR language selection. */
  readonly acceptLanguage?: string;
}

export interface LocalCaTrustScriptOptions {
  readonly host: string;
  readonly port: number;
  readonly caFingerprintSha256?: string | null;
  readonly caPemSha256?: string | null;
  readonly certFileName?: string;
}

export function extractSetupHostAndPort(hostHeader: string, fallbackPort: number): { host: string; port: number } {
  const trimmed = hostHeader.trim();
  const ipv6Match = /^(\[[^\]]+\])(?::(\d+))?$/.exec(trimmed);
  if (ipv6Match) {
    const parsedPort = ipv6Match[2] ? Number.parseInt(ipv6Match[2], 10) : fallbackPort;
    return {
      host: ipv6Match[1]!,
      port: Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : fallbackPort,
    };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    const parsedPort = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
    return {
      host: trimmed.slice(0, colonIdx),
      port: Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : fallbackPort,
    };
  }
  return { host: trimmed, port: fallbackPort };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function sanitizeCertFileName(raw: string | undefined): string {
  const base = (raw ?? "anyscreendive-ca.crt").trim().replace(/[^A-Za-z0-9._-]/g, "");
  return base.length > 0 ? base : "anyscreendive-ca.crt";
}

function normalizeFingerprint(raw: string | null | undefined): { display: string; hex: string } {
  const hex = (raw ?? "").replace(/[:\s]/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return { display: (raw ?? "").trim(), hex: "" };
  const display = hex.match(/.{2}/g)?.join(":").toUpperCase() ?? hex.toUpperCase();
  return { display, hex };
}

function resolveInitialLang(opts: LocalCaSetupPageOptions): SetupPageLang {
  if (opts.initialLang === "zh-CN" || opts.initialLang === "en") return opts.initialLang;
  if (opts.acceptLanguage && /\bzh\b/i.test(opts.acceptLanguage)) return "zh-CN";
  return "en";
}

export function renderTrustShellScript(opts: LocalCaTrustScriptOptions): string {
  const certFileName = sanitizeCertFileName(opts.certFileName);
  const caUrl = `http://${opts.host.trim()}:${opts.port}/tls/ca.crt`.replaceAll("'", "'\\''");
  const pemFp = normalizeFingerprint(opts.caPemSha256);
  const derFp = normalizeFingerprint(opts.caFingerprintSha256);
  const verifyBlock = pemFp.hex
    ? [
        `EXPECTED='${pemFp.hex}'`,
        `if command -v shasum >/dev/null 2>&1; then`,
        `  echo "\${EXPECTED}  \${TMP}" | shasum -a 256 -c -`,
        `elif command -v sha256sum >/dev/null 2>&1; then`,
        `  echo "\${EXPECTED}  \${TMP}" | sha256sum -c -`,
        `else`,
        `  echo "ERROR: shasum or sha256sum is required to verify CA checksum." >&2`,
        `  exit 1`,
        `fi`,
      ].join("\n")
    : derFp.hex
      ? [
          `EXPECTED_DER='${derFp.hex}'`,
          `if command -v openssl >/dev/null 2>&1 && command -v shasum >/dev/null 2>&1; then`,
          `  ACTUAL_DER="$(openssl x509 -in "\${TMP}" -outform DER | shasum -a 256 | awk '{print $1}')"`,
          `elif command -v openssl >/dev/null 2>&1 && command -v sha256sum >/dev/null 2>&1; then`,
          `  ACTUAL_DER="$(openssl x509 -in "\${TMP}" -outform DER | sha256sum | awk '{print $1}')"`,
          `else`,
          `  echo "ERROR: openssl and shasum/sha256sum are required to verify CA DER fingerprint." >&2`,
          `  exit 1`,
          `fi`,
          `if [ "\${ACTUAL_DER}" != "\${EXPECTED_DER}" ]; then`,
          `  echo "ERROR: CA DER SHA-256 mismatch (expected \${EXPECTED_DER}, got \${ACTUAL_DER})" >&2`,
          `  exit 1`,
          `fi`,
        ].join("\n")
      : "";

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `CA_URL='${caUrl}'`,
    `CERT_NAME='${certFileName}'`,
    'TMP_DIR="$(mktemp -d)"',
    'TMP="${TMP_DIR}/${CERT_NAME}"',
    `trap 'rm -rf "\${TMP_DIR}"' EXIT`,
    'run_sudo() { if [ -r /dev/tty ]; then sudo "$@" </dev/tty; else sudo "$@"; fi; }',
    'echo "==> Downloading root CA from ${CA_URL}"',
    'curl -fsSL "${CA_URL}" -o "${TMP}"',
    ...(verifyBlock ? [verifyBlock] : []),
    'OS="$(uname -s)"',
    'if [ "${OS}" = "Darwin" ]; then',
    '  run_sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${TMP}"',
    'elif [ "${OS}" = "Linux" ]; then',
    '  if [ -d /usr/local/share/ca-certificates ] && command -v update-ca-certificates >/dev/null 2>&1; then',
    '    run_sudo install -m 0644 "${TMP}" "/usr/local/share/ca-certificates/${CERT_NAME}"',
    "    run_sudo update-ca-certificates",
    '  elif [ -d /etc/pki/ca-trust/source/anchors ] && command -v update-ca-trust >/dev/null 2>&1; then',
    '    run_sudo install -m 0644 "${TMP}" "/etc/pki/ca-trust/source/anchors/${CERT_NAME}"',
    "    run_sudo update-ca-trust extract",
    "  else",
    '    echo "ERROR: Unsupported Linux trust store. Download ${CA_URL} and import manually." >&2',
    "    exit 1",
    "  fi",
    "else",
    '  echo "ERROR: Unsupported OS: ${OS}" >&2',
    "  exit 1",
    "fi",
    'echo "[ok] Trusted ${CERT_NAME}. Return to your browser and click Enter (restart browser if needed)."',
    "",
  ].join("\n");
}

export function renderTrustPowerShellScript(opts: LocalCaTrustScriptOptions): string {
  const certFileName = sanitizeCertFileName(opts.certFileName);
  const caUrl = `http://${opts.host.trim()}:${opts.port}/tls/ca.crt`.replaceAll("'", "''");
  const pemFp = normalizeFingerprint(opts.caPemSha256);
  const derFp = normalizeFingerprint(opts.caFingerprintSha256);
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$CaUrl = '${caUrl}'`,
    `$CertPath = Join-Path $env:TEMP '${certFileName}'`,
    "try {",
    '  Write-Host "==> Downloading root CA from $CaUrl"',
    "  Invoke-WebRequest -UseBasicParsing -Uri $CaUrl -OutFile $CertPath",
    ...(pemFp.hex
      ? [
          `  $Expected = '${pemFp.hex}'`,
          "  $Actual = (Get-FileHash -Path $CertPath -Algorithm SHA256).Hash.ToLowerInvariant()",
          "  if ($Actual -ne $Expected) { throw \"SHA-256 mismatch (expected $Expected, got $Actual)\" }",
        ]
      : derFp.hex
        ? [
            `  $ExpectedDer = '${derFp.hex}'`,
            '  $ActualDer = ([System.Security.Cryptography.X509Certificates.X509Certificate2]::new($CertPath)).GetCertHashString("SHA256").ToLowerInvariant()',
            '  if ($ActualDer -ne $ExpectedDer) { throw "DER SHA-256 mismatch (expected $ExpectedDer, got $ActualDer)" }',
          ]
        : []),
    "  Import-Certificate -FilePath $CertPath -CertStoreLocation Cert:\\CurrentUser\\Root | Out-Null",
    `  Write-Host "[ok] Trusted ${certFileName} in CurrentUser\\Root. Return to your browser and click Enter."`,
    "} finally {",
    "  Remove-Item -Path $CertPath -Force -ErrorAction SilentlyContinue",
    "}",
    "",
  ];
  return lines.join("\r\n");
}

function renderChromeWarningSvg(host: string, port: number, lang: SetupPageLang): string {
  const isZh = lang === "zh-CN";
  const hostDisplay = escapeHtml(host);
  const hostWithPort = escapeHtml(`${host}:${port}`);
  const tNotSecure = isZh ? "不安全" : "Not secure";
  const tTitle = isZh ? "您的连接不是私密连接" : "Your connection is not private";
  const tBody1 = isZh
    ? `攻击者可能会试图从 ${hostDisplay} 窃取您的信息`
    : `Attackers might be trying to steal your information from ${hostDisplay}`;
  const tBody2 = isZh ? "（例如：密码、通讯内容或信用卡信息）。" : "(for example, passwords, messages, or credit cards).";
  const tHide = isZh ? "高级 / 隐藏详情" : "Advanced / Hide";
  const tBack = isZh ? "返回安全连接" : "Back to safety";
  const tExplain1 = isZh
    ? `此服务器无法证明它是 ${hostDisplay}；您计算机的操作系统`
    : `This server could not prove that it is ${hostDisplay};`;
  const tExplain2 = isZh
    ? "不信任它的安全证书。这可能是配置问题或本地签发证书。"
    : "its security certificate is not trusted by your operating system.";
  const tProceed = isZh ? `继续前往 ${hostDisplay}（不安全）` : `Proceed to ${hostDisplay} (unsafe)`;
  const tBtnLabelW = isZh ? 114 : 118;
  const tProceedW = Math.min(390, Math.max(198, tProceed.length * 8.6 + 26));

  return `<svg id="chromeWarnSvg" viewBox="0 0 640 378" width="100%" role="img" aria-label="${escapeHtml(tTitle)}" xmlns="http://www.w3.org/2000/svg">
  <rect x="1" y="1" width="638" height="376" rx="12" fill="var(--svg-bg)" stroke="var(--svg-border)" stroke-width="1.5"/>
  <rect x="1.5" y="1.5" width="637" height="44" rx="11" fill="var(--svg-bar)"/>
  <rect x="1.5" y="34" width="637" height="12" fill="var(--svg-bar)"/>
  <line x1="1.5" y1="46" x2="638.5" y2="46" stroke="var(--svg-border)" stroke-width="1"/>
  <circle cx="22" cy="23" r="5" fill="#ff5f57"/>
  <circle cx="38" cy="23" r="5" fill="#febc2e"/>
  <circle cx="54" cy="23" r="5" fill="#28c840"/>
  <rect x="78" y="10" width="536" height="26" rx="13" fill="var(--svg-url-bg)" stroke="var(--svg-border)" stroke-width="1"/>
  <path d="M98 18 L104 28 L92 28 Z" fill="none" stroke="var(--svg-err)" stroke-width="1.35" stroke-linejoin="round"/>
  <line x1="98" y1="21.5" x2="98" y2="24.5" stroke="var(--svg-err)" stroke-width="1.35" stroke-linecap="round"/>
  <text id="svgAddrLabel" x="110" y="27" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="11.5" font-weight="500" fill="var(--svg-err)">${tNotSecure}</text>
  <line x1="158" y1="16" x2="158" y2="30" stroke="var(--svg-border)" stroke-width="1"/>
  <text id="svgAddrUrl" x="168" y="27" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11.5" fill="var(--svg-muted)">https://${hostWithPort}/</text>
  <g transform="translate(88,78)">
    <path d="M22 4 L41 37 L3 37 Z" fill="var(--svg-tri-fill)" stroke="var(--svg-tri-stroke)" stroke-width="2" stroke-linejoin="round"/>
    <line x1="22" y1="15" x2="22" y2="26" stroke="var(--svg-tri-fg)" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="22" cy="31.5" r="1.7" fill="var(--svg-tri-fg)"/>
    <text id="svgHeading" x="0" y="72" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="21" font-weight="600" fill="var(--svg-text)">${escapeHtml(tTitle)}</text>
    <text id="svgBody1" x="0" y="96" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12.5" fill="var(--svg-muted)">${escapeHtml(tBody1)}</text>
    <text id="svgBody2" x="0" y="114" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12.5" fill="var(--svg-muted)">${escapeHtml(tBody2)}</text>
    <text x="0" y="136" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11.5" fill="var(--svg-faint)">NET::ERR_CERT_AUTHORITY_INVALID</text>
    <rect x="-4" y="150" width="${tBtnLabelW + 8}" height="38" rx="9" fill="var(--svg-hl-bg)" stroke="#ef4444" stroke-width="2" stroke-dasharray="4 2"/>
    <rect id="svgAdvRect" x="0" y="154" width="${tBtnLabelW}" height="30" rx="15" fill="var(--svg-bg)" stroke="var(--svg-btn-border)" stroke-width="1"/>
    <text id="svgAdvText" x="${tBtnLabelW / 2}" y="173.5" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" font-weight="500" fill="var(--svg-blue)">${escapeHtml(tHide)}</text>
    <circle cx="-16" cy="169" r="11" fill="#ef4444"/>
    <text x="-16" y="173.5" text-anchor="middle" font-family="-apple-system, sans-serif" font-size="12" font-weight="700" fill="#ffffff">1</text>
    <rect x="334" y="154" width="124" height="30" rx="15" fill="#1a73e8"/>
    <text id="svgBackText" x="396" y="173.5" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" font-weight="500" fill="#ffffff">${escapeHtml(tBack)}</text>
    <line x1="0" y1="201" x2="458" y2="201" stroke="var(--svg-border)" stroke-width="1"/>
    <text id="svgExplain1" x="0" y="220" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="11.5" fill="var(--svg-muted)">${escapeHtml(tExplain1)}</text>
    <text id="svgExplain2" x="0" y="236" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="11.5" fill="var(--svg-muted)">${escapeHtml(tExplain2)}</text>
    <rect id="svgProceedHl" x="-4" y="246" width="${tProceedW}" height="34" rx="8" fill="var(--svg-hl-bg)" stroke="#ef4444" stroke-width="2" stroke-dasharray="4 2"/>
    <text id="svgProceedText" x="4" y="267.5" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12.5" font-weight="600" text-decoration="underline" fill="var(--svg-blue)">${escapeHtml(tProceed)}</text>
    <circle cx="-16" cy="263" r="11" fill="#ef4444"/>
    <text x="-16" y="267.5" text-anchor="middle" font-family="-apple-system, sans-serif" font-size="12" font-weight="700" fill="#ffffff">2</text>
  </g>
</svg>`;
}

export function renderLocalCaSetupHtml(opts: LocalCaSetupPageOptions): string {
  const brandName = (opts.brandName ?? "AnyScreenDive").trim() || "AnyScreenDive";
  const certFileName = sanitizeCertFileName(opts.certFileName);
  const host = opts.host.trim();
  const port = opts.port;
  const hostPort = `${host}:${port}`;
  const httpOrigin = `http://${hostPort}`;
  const httpsOrigin = `https://${hostPort}`;
  const httpsUrl = `${httpsOrigin}/`;
  const lang = resolveInitialLang(opts);
  const isZh = lang === "zh-CN";
  const fp = normalizeFingerprint(opts.caFingerprintSha256);
  const commands = {
    macos: `curl -fsSL ${httpOrigin}/tls/trust.sh | bash`,
    linux: `curl -fsSL ${httpOrigin}/tls/trust.sh | bash`,
    windows: `irm ${httpOrigin}/tls/trust.ps1 | iex`,
  };

  const clientData = safeJsonForScript({
    host,
    port,
    httpOrigin,
    httpsOrigin,
    httpsUrl,
    certFileName,
    brandName,
    initialLang: lang,
    fpDisplay: fp.display,
    commands,
  });

  const t = isZh
    ? {
        title: `${brandName} · 安全连接`,
        heading: `连接到 ${brandName}`,
        tabTrust: "信任证书",
        tabDirect: "直接打开",
        trustIntro: "复制下面命令到终端运行一次，以后打开不再弹安全警告：",
        copyCmd: "复制命令",
        enterBtn: "我已运行，进入工作台 →",
        manualSummary: "手动下载证书或查看指纹",
        downloadBtn: `下载根证书 (${certFileName})`,
        fpLabel: "SHA-256 指纹",
        copyBtn: "复制",
        directIntro: "不想装证书？点下面按钮后，按图示点两下就能直接用：",
        openBtn: "直接进入工作台 →",
        step1Label: "点「高级」",
        step2Label: `点「继续前往 ${host}（不安全）」`,
        langToggle: "EN",
      }
    : {
        title: `${brandName} · HTTPS Setup`,
        heading: `Connect to ${brandName}`,
        tabTrust: "Trust Certificate",
        tabDirect: "Open Directly",
        trustIntro: "Run this once in your terminal so your browser stops showing warnings:",
        copyCmd: "Copy Command",
        enterBtn: "I've run it — Open Workbench →",
        manualSummary: "Manual download or fingerprint",
        downloadBtn: `Download CA (${certFileName})`,
        fpLabel: "SHA-256 Fingerprint",
        copyBtn: "Copy",
        directIntro: "Skip installing a certificate — click below, then follow these two steps:",
        openBtn: "Open Workbench →",
        step1Label: "Click Advanced",
        step2Label: `Click Proceed to ${host} (unsafe)`,
        langToggle: "中文",
      };

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(t.title)}</title>
<script>if(/[?&]from=root(?:&|$)/.test(location.search)&&!/[?&]stay=1(?:&|$)/.test(location.search))document.documentElement.classList.add("is-probing");</script>
<style>
:root {
  color-scheme: light dark;
  --bg: #f5f5f7;
  --card: rgba(255, 255, 255, 0.9);
  --subtle: rgba(118, 118, 128, 0.09);
  --border: rgba(60, 60, 67, 0.13);
  --text: #1d1d1f;
  --muted: #5e5e66;
  --faint: #86868b;
  --accent: #0071e3;
  --accent-hover: #0077ed;
  --green: #248a3d;
  --amber: #9a6700;
  --amber-bg: rgba(245, 158, 11, 0.12);
  --shadow: 0 18px 48px rgba(0, 0, 0, 0.07), 0 2px 8px rgba(0, 0, 0, 0.03);
  --spec: rgba(255, 255, 255, 0.92);
  --svg-bg: #ffffff;
  --svg-bar: #f1f3f4;
  --svg-url-bg: #e8eaed;
  --svg-border: #dadce0;
  --svg-text: #202124;
  --svg-muted: #5f6368;
  --svg-faint: #80868b;
  --svg-err: #c5221f;
  --svg-blue: #1a73e8;
  --svg-btn-border: #dadce0;
  --svg-tri-fill: #fce8e6;
  --svg-tri-stroke: #c5221f;
  --svg-tri-fg: #c5221f;
  --svg-hl-bg: rgba(239, 68, 68, 0.07);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f0f12;
    --card: rgba(28, 28, 32, 0.9);
    --subtle: rgba(142, 142, 147, 0.17);
    --border: rgba(235, 235, 245, 0.14);
    --text: #f5f5f7;
    --muted: #aeaeb2;
    --faint: #7e7e86;
    --accent: #0a84ff;
    --accent-hover: #2997ff;
    --green: #30d158;
    --amber: #ffd60a;
    --amber-bg: rgba(255, 214, 10, 0.12);
    --shadow: 0 24px 64px rgba(0, 0, 0, 0.52);
    --spec: rgba(255, 255, 255, 0.1);
    --svg-bg: #202124;
    --svg-bar: #292a2d;
    --svg-url-bg: #35363a;
    --svg-border: #3c4043;
    --svg-text: #e8eaed;
    --svg-muted: #9aa0a6;
    --svg-faint: #80868b;
    --svg-err: #f28b82;
    --svg-blue: #8ab4f8;
    --svg-btn-border: #5f6368;
    --svg-tri-fill: #3c2626;
    --svg-tri-stroke: #f28b82;
    --svg-tri-fg: #f28b82;
    --svg-hl-bg: rgba(239, 68, 68, 0.12);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif; -webkit-font-smoothing: antialiased; }
body { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 28px 18px 40px; }
.topbar { width: 100%; max-width: 660px; display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; transition: opacity 0.16s ease; }
.brand { display: flex; align-items: center; gap: 9px; font-weight: 600; font-size: 14px; letter-spacing: -0.01em; }
.logo { width: 26px; height: 26px; border-radius: 7px; background: linear-gradient(145deg, #1d1d1f, #3a3a42); display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 2px 6px rgba(0,0,0,0.16); }
.lang-btn { appearance: none; border: 0.75px solid var(--border); background: var(--card); color: var(--text); border-radius: 999px; padding: 5px 12px; font-size: 12px; font-weight: 500; cursor: pointer; }
.lang-btn:active { transform: scale(0.97); }
.card { width: 100%; max-width: 660px; background: var(--card); backdrop-filter: blur(22px) saturate(180%); border: 0.75px solid var(--border); border-radius: 20px; padding: 26px; box-shadow: inset 0 0.5px 0 var(--spec), var(--shadow); transition: opacity 0.16s ease; }
html.is-probing .topbar, html.is-probing .card { opacity: 0; pointer-events: none; }
.head-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
h1 { margin: 0; font-size: 21px; line-height: 1.25; font-weight: 650; letter-spacing: -0.025em; }
.host-pill { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); background: var(--subtle); padding: 4px 10px; border-radius: 999px; }
.tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: var(--subtle); padding: 4px; border-radius: 12px; margin-bottom: 22px; }
.tab { appearance: none; border: 0; background: transparent; color: var(--muted); font-size: 13.5px; font-weight: 550; padding: 8px 12px; border-radius: 9px; cursor: pointer; transition: background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease; }
.tab.active { background: var(--svg-bg); color: var(--text); box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
.panel { display: none; flex-direction: column; gap: 16px; }
.panel.active { display: flex; }
.os-row { display: inline-flex; gap: 4px; background: var(--subtle); padding: 3px; border-radius: 9px; width: fit-content; }
.os-btn { appearance: none; border: 0; background: transparent; color: var(--muted); font-size: 12.5px; font-weight: 550; padding: 5px 14px; border-radius: 7px; cursor: pointer; }
.os-btn.active { background: var(--svg-bg); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
.cmd-block { display: flex; flex-direction: column; gap: 8px; }
.cmd-bar { display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 14px; border-radius: 13px; background: var(--subtle); border: 0.75px solid var(--border); }
.cmd-bar code { flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; line-height: 1.4; color: var(--text); white-space: nowrap; overflow-x: auto; user-select: all; }
.copy-primary { appearance: none; flex: 0 0 auto; border: 0; background: var(--accent); color: #fff; font-size: 13px; font-weight: 600; padding: 9px 15px; border-radius: 9px; cursor: pointer; transition: background 0.15s ease, transform 0.12s ease; }
.copy-primary:hover { background: var(--accent-hover); }
.copy-primary:active { transform: scale(0.97); }
.copy-primary.ok { background: var(--green); }
.copy-primary.err { background: var(--svg-err); }
.cmd-hint { margin: 0; font-size: 12.5px; color: var(--muted); }
.enter-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; width: 100%; border: 0.75px solid var(--border); text-decoration: none; background: var(--svg-bg); color: var(--text); font-size: 14px; font-weight: 600; padding: 11px 18px; border-radius: 12px; cursor: pointer; transition: transform 0.12s ease, border-color 0.15s ease; }
.enter-btn:hover { border-color: var(--accent); }
.enter-btn:active { transform: scale(0.98); }
.enter-btn.is-primary { background: var(--accent); border-color: transparent; color: #fff; }
.enter-btn.is-primary:hover { background: var(--accent-hover); }
.enter-btn:disabled { opacity: 0.65; cursor: wait; }
.status-msg { font-size: 12.5px; line-height: 1.5; padding: 9px 12px; border-radius: 10px; background: var(--amber-bg); color: var(--amber); display: none; }
.status-msg.show { display: block; }
.status-msg.ok { background: rgba(48, 209, 88, 0.14); color: var(--green); }
details.manual { border-top: 0.5px solid var(--border); padding-top: 12px; }
details.manual summary { cursor: pointer; font-size: 12px; color: var(--faint); list-style: none; display: inline-flex; align-items: center; gap: 6px; user-select: none; }
details.manual summary::-webkit-details-marker { display: none; }
details.manual summary::before { content: "▸"; font-size: 10px; transition: transform 0.15s ease; }
details.manual[open] summary::before { transform: rotate(90deg); }
details.manual summary:hover { color: var(--text); }
.manual-body { margin-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.manual-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.dl-link { font-size: 12.5px; font-weight: 550; color: var(--accent); text-decoration: none; }
.dl-link:hover { text-decoration: underline; }
.fp-box { background: var(--subtle); border: 0.75px solid var(--border); border-radius: 10px; padding: 9px 12px; display: flex; flex-direction: column; gap: 6px; }
.fp-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: var(--muted); }
.fp-box code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; user-select: all; }
.copy-mini { appearance: none; border: 0.75px solid var(--border); background: var(--svg-bg); color: var(--text); border-radius: 6px; padding: 2px 9px; font-size: 11px; cursor: pointer; }
.copy-mini.ok { color: var(--green); border-color: var(--green); }
.copy-mini.err { color: var(--svg-err); border-color: var(--svg-err); }
.svg-wrap { border-radius: 12px; overflow: hidden; }
.svg-wrap svg { display: block; width: 100%; height: auto; }
.steps { display: flex; flex-wrap: wrap; gap: 10px 18px; font-size: 12.5px; color: var(--muted); }
.step { display: inline-flex; align-items: center; gap: 7px; }
.dot { width: 19px; height: 19px; border-radius: 999px; background: #ef4444; color: #fff; font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.foot { margin-top: 12px; font-size: 12px; color: var(--faint); text-align: center; }
@media (max-width: 520px) {
  .card { padding: 20px 16px; border-radius: 16px; }
  .cmd-bar { flex-direction: column; align-items: stretch; padding: 10px; }
  .cmd-bar code { white-space: pre-wrap; word-break: break-all; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>
</head>
<body>
<div class="topbar">
  <div class="brand">
    <span class="logo" aria-hidden="true">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M5 6.5L19 11L12.5 13L10 19.5L5 6.5Z" fill="#38bdf8"/></svg>
    </span>
    <span>${escapeHtml(brandName)}</span>
  </div>
  <button type="button" class="lang-btn" id="langBtn">${escapeHtml(t.langToggle)}</button>
</div>
<main class="card">
  <div class="head-row">
    <h1 id="pageHeading">${escapeHtml(t.heading)}</h1>
    <span class="host-pill">${escapeHtml(hostPort)}</span>
  </div>

  <div class="tabs" role="tablist">
    <button type="button" class="tab active" role="tab" aria-selected="true" data-tab="trust" id="tabTrust">${escapeHtml(t.tabTrust)}</button>
    <button type="button" class="tab" role="tab" aria-selected="false" data-tab="direct" id="tabDirect">${escapeHtml(t.tabDirect)}</button>
  </div>

  <section class="panel active" id="panelTrust" role="tabpanel">
    <div class="os-row" role="group" aria-label="Operating system">
      <button type="button" class="os-btn" data-os="macos">macOS</button>
      <button type="button" class="os-btn" data-os="windows">Windows</button>
      <button type="button" class="os-btn" data-os="linux">Linux</button>
    </div>

    <div class="cmd-block">
      <p class="cmd-hint" id="trustIntro">${escapeHtml(t.trustIntro)}</p>
      <div class="cmd-bar">
        <code id="cmdCode">${escapeHtml(commands.macos)}</code>
        <button type="button" class="copy-primary" id="copyCmdBtn">${escapeHtml(t.copyCmd)}</button>
      </div>
    </div>

    <button type="button" class="enter-btn" id="checkBtn">${escapeHtml(t.enterBtn)}</button>
    <div class="status-msg" id="probeStatus" role="status"></div>

    <details class="manual">
      <summary id="manualSummary">${escapeHtml(t.manualSummary)}</summary>
      <div class="manual-body">
        <div class="manual-row">
          <a class="dl-link" id="downloadBtn" href="/tls/ca.crt" download="${escapeHtml(certFileName)}">↓ ${escapeHtml(t.downloadBtn)}</a>
        </div>
        ${fp.display ? `<div class="fp-box">
          <div class="fp-head">
            <span id="fpLabel">${escapeHtml(t.fpLabel)}</span>
            <button type="button" class="copy-mini" id="copyFpBtn">${escapeHtml(t.copyBtn)}</button>
          </div>
          <code id="fpCode">${escapeHtml(fp.display)}</code>
        </div>` : ""}
      </div>
    </details>
  </section>

  <section class="panel" id="panelDirect" role="tabpanel">
    <p class="cmd-hint" id="directIntro">${escapeHtml(t.directIntro)}</p>
    <div class="svg-wrap">${renderChromeWarningSvg(host, port, lang)}</div>
    <div class="steps">
      <span class="step"><span class="dot">1</span><span id="step1Label">${escapeHtml(t.step1Label)}</span></span>
      <span class="step"><span class="dot">2</span><span id="step2Label">${escapeHtml(t.step2Label)}</span></span>
    </div>
    <a class="enter-btn is-primary" id="openBtn" href="${escapeHtml(httpsUrl)}?cert=bypass">${escapeHtml(t.openBtn)}</a>
  </section>
</main>
<script>
(() => {
  const DATA = ${clientData};
  const COPY = {
    "zh-CN": {
      title: DATA.brandName + " · 安全连接",
      heading: "连接到 " + DATA.brandName,
      tabTrust: "信任证书",
      tabDirect: "直接打开",
      trustIntro: "复制下面命令到终端运行一次，以后打开不再弹安全警告：",
      copyCmd: "复制命令",
      copied: "已复制",
      copyFailed: "复制失败，请按 Ctrl/Cmd+C",
      enterBtn: "我已运行，进入工作台 →",
      enterReadyBtn: "进入工作台 →",
      checking: "正在检测 HTTPS…",
      probeOk: "已信任，正在进入…",
      probeFail: "浏览器尚未生效。请确认命令执行成功（必要时重启浏览器），或切到「直接打开」。",
      manualSummary: "手动下载证书或查看指纹",
      downloadBtn: "↓ 下载根证书 (" + DATA.certFileName + ")",
      fpLabel: "SHA-256 指纹",
      copyBtn: "复制",
      directIntro: "不想装证书？点下面按钮后，按图示点两下就能直接用：",
      openBtn: "直接进入工作台 →",
      step1Label: "点「高级」",
      step2Label: "点「继续前往 " + DATA.host + "（不安全）」",
      langToggle: "EN",
      notSecure: "不安全",
      svgTitle: "您的连接不是私密连接",
      svgBody1: "攻击者可能会试图从 " + DATA.host + " 窃取您的信息",
      svgBody2: "（例如：密码、通讯内容或信用卡信息）。",
      svgHide: "高级 / 隐藏详情",
      svgBack: "返回安全连接",
      svgExplain1: "此服务器无法证明它是 " + DATA.host + "；您计算机的操作系统",
      svgExplain2: "不信任它的安全证书。这可能是配置问题或本地签发证书。",
      svgProceed: "继续前往 " + DATA.host + "（不安全）"
    },
    "en": {
      title: DATA.brandName + " · HTTPS Setup",
      heading: "Connect to " + DATA.brandName,
      tabTrust: "Trust Certificate",
      tabDirect: "Open Directly",
      trustIntro: "Run this once in your terminal so your browser stops showing warnings:",
      copyCmd: "Copy Command",
      copied: "Copied",
      copyFailed: "Copy failed — press Ctrl/Cmd+C",
      enterBtn: "I've run it — Open Workbench →",
      enterReadyBtn: "Open Workbench →",
      checking: "Checking HTTPS…",
      probeOk: "Trusted. Redirecting…",
      probeFail: "Not trusted yet. Finish running the command (restart browser if needed) or use Open Directly.",
      manualSummary: "Manual download or fingerprint",
      downloadBtn: "↓ Download CA (" + DATA.certFileName + ")",
      fpLabel: "SHA-256 Fingerprint",
      copyBtn: "Copy",
      directIntro: "Skip installing a certificate — click below, then follow these two steps:",
      openBtn: "Open Workbench →",
      step1Label: "Click Advanced",
      step2Label: "Click Proceed to " + DATA.host + " (unsafe)",
      langToggle: "中文",
      notSecure: "Not secure",
      svgTitle: "Your connection is not private",
      svgBody1: "Attackers might be trying to steal your information from " + DATA.host,
      svgBody2: "(for example, passwords, messages, or credit cards).",
      svgHide: "Advanced / Hide",
      svgBack: "Back to safety",
      svgExplain1: "This server could not prove that it is " + DATA.host + ";",
      svgExplain2: "its security certificate is not trusted by your operating system.",
      svgProceed: "Proceed to " + DATA.host + " (unsafe)"
    }
  };

  const qs = new URLSearchParams(window.location.search);
  const autoRedirect = qs.get("from") === "root" && qs.get("stay") !== "1";
  const urlLang = qs.get("lang");
  let lang = urlLang === "zh-CN" || urlLang === "en"
    ? urlLang
    : (navigator.language && navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : DATA.initialLang);
  let enterReady = false;

  const ua = (navigator.userAgent || "").toLowerCase();
  let os = ua.includes("win") ? "windows" : (ua.includes("linux") ? "linux" : "macos");
  const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };

  const applyLang = () => {
    const c = COPY[lang];
    document.documentElement.lang = lang;
    document.title = c.title;
    setText("langBtn", c.langToggle);
    setText("pageHeading", c.heading);
    setText("tabTrust", c.tabTrust);
    setText("tabDirect", c.tabDirect);
    setText("trustIntro", c.trustIntro);
    setText("copyCmdBtn", c.copyCmd);
    setText("checkBtn", enterReady ? c.enterReadyBtn : c.enterBtn);
    setText("manualSummary", c.manualSummary);
    setText("downloadBtn", c.downloadBtn);
    setText("fpLabel", c.fpLabel);
    setText("copyFpBtn", c.copyBtn);
    setText("directIntro", c.directIntro);
    setText("openBtn", c.openBtn);
    setText("step1Label", c.step1Label);
    setText("step2Label", c.step2Label);
    setText("svgAddrLabel", c.notSecure);
    setText("svgHeading", c.svgTitle);
    setText("svgBody1", c.svgBody1);
    setText("svgBody2", c.svgBody2);
    setText("svgAdvText", c.svgHide);
    setText("svgBackText", c.svgBack);
    setText("svgExplain1", c.svgExplain1);
    setText("svgExplain2", c.svgExplain2);
    setText("svgProceedText", c.svgProceed);
    const hl = document.getElementById("svgProceedHl");
    if (hl) hl.setAttribute("width", String(Math.min(390, Math.max(198, c.svgProceed.length * 8.6 + 26))));
  };

  const applyOs = () => {
    document.querySelectorAll(".os-btn").forEach((b) => b.classList.toggle("active", b.dataset.os === os));
    setText("cmdCode", DATA.commands[os] || DATA.commands.macos);
  };

  const copyTimers = new WeakMap();
  const selectSource = (el) => {
    if (!el || typeof window.getSelection !== "function" || typeof document.createRange !== "function") return;
    try { const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); if (s) { s.removeAllRanges(); s.addRange(r); } } catch {}
  };
  const copyText = async (text, btn, labelKey, sourceEl) => {
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function" && window.isSecureContext !== false) {
      try { await navigator.clipboard.writeText(text); ok = true; } catch {}
    }
    if (!ok) {
      const ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none";
      try {
        document.body.appendChild(ta); ta.select();
        if (typeof ta.setSelectionRange === "function") ta.setSelectionRange(0, ta.value.length);
        ok = typeof document.execCommand === "function" && document.execCommand("copy") === true;
      } catch { ok = false; } finally { ta.remove(); }
    }
    const prevTimer = copyTimers.get(btn); if (prevTimer) clearTimeout(prevTimer);
    if (ok) {
      btn.textContent = COPY[lang].copied; btn.classList.remove("err"); btn.classList.add("ok");
    } else {
      selectSource(sourceEl); btn.textContent = COPY[lang].copyFailed; btn.classList.remove("ok"); btn.classList.add("err");
    }
    copyTimers.set(btn, setTimeout(() => { btn.textContent = COPY[lang][labelKey]; btn.classList.remove("ok", "err"); copyTimers.delete(btn); }, ok ? 1400 : 2600));
  };

  const probeHttps = async (manual, redirectOnOk) => {
    const statusEl = document.getElementById("probeStatus");
    const checkBtn = document.getElementById("checkBtn");
    if (manual && statusEl && checkBtn) {
      checkBtn.disabled = true;
      checkBtn.textContent = COPY[lang].checking;
      statusEl.className = "status-msg";
      statusEl.textContent = "";
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    try {
      await fetch(DATA.httpsOrigin + "/api/v1/health", { mode: "no-cors", cache: "no-store", signal: ctrl.signal });
      if (redirectOnOk) {
        if (statusEl) {
          statusEl.textContent = COPY[lang].probeOk;
          statusEl.className = "status-msg show ok";
        }
        window.location.replace(manual ? DATA.httpsUrl + "?cert=trusted" : DATA.httpsUrl);
      } else {
        enterReady = true;
        if (checkBtn) checkBtn.textContent = COPY[lang].enterReadyBtn;
      }
      return true;
    } catch {
      if (manual && statusEl) {
        statusEl.textContent = COPY[lang].probeFail;
        statusEl.className = "status-msg show";
      }
      return false;
    } finally {
      clearTimeout(timer);
      if (manual && checkBtn) {
        checkBtn.disabled = false;
        checkBtn.textContent = enterReady ? COPY[lang].enterReadyBtn : COPY[lang].enterBtn;
      }
    }
  };

  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      document.querySelectorAll(".tab").forEach((t) => {
        const active = t.dataset.tab === target;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.getElementById("panelTrust").classList.toggle("active", target === "trust");
      document.getElementById("panelDirect").classList.toggle("active", target === "direct");
    });
  });

  document.querySelectorAll(".os-btn").forEach((btn) => {
    btn.addEventListener("click", () => { os = btn.dataset.os; applyOs(); });
  });

  document.getElementById("langBtn").addEventListener("click", () => {
    lang = lang === "zh-CN" ? "en" : "zh-CN";
    applyLang();
  });

  const copyCmdBtn = document.getElementById("copyCmdBtn");
  copyCmdBtn.addEventListener("click", () => void copyText(DATA.commands[os] || DATA.commands.macos, copyCmdBtn, "copyCmd", document.getElementById("cmdCode")));
  const copyFpBtn = document.getElementById("copyFpBtn");
  if (copyFpBtn) copyFpBtn.addEventListener("click", () => void copyText(DATA.fpDisplay, copyFpBtn, "copyBtn", document.getElementById("fpCode")));
  document.getElementById("checkBtn").addEventListener("click", () => void probeHttps(true, true));

  applyLang();
  applyOs();
  if (autoRedirect) {
    const revealTimer = setTimeout(() => document.documentElement.classList.remove("is-probing"), 150);
    void probeHttps(false, true).finally(() => {
      clearTimeout(revealTimer);
      document.documentElement.classList.remove("is-probing");
    });
  } else {
    void probeHttps(false, false);
  }
})();
</script>
</body>
</html>`;
}
