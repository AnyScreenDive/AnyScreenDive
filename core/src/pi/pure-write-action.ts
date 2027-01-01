/**
 * Pure write-action semantics for OSP v1 tool specs.
 * `writeAction` explicitly distinguishes data/state mutation from navigation/launch actions;
 * absent `writeAction`, fall back to `!readOnly` for backward compatibility.
 */

export type WriteActionSpecLike = {
  readonly readOnly?: boolean;
  readonly writeAction?: boolean;
};

export function resolveToolWriteAction(spec: WriteActionSpecLike | null | undefined): boolean {
  if (!spec) return false;
  if (typeof spec.writeAction === "boolean") return spec.writeAction;
  return spec.readOnly !== true;
}

/** A write call counts as executed when it succeeded or its outcome is unknown (e.g. timeout). */
export function didToolWriteAction(
  response: { readonly ok?: boolean; readonly outcomeUnknown?: boolean } | null | undefined,
): boolean {
  return Boolean(response && (response.ok === true || response.outcomeUnknown === true));
}

export function isOutcomeUnknownError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      (err as { readonly outcomeUnknown?: unknown }).outcomeUnknown === true,
  );
}
