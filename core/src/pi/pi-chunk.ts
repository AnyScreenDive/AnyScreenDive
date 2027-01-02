/** Sole module permitted to statically import `@earendil-works/pi-coding-agent`. */

import { createRequire } from "node:module";
import path from "node:path";
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";

export type { ReadOperations } from "@earendil-works/pi-coding-agent";

export interface PiRuntime {
  readonly version: string;
  readonly createAgentSession: typeof PiCodingAgent.createAgentSession;
  readonly createAgentSessionRuntime: typeof PiCodingAgent.createAgentSessionRuntime;
  readonly createBashToolDefinition: typeof PiCodingAgent.createBashToolDefinition;
  readonly createReadToolDefinition: typeof PiCodingAgent.createReadToolDefinition;
  readonly defineTool: typeof PiCodingAgent.defineTool;
  readonly DefaultResourceLoader: typeof PiCodingAgent.DefaultResourceLoader;
  readonly loadSkillsFromDir: typeof PiCodingAgent.loadSkillsFromDir;
  readonly ModelRuntime: typeof PiCodingAgent.ModelRuntime;
  readonly parseSessionEntries: typeof PiCodingAgent.parseSessionEntries;
  readonly SessionManager: typeof PiCodingAgent.SessionManager;
  readonly SettingsManager: typeof PiCodingAgent.SettingsManager;
  readonly markRuntimeStreamFunction: (fn: unknown, modelRuntime: unknown) => unknown;
}

const piInternal = PiCodingAgent as unknown as {
  markRuntimeStreamFunction?: (fn: unknown, modelRuntime: unknown) => unknown;
};

let cachedRuntime: PiRuntime | null = null;

function readPiVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("@earendil-works/pi-coding-agent/package.json");
    const pkg = req(pkgPath) as { version?: string };
    return pkg.version || path.basename(path.dirname(pkgPath));
  } catch {
    return "bundled";
  }
}

export async function loadPiRuntime(): Promise<PiRuntime> {
  if (cachedRuntime) return cachedRuntime;
  cachedRuntime = {
    version: readPiVersion(),
    createAgentSession: PiCodingAgent.createAgentSession,
    createAgentSessionRuntime: PiCodingAgent.createAgentSessionRuntime,
    createBashToolDefinition: PiCodingAgent.createBashToolDefinition,
    createReadToolDefinition: PiCodingAgent.createReadToolDefinition,
    defineTool: PiCodingAgent.defineTool,
    DefaultResourceLoader: PiCodingAgent.DefaultResourceLoader,
    loadSkillsFromDir: PiCodingAgent.loadSkillsFromDir,
    ModelRuntime: PiCodingAgent.ModelRuntime,
    parseSessionEntries: PiCodingAgent.parseSessionEntries,
    SessionManager: PiCodingAgent.SessionManager,
    SettingsManager: PiCodingAgent.SettingsManager,
    markRuntimeStreamFunction:
      typeof piInternal.markRuntimeStreamFunction === "function"
        ? piInternal.markRuntimeStreamFunction
        : (fn) => fn,
  };
  return cachedRuntime;
}
