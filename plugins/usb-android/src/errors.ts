export class UsbAndroidPluginError extends Error {
  readonly errorCode: string;
  readonly status: number;
  readonly fieldErrors?: Record<string, string>;
  readonly generation?: number;
  readonly outcomeUnknown?: boolean;

  constructor(
    errorCode: string,
    message: string,
    opts: {
      status?: number;
      fieldErrors?: Record<string, string>;
      generation?: number;
      outcomeUnknown?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "UsbAndroidPluginError";
    this.errorCode = errorCode;
    this.status = opts.status ?? 500;
    this.fieldErrors = opts.fieldErrors;
    this.generation = opts.generation;
    this.outcomeUnknown = opts.outcomeUnknown;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

export function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function toUtcIsoSecond(ms: number = Date.now()): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
