import os from "node:os";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  OspProfileImportInputSchema,
  OspUpdateProfileRequestSchema,
  type OspProfileImportInput,
} from "@anyscreendive/protocol";
import type { PluginRegistry } from "../plugins/registry.ts";
import { parseCookiesInputText } from "../services/chrome-cookie-profiles.ts";
import { isLoopbackHostname } from "../shared/utils.ts";
import { buildProfilePushCommands, type ProfilePushTicketStore } from "./profile-push.ts";
import { HttpRouteError, jsonError, parsePluginParam } from "./route-helpers.ts";
import { extractSetupHostAndPort } from "./setup-page.ts";

export const MAX_PROFILE_IMPORT_BYTES = 16 * 1024 * 1024;
export const PROFILE_PUSH_TICKET_HEADER = "x-profile-push-ticket";

const ImportProfilesBodySchema = z.object({
  sourceHost: z.string().max(160).optional(),
  profiles: z.array(OspProfileImportInputSchema).min(1).max(64).optional(),
  name: z.string().trim().max(120).optional(),
  rawText: z.string().optional(),
});

export interface PluginProfileRoutesDeps {
  readonly pluginRegistry: PluginRegistry;
  readonly ticketStore: ProfilePushTicketStore;
  isRemoteMode(): boolean;
  getTlsInfo(): { protocol: "http" | "https"; caPemSha256: string | null; port: number };
}

async function readBoundedJson(req: Request, maxBytes = MAX_PROFILE_IMPORT_BYTES): Promise<unknown> {
  const lenHeader = req.headers.get("content-length");
  if (lenHeader) {
    const parsed = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new HttpRouteError(413, CORE_ERROR_CODES.BAD_REQUEST, `Payload exceeds ${maxBytes} bytes limit`);
    }
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new HttpRouteError(413, CORE_ERROR_CODES.BAD_REQUEST, `Payload exceeds ${maxBytes} bytes limit`);
  }
  try {
    return JSON.parse(Buffer.from(buf).toString("utf8"));
  } catch {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid JSON body");
  }
}

function deriveProfileName(cookies: readonly Record<string, unknown>[]): string {
  for (const ck of cookies) {
    const dom = typeof ck.domain === "string" ? ck.domain.trim().replace(/^\./, "") : "";
    if (dom) return dom.slice(0, 80);
    if (typeof ck.url === "string") {
      try {
        const host = new URL(ck.url).hostname;
        if (host) return host.slice(0, 80);
      } catch {
        // Ignore malformed URL entries.
      }
    }
  }
  return `Imported ${new Date().toISOString().slice(0, 10)}`;
}

function toImportInputs(rawBody: unknown): { sourceHost: string; inputs: OspProfileImportInput[] } {
  const parsed = ImportProfilesBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid profile import payload");
  }
  const sourceHost = parsed.data.sourceHost?.trim() || "client";
  if (parsed.data.profiles && parsed.data.profiles.length > 0) {
    return {
      sourceHost,
      inputs: parsed.data.profiles.map((p) => ({
        ...p,
        sourceHost: p.sourceHost?.trim() || sourceHost,
      })),
    };
  }
  if (typeof parsed.data.rawText === "string" && parsed.data.rawText.trim()) {
    const detected = parseCookiesInputText(parsed.data.rawText);
    if (detected.format === "unknown" || detected.cookies.length === 0) {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Unable to parse cookies from provided text");
    }
    const cookieRecords = detected.cookies as unknown as Record<string, unknown>[];
    const name = parsed.data.name?.trim() || deriveProfileName(cookieRecords);
    return {
      sourceHost: "manual",
      inputs: [{ name, sourceHost: "manual", cookies: cookieRecords }],
    };
  }
  throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Provide profiles[] or rawText");
}

function extractRequestHostname(c: Context, fallbackPort: number): string {
  const hostHeader = c.req.header("host")?.trim();
  if (hostHeader) {
    if (!hostHeader.startsWith("[") && hostHeader.indexOf(":") !== hostHeader.lastIndexOf(":")) {
      return hostHeader;
    }
    return extractSetupHostAndPort(hostHeader, fallbackPort).host;
  }
  try {
    return new URL(c.req.url).hostname;
  } catch {
    return "";
  }
}

function getPeerRemoteAddress(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const raw = env?.incoming?.socket?.remoteAddress?.trim();
  return raw || null;
}

