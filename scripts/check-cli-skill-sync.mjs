#!/usr/bin/env node
// Verifies skills/anyscreendive/SKILL.md stays synced with core/src/cli/ commands and exit codes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "anyscreendive", "SKILL.md");
const CLI_DIR = path.join(REPO_ROOT, "core", "src", "cli");

const MAX_LINES = 160;
const MAX_BYTES = 9000;
const ALLOWED_FM_KEYS = new Set(["name", "description", "license", "allowed-tools", "metadata"]);
const REQUIRED_FAMILIES = ["devices", "task", "sessions", "plugins", "open", "status"];
const REQUIRED_MODES = ["interactive", "non_interactive"];
const REQUIRED_EXIT_CODES = ["0", "1", "2", "3"];

function extractInvocations(src) {
  const hits = [];
  let inFence = false;
  for (const [idx, raw] of src.replace(/\r\n?/g, "\n").split("\n").entries()) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence && /^(?:anyscreendive|asd)(?:\s|$)/.test(line)) {
      hits.push({ line: idx + 1, cmd: line });
      continue;
    }
    for (const m of raw.matchAll(/`([^`]+)`/g)) {
      const candidate = m[1].trim();
      if (/^(?:anyscreendive|asd)\s+/.test(candidate)) {
        hits.push({ line: idx + 1, cmd: candidate });
      }
    }
  }
  return hits;
}

function collectFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFiles(full));
    else if (ent.isFile() && /\.(ts|mts|js|mjs)$/.test(ent.name)) out.push(full);
  }
  return out.sort();
}

function extractCliContract(cliFiles) {
  const commands = new Set();
  const subcommands = new Map();
  const flags = new Set();

  for (const file of cliFiles) {
    const src = fs.readFileSync(file, "utf8");
    const baseFam = path.basename(file, path.extname(file));
    if (file.includes(`${path.sep}commands${path.sep}`) && baseFam !== "index") {
      commands.add(baseFam);
    }
    for (const m of src.matchAll(/\.command\(\s*["'`]([a-z0-9-]+)(?:\s[^"'`]*)?["'`]/gi)) {
      commands.add(m[1]);
      if (file.includes(`${path.sep}commands${path.sep}`) && baseFam !== "index") {
        if (!subcommands.has(baseFam)) subcommands.set(baseFam, new Set());
        subcommands.get(baseFam).add(m[1]);
      }
    }
    for (const m of src.matchAll(/\b(?:option|requiredOption)\(\s*["'`]([^"'`]+)["'`]/gi)) {
      for (const f of m[1].matchAll(/--[a-z0-9-]+/gi)) flags.add(f[0]);
    }
    for (const m of src.matchAll(/\bsub\s*===\s*["'`]([a-z0-9-]+)["'`]/gi)) {
      if (file.includes(`${path.sep}commands${path.sep}`) && baseFam !== "index") {
        if (!subcommands.has(baseFam)) subcommands.set(baseFam, new Set());
        subcommands.get(baseFam).add(m[1]);
      }
    }
    for (const m of src.matchAll(/case\s+["'`]([a-z0-9-]+)["'`]\s*:/gi)) {
      if (REQUIRED_FAMILIES.includes(m[1])) commands.add(m[1]);
    }
    for (const m of src.matchAll(/["'`](--[a-z0-9-]+)["'`]/gi)) {
      flags.add(m[1]);
    }
  }
  return { commands, subcommands, flags };
}

function checkSkill() {
  const errors = [];
  if (!fs.existsSync(SKILL_PATH)) {
    return { ok: false, errors: [`Missing ${path.relative(REPO_ROOT, SKILL_PATH)}`] };
  }

  const skillText = fs.readFileSync(SKILL_PATH, "utf8").replace(/\r\n?/g, "\n");
  const lines = skillText.split("\n").length - (skillText.endsWith("\n") ? 1 : 0);
  const bytes = Buffer.byteLength(skillText, "utf8");

  if (lines > MAX_LINES) errors.push(`SKILL.md has ${lines} lines (limit <= ${MAX_LINES})`);
  if (bytes > MAX_BYTES) errors.push(`SKILL.md is ${bytes} bytes (limit <= ${MAX_BYTES})`);

  const fm = skillText.match(/^---\n([\s\S]*?)\n---\n/);
  if (!fm) {
    errors.push("Missing YAML frontmatter in SKILL.md");
  } else {
    for (const m of fm[1].matchAll(/^([A-Za-z0-9_-]+):/gm)) {
      if (!ALLOWED_FM_KEYS.has(m[1])) errors.push(`Disallowed frontmatter key: ${m[1]}`);
    }
    if (!/^name:\s*anyscreendive$/m.test(fm[1])) {
      errors.push("Frontmatter must declare `name: anyscreendive`");
    }
  }

  for (const mode of REQUIRED_MODES) {
    if (!skillText.includes(mode)) errors.push(`SKILL.md must document interactionMode '${mode}'`);
  }
  for (const code of REQUIRED_EXIT_CODES) {
    if (!new RegExp(`\\\`${code}\\\``).test(skillText)) {
      errors.push(`SKILL.md must document exit code \`${code}\``);
    }
  }

  const invocations = extractInvocations(skillText);
  const seenFamilies = new Set();
  for (const { cmd } of invocations) {
    const tokens = (cmd.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).slice(1);
    if (tokens.length > 0 && !tokens[0].startsWith("-")) {
      seenFamilies.add(tokens[0]);
    }
  }
  for (const fam of REQUIRED_FAMILIES) {
    if (!seenFamilies.has(fam)) errors.push(`Missing required CLI command family in SKILL.md: ${fam}`);
  }

  const cliFiles = collectFiles(CLI_DIR);
  if (cliFiles.length === 0) {
    return {
      ok: errors.length === 0,
      errors,
      mode: "scaffold",
      lines,
      bytes,
      families: seenFamilies.size,
      invocations: invocations.length,
    };
  }

  const contract = extractCliContract(cliFiles);
  for (const fam of REQUIRED_FAMILIES) {
    if (!contract.commands.has(fam)) {
      errors.push(`CLI source under core/src/cli/ is missing required command family '${fam}'`);
    }
  }
  for (const { line, cmd } of invocations) {
    const tokens = (cmd.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).slice(1);
    if (tokens.length === 0) continue;
    const fam = tokens[0];
    if (!fam.startsWith("-") && contract.commands.size > 0 && !contract.commands.has(fam)) {
      errors.push(`L${line}: SKILL.md references unknown CLI command '${fam}'`);
    }
    const famSubs = contract.subcommands.get(fam);
    if (tokens.length > 1 && !tokens[1].startsWith("-") && famSubs && famSubs.size > 0 && !famSubs.has(tokens[1])) {
      errors.push(`L${line}: SKILL.md references unknown subcommand '${fam} ${tokens[1]}'`);
    }
    for (const tok of tokens) {
      if (tok.startsWith('"') || tok.startsWith("'")) continue;
      const clean = tok.replace(/^\[|\]$/g, "");
      if (!clean.startsWith("--")) continue;
      const flag = clean.includes("=") ? clean.slice(0, clean.indexOf("=")) : clean;
      if (contract.flags.size > 0 && !contract.flags.has(flag)) {
        errors.push(`L${line}: SKILL.md references unknown flag '${flag}' in '${cmd}'`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    mode: "verified",
    lines,
    bytes,
    families: seenFamilies.size,
    cliFiles: cliFiles.length,
    invocations: invocations.length,
  };
}

const res = checkSkill();
if (!res.ok) {
  for (const err of res.errors) console.error(`ERROR: ${err}`);
  process.exit(1);
}
if (res.mode === "scaffold") {
  console.log(
    `OK (scaffold mode: core/src/cli/ not present yet): skills/anyscreendive/SKILL.md valid (${res.lines} lines, ${res.bytes} B, ${res.families} CLI families, ${res.invocations} invocations).`,
  );
} else {
  console.log(
    `OK: skills/anyscreendive/SKILL.md synced with core/src/cli/ (${res.cliFiles} files, ${res.lines} lines, ${res.bytes} B, ${res.families} CLI families, ${res.invocations} invocations).`,
  );
}
