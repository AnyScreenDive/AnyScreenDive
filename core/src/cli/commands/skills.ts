import { parseArgs } from "node:util";
import { EXIT_ERROR, EXIT_USAGE, CliExitError, emitResult, type CliContext } from "../cli-io.ts";
import { syncSkillToAgentDirs } from "../skill-sync.ts";

export async function runSkillsCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "sync";
  const rest = args[0] ? args.slice(1) : [];

  if (sub === "sync") {
    const parsed = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: "boolean", default: false } },
    });
    const asJson = Boolean(parsed.values.json);
    const result = await syncSkillToAgentDirs();
    const ok = !result.missingSource;
    emitResult(ctx, asJson, { ok, ...result }, () => {
      if (result.missingSource) return "Skill source SKILL.md not found.";
      const lines = [
        `Skill sync: ${result.updated.length} updated, ${result.unchanged.length} unchanged`,
        ...result.updated.map((p) => `  updated: ${p}`),
        ...result.unchanged.map((p) => `  unchanged: ${p}`),
      ];
      return lines;
    });
    if (result.missingSource) {
      throw new CliExitError(EXIT_ERROR, "");
    }
    return;
  }

  throw new CliExitError(EXIT_USAGE, `Unknown skills subcommand '${sub}'. Expected: sync.`);
}
