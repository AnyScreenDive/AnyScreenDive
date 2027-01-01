import { zValidator } from "@hono/zod-validator";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodTypeAny } from "zod";
import {
  CORE_ERROR_CODES,
  parseDeviceId,
  parsePluginId,
  type DeviceId,
  type PluginId,
} from "@anyscreendive/protocol";
import { OspHttpError } from "../plugins/types.ts";
import { errorMessage } from "../shared/utils.ts";

export class HttpRouteError extends Error {
  readonly status: ContentfulStatusCode;
  readonly errorCode: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: ContentfulStatusCode,
    errorCode: string,
    message: string,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
    this.extra = extra;
  }
}

export function jsonError(
  c: Context,
  status: ContentfulStatusCode,
  errorCode: string,
  error: string,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ ok: false, errorCode, error, ...(extra ?? {}) }, status);
}

export function parsePluginParam(c: Context, key = "pluginId"): PluginId {
  let raw: string;
  try {
    raw = decodeURIComponent(c.req.param(key) ?? "").trim();
  } catch {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid encoding for '${key}'`);
  }
  try {
    return parsePluginId(raw);
  } catch (err) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, errorMessage(err));
  }
}

export function parseDeviceParam(c: Context, key = "deviceId"): DeviceId {
  let raw: string;
  try {
    raw = decodeURIComponent(c.req.param(key) ?? "").trim();
  } catch {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid encoding for '${key}'`);
  }
  try {
    return parseDeviceId(raw);
  } catch (err) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, errorMessage(err));
  }
}

export function parseDecodedParam(c: Context, key: string): string {
  try {
    const val = decodeURIComponent(c.req.param(key) ?? "").trim();
    if (!val) throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Missing '${key}'`);
    return val;
  } catch (err) {
    if (err instanceof HttpRouteError) throw err;
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid encoding for '${key}'`);
  }
}

export const jsonValidator = <S extends ZodTypeAny>(schema: S) =>
  zValidator("json", schema, (res, c) => {
    if (!res.success) {
      return c.json(
        {
          ok: false,
          errorCode: CORE_ERROR_CODES.BAD_REQUEST,
          error: res.error.issues[0]?.message ?? "Invalid request body",
        },
        400,
      );
    }
  });

const installedErrorHandlers = new WeakSet<Hono>();

interface PluginErrorLike {
  readonly errorCode: string;
  readonly status?: number;
  readonly statusCode?: number;
  readonly message?: string;
  readonly outcomeUnknown?: boolean;
  readonly generation?: number;
  readonly fieldErrors?: Record<string, string>;
}

export interface StructuredPluginRouteError {
  readonly status: ContentfulStatusCode;
  readonly errorCode: string;
  readonly message: string;
  readonly extra: Record<string, unknown>;
}

function validErrorStatus(raw: number | undefined): ContentfulStatusCode | null {
  return raw !== undefined && Number.isInteger(raw) && raw >= 400 && raw <= 599
    ? (raw as ContentfulStatusCode)
    : null;
}

function asPluginErrorLike(err: unknown): PluginErrorLike | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as Record<string, unknown>;
  if (typeof rec.errorCode !== "string" || !rec.errorCode.trim()) return null;
  const status =
    typeof rec.status === "number"
      ? rec.status
      : typeof rec.statusCode === "number"
        ? rec.statusCode
        : undefined;
  const message =
    typeof rec.message === "string" && rec.message.trim()
      ? rec.message.trim()
      : err instanceof Error && err.message.trim()
        ? err.message.trim()
        : undefined;
  return {
    errorCode: rec.errorCode.trim(),
    status,
    message,
    outcomeUnknown: rec.outcomeUnknown === true,
    generation: typeof rec.generation === "number" ? rec.generation : undefined,
    fieldErrors:
      rec.fieldErrors && typeof rec.fieldErrors === "object" && !Array.isArray(rec.fieldErrors)
        ? (rec.fieldErrors as Record<string, string>)
        : undefined,
  };
}

/**
 * Normalizes structured plugin/driver errors (with or without an explicit HTTP status)
 * so route handlers preserve `errorCode` and readable diagnostic detail instead of
 * collapsing them into a bare `INTERNAL_ERROR`.
 */
export function toStructuredPluginError(
  err: unknown,
  fallbackStatus: ContentfulStatusCode = 502,
): StructuredPluginRouteError {
  if (err instanceof HttpRouteError) {
    return { status: err.status, errorCode: err.errorCode, message: err.message, extra: err.extra ?? {} };
  }
  const pluginErr =
    err instanceof OspHttpError
      ? {
          errorCode: err.errorCode,
          status: err.status,
          message: err.message,
          outcomeUnknown: err.outcomeUnknown,
          generation: err.generation,
          fieldErrors: err.fieldErrors,
        }
      : asPluginErrorLike(err);
  if (pluginErr) {
    const status = validErrorStatus(pluginErr.status) ?? fallbackStatus;
    const message =
      (typeof pluginErr.message === "string" && pluginErr.message.trim()) ||
      errorMessage(err).trim() ||
      pluginErr.errorCode;
    return {
      status,
      errorCode: pluginErr.errorCode,
      message,
      extra: {
        ...(pluginErr.outcomeUnknown ? { outcomeUnknown: true } : {}),
        ...(pluginErr.generation !== undefined ? { generation: pluginErr.generation } : {}),
        ...(pluginErr.fieldErrors ? { fieldErrors: pluginErr.fieldErrors } : {}),
      },
    };
  }
  const message = errorMessage(err).trim() || "Plugin error";
  return {
    status: fallbackStatus,
    errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
    message,
    extra: {},
  };
}

export function pluginErrorJson(
  c: Context,
  err: unknown,
  fallbackStatus: ContentfulStatusCode = 502,
): Response {
  const info = toStructuredPluginError(err, fallbackStatus);
  return jsonError(c, info.status, info.errorCode, info.message, {
    ...info.extra,
    message: info.message,
  });
}

export function installRouteErrorHandler(app: Hono): void {
  if (installedErrorHandlers.has(app)) return;
  installedErrorHandlers.add(app);
  app.onError((err, c) => {
    if (err instanceof HttpRouteError) {
      return jsonError(c, err.status, err.errorCode, err.message, err.extra);
    }
    if (err instanceof Error && err.name === "ZodError" && Array.isArray((err as { issues?: unknown }).issues)) {
      const issues = (err as unknown as { issues: Array<{ path: Array<string | number>; message: string }> }).issues;
      return jsonError(
        c,
        400,
        CORE_ERROR_CODES.BAD_REQUEST,
        issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; "),
      );
    }
    const pluginErr = err instanceof OspHttpError ? err : asPluginErrorLike(err);
    if (pluginErr) {
      const info = toStructuredPluginError(err, 502);
      return jsonError(c, info.status, info.errorCode, info.message, {
        ...info.extra,
        message: info.message,
      });
    }
    console.error(`[core] Unhandled error on ${c.req.method} ${c.req.path}:`, err);
    return jsonError(c, 500, CORE_ERROR_CODES.INTERNAL_ERROR, "Internal server error");
  });
}
