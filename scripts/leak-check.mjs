#!/usr/bin/env node
// Scans git metadata (author/committer emails & commit messages) and repository files
// for corporate domains, internal prefixes/trailers, private registries, private RFC1918 IPs,
// secrets/tokens, and non-public product names.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF_REL = "scripts/leak-check.mjs";
const SKIP_PREFIXES = ["skydive/upstream/"];
const SKIP_SEGMENTS = new Set(["node_modules", "dist", ".venv", ".venv312", "__pycache__", ".git", ".pytest_cache", ".ruff_cache"]);
const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz",
  ".mp4", ".mov", ".webm", ".wav", ".mp3", ".ogg",
  ".pdf", ".zip", ".gz", ".br", ".tar", ".tgz", ".jar", ".whl", ".so", ".dylib", ".dll", ".exe", ".wasm", ".ttf", ".woff", ".woff2",
]);

const j = (...parts) => parts.join("");

const CORP_DOMAINS = [
  j("byte", "dance"),
  j("tik", "tok", ".com"),
  j("fei", "shu", ".cn"),
  j("lark", "suite", ".com"),
  j("byted", ".org"),
  j("tou", "tiao", ".com"),
  j("sns", "sdk", ".com"),
  j("am", "emv", ".com"),
];

const PRIVATE_REGISTRIES = [
  j("bn", "pm", ".", "byted"),
  j("npm", ".", "byted"),
  j("pip", ".", "byted"),
  j("pypi", ".", "byted"),
  j("code", ".", "byted"),
  j("arti", "factory", "."),
];

const INTERNAL_PRODUCT_TERMS = [
  j("Mobile", "Dive"),
  j("mobile", "dive"),
  j("Sim", "Box"),
  j("sim", "-box"),
  j("Agent", "Plan"),
  j("llm", "box"),
  j("lynx", "_"),
  j("dou", "yin"),
  j("pay", "_password"),
  j("vphone", "_client"),
  j("Fei", "shu"),
  j("飞", "书"),
  j("抖", "音"),
  j("放", "心借"),
  j("零", "钱罐"),
  j("抖", "分期"),
  j("字", "节跳动"),
  j("字", "节内部"),
  j("字", "节系"),
  j("字", "节云"),
  j("字", "节仓"),
];

const INTERNAL_CI_TERMS = [
  j("by", "tedcli"),
  j("dou", "bao-seed"),
  j("co", "ze-2.2"),
  j("feed", "_cli"),
  j("agent", "-lynx"),
  j("lynx", "-sandbox"),
  j("gpt-6.1", "-sol"),
  j("gpt-6.2", "-astra"),
  j("qwen4-35b-a3b", "-skydive-q8"),
  j("e2e-", "insight"),
  j("e2e_", "insight"),
  j("gar", "fish"),
  j("tt", "net"),
  j("byte", "gecko"),
  j("cai", "jing"),
  j("fxg-", "boe"),
  j("fin", "growth"),
  j("fop-", "boe"),
  j("QIC", "账户"),
  j("BANK_", "CCB_CQ"),
  j("9288888", "22222222222"),
];
const INTERNAL_CI_RE = new RegExp(`(${INTERNAL_CI_TERMS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "i");
const INTERNAL_WORD_RE = new RegExp(`\\b(${j("buy", "in")})\\b`, "i");
const INTERNAL_ENV_RE = new RegExp(`\\b(${j("B", "OE")}|${j("P", "PE")})\\b`);
const INTERNAL_MODEL_RE = new RegExp(`\\b(${j("gpt-6", "\\.\\d+-(?:sol|astra)")})\\b`, "i");
const INTERNAL_TOOL_RE = new RegExp(`\\b(${j("switch_", "swimlane")})\\b`, "i");
const INTERNAL_CSS_ENV_RE = new RegExp(`(\\.is-(?:${j("b", "oe")}|${j("p", "pe")}))\\b`, "i");

const TRAILER_PREFIX_RE = new RegExp(`\\b${j("by", "ted")}-[a-z0-9][a-z0-9-]*`, "gi");
const AI_CONTRIB_RE = /\bAI-Contribution\b/i;
const HOST_CLUSTER_PATH_RE = /\/data00\/|file:\/\/\/(?:data00|home|Users|root|mnt)\/|\]\(file:\/\/\//i;
const LOCAL_USER_PATH_RE = /\/(?:home|Users)\/(?!(?:user|ubuntu|runner|node|dev|alice|bob|mv|very-long-username|example|test|admin|runneradmin)\b)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+\b|\/Users\/(?!(?:user|runner|dev|alice|bob|example|test)\b)[A-Za-z0-9._-]+\//;
const CLUSTER_HOST_RE = /\bn\d{2}-\d{3}-\d{3}\b/i;
const CORP_EMAIL_RE = new RegExp(`@(${CORP_DOMAINS.map((d) => d.replaceAll(".", "\\.")).join("|")})`, "i");
const CORP_DOMAIN_RE = new RegExp(`\\b(${CORP_DOMAINS.map((d) => d.replaceAll(".", "\\.")).join("|")})\\b`, "i");
const PRIVATE_REGISTRY_RE = new RegExp(`(${PRIVATE_REGISTRIES.map((d) => d.replaceAll(".", "\\.")).join("|")})`, "i");
const INTERNAL_TERM_RE = new RegExp(`(${INTERNAL_PRODUCT_TERMS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);

const SECRET_PATTERNS = [
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: "api-key-sk", re: /\bsk-[A-Za-z0-9_-]{32,}\b/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "private-key-pem", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |)?PRIVATE KEY-----/ },
];