function assertPushTransportAllowed(c: Context, deps: PluginProfileRoutesDeps): Response | null {
  const tls = deps.getTlsInfo();
  if (tls.protocol === "https") return null;
  const host = extractRequestHostname(c, tls.port);
  const peer = getPeerRemoteAddress(c);
  const hostOk = Boolean(host) && isLoopbackHostname(host);
  const peerOk = !peer || isLoopbackHostname(peer.replace(/^::ffff:/i, ""));
  if (hostOk && peerOk) return null;
  return jsonError(
    c,
    403,
    "INSECURE_TRANSPORT",
    "Profile push endpoints require HTTPS on non-loopback hosts; plaintext HTTP is only allowed on loopback.",
  );
}

export function registerPluginProfileRoutes(app: Hono, deps: PluginProfileRoutesDeps): void {
  app.get("/api/v1/plugins/:pluginId/profiles", async (c) => {
    const pluginId = parsePluginParam(c);
    const res = await deps.pluginRegistry.listPluginProfiles(pluginId);
    return c.json({
      ok: true,
      hostLabel: os.hostname(),
      isRemote: deps.isRemoteMode(),
      profiles: res.profiles,
      ...(res.fieldOptions ? { fieldOptions: res.fieldOptions } : {}),
      ...(res.profileConfigSchema ? { profileConfigSchema: res.profileConfigSchema } : {}),
    });
  });

  app.post("/api/v1/plugins/:pluginId/profiles/import", async (c) => {
    const pluginId = parsePluginParam(c);
    const { sourceHost, inputs } = toImportInputs(await readBoundedJson(c.req.raw));
    const res = await deps.pluginRegistry.importPluginProfiles(pluginId, inputs);
    return c.json({ ...res, sourceHost });
  });

  app.patch("/api/v1/plugins/:pluginId/profiles/:profileId", async (c) => {
    const pluginId = parsePluginParam(c);
    const profileId = c.req.param("profileId");
    const parsed = OspUpdateProfileRequestSchema.safeParse(await readBoundedJson(c.req.raw, 256 * 1024));
    if (!parsed.success) {
      return jsonError(c, 400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid profile update payload");
    }
    const res = await deps.pluginRegistry.updatePluginProfile(pluginId, profileId, parsed.data);
    return c.json(res);
  });

  app.delete("/api/v1/plugins/:pluginId/profiles/:profileId", async (c) => {
    const pluginId = parsePluginParam(c);
    const profileId = c.req.param("profileId");
    await deps.pluginRegistry.deletePluginProfile(pluginId, profileId);
    return c.json({ ok: true });
  });

  app.post("/api/v1/plugins/:pluginId/profiles/push-ticket", (c) => {
    const denied = assertPushTransportAllowed(c, deps);
    if (denied) return denied;
    const pluginId = parsePluginParam(c);
    const issued = deps.ticketStore.issue(pluginId);
    const tls = deps.getTlsInfo();
    const { host, port } = extractSetupHostAndPort(c.req.header("host") ?? `127.0.0.1:${tls.port}`, tls.port);
    const commands = buildProfilePushCommands({
      host,
      port,
      protocol: tls.protocol,
      pluginId,
      caPemSha256: tls.caPemSha256,
      ticketId: issued.ticketId,
    });
    return c.json({
      ok: true,
      ticketId: issued.ticketId,
      pluginId,
      expiresAt: issued.expiresAt,
      commands,
    });
  });

  app.get("/api/v1/plugins/:pluginId/profiles/push-ticket/:ticketId", (c) => {
    const denied = assertPushTransportAllowed(c, deps);
    if (denied) return denied;
    const pluginId = parsePluginParam(c);
    const status = deps.ticketStore.getStatus(pluginId, c.req.param("ticketId"));
    return c.json({ ok: true, ...status });
  });

  app.post("/api/v1/plugins/:pluginId/profiles/push", async (c) => {
    const denied = assertPushTransportAllowed(c, deps);
    if (denied) return denied;
    const pluginId = parsePluginParam(c);
    const ticketHeader = c.req.header(PROFILE_PUSH_TICKET_HEADER)?.trim();
    const ticket = deps.ticketStore.claim(ticketHeader, pluginId);
    if (!ticket || !ticketHeader) {
      return jsonError(c, 401, CORE_ERROR_CODES.INVALID_TICKET, "Profile push ticket is missing, invalid, or expired.");
    }
    const { sourceHost, inputs } = toImportInputs(await readBoundedJson(c.req.raw));
    const res = await deps.pluginRegistry.importPluginProfiles(pluginId, inputs);
    deps.ticketStore.consume(ticketHeader, {
      profiles: res.profiles,
      importedCount: res.importedCount,
      skippedCount: res.skippedCount,
      sourceHost,
    });
    return c.json({ ...res, pluginId, sourceHost });
  });
}