const RFC1918_RE = /\b(10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2})\b/g;

// Narrow, exact file+IP allowlist for documentation examples only.
const DOC_EXAMPLE_IPS = new Map([
  ["docs/open-screen-protocol.md", new Set(["192.168.1.5"])],
]);

// Only leak-check.mjs itself is skipped; no allowlist needed for other scripts.
const POLICY_SELF_FILES = new Set([SELF_REL]);

function isValidIpv4(ip) {
  return ip.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function runGit(args) {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function runGitOptional(args) {
  try {
    return runGit(args);
  } catch {
    return null;
  }
}

function shouldSkipPath(relPath) {
  if (relPath === SELF_REL) return true;
  if (SKIP_PREFIXES.some((p) => relPath.startsWith(p))) return true;
  const parts = relPath.split("/");
  if (parts.some((p) => SKIP_SEGMENTS.has(p))) return true;
  if (BINARY_EXTS.has(path.extname(relPath).toLowerCase())) return true;
  return false;
}

function scanGitHistory(findings) {
  const head = runGitOptional(["rev-parse", "--verify", "HEAD"]);
  if (head === null) {
    findings.push("git: unable to resolve HEAD (repository history missing)");
    return 0;
  }

  const meta = runGit(["log", "--format=%H%x09%ae%x09%ce"]);
  let commits = 0;
  if (meta) {
    for (const line of meta.split("\n")) {
      if (!line.trim()) continue;
      commits += 1;
      const [sha, ae, ce] = line.split("\t");
      for (const email of [ae, ce]) {
        if (!email) continue;
        if (CORP_EMAIL_RE.test(email) || new RegExp(j("by", "ted"), "i").test(email)) {
          findings.push(`git:${sha.slice(0, 12)}: corporate/internal email '${email}'`);
        }
      }
    }
  }

  const msgs = runGit(["log", "--format=%x1e%H%x1f%B"]);
  if (msgs) {
    for (const rec of msgs.split("\x1e")) {
      if (!rec.trim()) continue;
      const sep = rec.indexOf("\x1f");
      if (sep < 0) continue;
      const sha = rec.slice(0, sep).trim();
      const body = rec.slice(sep + 1);
      if (AI_CONTRIB_RE.test(body)) {
        findings.push(`git:${sha.slice(0, 12)}: forbidden internal AI-Contribution trailer`);
      }
      if (TRAILER_PREFIX_RE.test(body)) {
        TRAILER_PREFIX_RE.lastIndex = 0;
        const m = body.match(TRAILER_PREFIX_RE);
        findings.push(`git:${sha.slice(0, 12)}: forbidden prefix '${m[0]}' in commit message`);
      }
      if (CORP_DOMAIN_RE.test(body)) {
        findings.push(`git:${sha.slice(0, 12)}: corporate domain in commit message`);
      }
      if (HOST_CLUSTER_PATH_RE.test(body) || CLUSTER_HOST_RE.test(body)) {
        findings.push(`git:${sha.slice(0, 12)}: local/internal host path or hostname in commit message`);
      }
    }
  }

  return commits;
}

function scanFiles(findings) {
  const trackedRaw = runGit(["ls-files", "-z"]);
  const untrackedRaw = runGit(["ls-files", "-z", "--others", "--exclude-standard"]);
  const tracked = trackedRaw.split("\0").filter(Boolean);
  const untracked = untrackedRaw.split("\0").filter(Boolean);
  const files = [...new Set([...tracked, ...untracked])].sort();
  if (files.length === 0) {
    findings.push("git: ls-files returned 0 files (failing closed)");
    return 0;
  }
  let scanned = 0;

  for (const relPath of files) {
    if (shouldSkipPath(relPath)) continue;
    const absPath = path.join(REPO_ROOT, relPath);
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) continue;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue; // binary content
    scanned += 1;

    const text = buf.toString("utf8");
    const lines = text.split("\n");
    const isPolicyFile = POLICY_SELF_FILES.has(relPath);
    const allowedIps = DOC_EXAMPLE_IPS.get(relPath);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const loc = `${relPath}:${i + 1}`;

      if (!isPolicyFile) {
        if (CORP_EMAIL_RE.test(line) || CORP_DOMAIN_RE.test(line)) {
          findings.push(`${loc}: corporate domain or email match`);
        }
        if (PRIVATE_REGISTRY_RE.test(line)) {
          findings.push(`${loc}: private registry reference`);
        }
        if (AI_CONTRIB_RE.test(line)) {
          findings.push(`${loc}: forbidden internal AI-Contribution trailer`);
        }
        TRAILER_PREFIX_RE.lastIndex = 0;
        const prefixHit = TRAILER_PREFIX_RE.exec(line);
        if (prefixHit) {
          findings.push(`${loc}: forbidden internal prefix '${prefixHit[0]}'`);
        }
        const termHit = INTERNAL_TERM_RE.exec(line);
        if (termHit) {
          findings.push(`${loc}: internal/non-public term '${termHit[0]}'`);
        }
        const ciHit = INTERNAL_CI_RE.exec(line);
        if (ciHit) {
          findings.push(`${loc}: internal/non-public term '${ciHit[1]}'`);
        }
        const wordHit = INTERNAL_WORD_RE.exec(line);
        if (wordHit) {
          findings.push(`${loc}: internal/non-public term '${wordHit[1]}'`);
        }
        const envHit = INTERNAL_ENV_RE.exec(line);
        if (envHit) {
          findings.push(`${loc}: internal environment term '${envHit[1]}'`);
        }
        const modelHit = INTERNAL_MODEL_RE.exec(line);
        if (modelHit) {
          findings.push(`${loc}: internal/non-public model ID '${modelHit[1]}'`);
        }
        const toolHit = INTERNAL_TOOL_RE.exec(line);
        if (toolHit) {
          findings.push(`${loc}: internal tool name '${toolHit[1]}'`);
        }
        const cssEnvHit = INTERNAL_CSS_ENV_RE.exec(line);
        if (cssEnvHit) {
          findings.push(`${loc}: internal environment CSS class '${cssEnvHit[1]}'`);
        }
        const hostPathHit = HOST_CLUSTER_PATH_RE.exec(line);
        if (hostPathHit) {
          findings.push(`${loc}: forbidden host/local absolute path or file:// link '${hostPathHit[0]}'`);
        }
        const localUserHit = LOCAL_USER_PATH_RE.exec(line);
        if (localUserHit) {
          findings.push(`${loc}: forbidden developer home path '${localUserHit[0]}'`);
        }
        const clusterHostHit = CLUSTER_HOST_RE.exec(line);
        if (clusterHostHit) {
          findings.push(`${loc}: internal cluster hostname '${clusterHostHit[0]}'`);
        }
      }

      for (const sec of SECRET_PATTERNS) {
        if (sec.re.test(line)) {
          findings.push(`${loc}: potential secret (${sec.name})`);
        }
      }

      RFC1918_RE.lastIndex = 0;
      let ipMatch;
      while ((ipMatch = RFC1918_RE.exec(line)) !== null) {
        const ip = ipMatch[1];
        if (!isValidIpv4(ip)) continue;
        if (allowedIps?.has(ip)) continue;
        findings.push(`${loc}: private RFC1918 IP '${ip}'`);
      }
    }
  }

  return scanned;
}

const findings = [];
const commits = scanGitHistory(findings);
const files = scanFiles(findings);

if (findings.length > 0) {
  for (const item of findings) {
    console.error(`LEAK: ${item}`);
  }
  console.error(`FAILED: ${findings.length} leak finding(s) across ${files} files and ${commits} commit(s).`);
  process.exit(1);
}

console.log(`OK: leak-check clean (${files} files scanned, ${commits} commit(s) checked).`);
