/** Pure discriminated-union `ask_user` state reducer for interactive and non-interactive modes. */

import { randomUUID } from "node:crypto";
import {
  AskUserKindSchema,
  AskUserResponseStatusSchema,
  CLI_EXIT_CODES,
  type AskUserKind,
  type AskUserRequest,
  type AskUserResponse,
  type InteractionMode,
} from "@anyscreendive/protocol";

export type { AskUserKind, AskUserRequest, AskUserResponse, InteractionMode };

export const ASK_USER_KINDS = Object.freeze(AskUserKindSchema.options);
export const ASK_USER_EXIT_CODE = CLI_EXIT_CODES.NEEDS_INPUT;
export const NEEDS_INPUT_TOOL_TEXT = "NEEDS_INPUT: waiting for caller via --session-id and --answer";

export type AskUserState =
  | { readonly phase: "idle"; readonly mode: InteractionMode }
  | { readonly phase: "awaiting_user"; readonly mode: "interactive"; readonly pendingQuestion: AskUserRequest }
  | {
      readonly phase: "needs_input";
      readonly mode: "non_interactive";
      readonly sessionId: string;
      readonly pendingQuestion: AskUserRequest;
      readonly exitCode: typeof CLI_EXIT_CODES.NEEDS_INPUT;
    }
  | { readonly phase: "answered"; readonly mode: InteractionMode; readonly response: AskUserResponse };

export type AskUserEvent =
  | { readonly type: "set_mode"; readonly mode: InteractionMode }
  | { readonly type: "reset_turn" }
  | { readonly type: "request"; readonly request: AskUserRequest; readonly sessionId: string }
  | { readonly type: "respond"; readonly response: AskUserResponse };

export type AskUserEffect =
  | { readonly type: "show_card"; readonly request: AskUserRequest }
  | {
      readonly type: "emit_needs_input";
      readonly payload: NeedsInputPayload;
    }
  | { readonly type: "dismiss_card"; readonly requestId: string };

export interface NeedsInputPayload {
  readonly type: "needs_input";
  readonly status: "needs_input";
  readonly exitCode: typeof CLI_EXIT_CODES.NEEDS_INPUT;
  readonly requestId: string;
  readonly sessionId: string;
  readonly pendingQuestion: AskUserRequest;
}

export interface AskUserRuntimeState {
  getState(): AskUserState;
  getInteractionMode(): InteractionMode;
  setInteractionMode(mode: unknown, fallback?: InteractionMode): InteractionMode;
  resetForTurn(): void;
  dispatch(event: AskUserEvent): AskUserEffect[];
  isNeedsInputTriggered(): boolean;
  getPendingQuestion(): AskUserRequest | null;
  onBeforeToolCall(): { block: true; reason: string; terminate: true } | undefined;
}

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function normalizeInteractionMode(
  raw: unknown,
  fallback: InteractionMode = "interactive",
): InteractionMode {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "non_interactive" || v === "non-interactive" || v === "noninteractive") {
    return "non_interactive";
  }
  return v === "interactive" ? "interactive" : fallback;
}

export function normalizeAskUserRequest(
  params: unknown,
  requestIdOverride = "",
): { ok: true; request: AskUserRequest } | { ok: false; error: string } {
  const src = asRec(params) ?? {};
  const title = nonEmpty(src.title);
  const prompt = nonEmpty(src.prompt);
  const kindParsed = AskUserKindSchema.safeParse(nonEmpty(src.kind)?.toLowerCase());
  if (!title || !prompt) {
    return { ok: false, error: "ask_user requires non-empty 'title' and 'prompt'" };
  }
  if (!kindParsed.success) {
    return { ok: false, error: `ask_user 'kind' must be one of: ${ASK_USER_KINDS.join(", ")}` };
  }

  const kind = kindParsed.data;
  const options = (Array.isArray(src.options) ? src.options : []).flatMap((item) => {
    const o = asRec(item);
    const id = nonEmpty(o?.id);
    const label = nonEmpty(o?.label);
    const description = nonEmpty(o?.description);
    return id && label ? [{ id, label, ...(description ? { description } : {}) }] : [];
  });
  const fields = (Array.isArray(src.fields) ? src.fields : []).flatMap((item) => {
    const f = asRec(item);
    const key = nonEmpty(f?.key);
    const label = nonEmpty(f?.label);
    if (!key || !label) return [];
    return [
      {
        key,
        label,
        maskInput: Boolean(f?.maskInput),
        ...(typeof f?.placeholder === "string" && f.placeholder ? { placeholder: f.placeholder } : {}),
        ...(typeof f?.defaultValue === "string" && f.defaultValue ? { defaultValue: f.defaultValue } : {}),
      },
    ];
  });

  if ((kind === "single_select" || kind === "multi_select") && !options.length) {
    return { ok: false, error: `ask_user kind="${kind}" requires options` };
  }
  if (kind === "form" && !fields.length) {
    return { ok: false, error: 'ask_user kind="form" requires fields' };
  }

  return {
    ok: true,
    request: {
      requestId: nonEmpty(requestIdOverride) || randomUUID(),
      title,
      prompt,
      kind,
      options,
      fields,
      allowSkip: Boolean(src.allowSkip),
    },
  };
}

export interface ResolveAskUserInput {
  readonly requestId: string;
  readonly answer?: string;
  readonly answers?: Record<string, unknown>;
  readonly selectedIds?: readonly string[];
  readonly cancelled?: boolean;
}

/**
 * Builds a structured `ask_user` response payload preserving multi-select `selectedIds` as an
 * array (never flattening it into `fieldValues.selectedIds`), while keeping a compatible `text`.
 */
export function buildAskUserResultPayload(input: ResolveAskUserInput): AskUserResponse {
  const status: AskUserResponse["status"] = input.cancelled ? "cancelled" : "submitted";
  if (input.cancelled) return { requestId: input.requestId, status };
  const rawSelected = Array.isArray(input.selectedIds)
    ? input.selectedIds
    : Array.isArray(input.answers?.selectedIds)
      ? (input.answers!.selectedIds as unknown[])
      : null;
  const selectedIds = rawSelected
    ? rawSelected.map((value) => String(value ?? "").trim()).filter(Boolean)
    : undefined;
  const answerText = typeof input.answer === "string" && input.answer.length > 0 ? input.answer : undefined;
  const text = answerText ?? (selectedIds && selectedIds.length > 0 ? selectedIds.join(", ") : undefined);
  const remainingAnswers = input.answers
    ? Object.fromEntries(
        Object.entries(input.answers)
          .filter(([key]) => key !== "selectedIds")
          .map(([key, value]) => [key, String(value ?? "")]),
      )
    : {};
  const fieldValues = Object.keys(remainingAnswers).length > 0 ? remainingAnswers : undefined;
  return {
    requestId: input.requestId,
    status,
    ...(selectedIds && selectedIds.length > 0 ? { selectedIds } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(fieldValues ? { fieldValues } : {}),
  };
}

export function normalizeAskUserResponse(
  requestId: string,
  response: { ok?: boolean; result?: unknown; error?: string } | null | undefined,
): { ok: boolean; response: AskUserResponse; error?: string } {
  if (!response?.ok) {
    return {
      ok: false,
      response: { requestId, status: "cancelled" },
      error: nonEmpty(response?.error) || "User cancelled input",
    };
  }
  const raw = asRec(response.result) ?? {};
  const parsed = AskUserResponseStatusSchema.safeParse(nonEmpty(raw.status)?.toLowerCase());
  const status = parsed.success ? parsed.data : "submitted";
  const rawFields = asRec(raw.fieldValues);
  return {
    ok: status !== "cancelled",
    response: {
      requestId: nonEmpty(raw.requestId) || requestId,
      status,
      ...(Array.isArray(raw.selectedIds) ? { selectedIds: raw.selectedIds.map(String) } : {}),
      ...(typeof raw.text === "string" ? { text: raw.text } : {}),
      ...(rawFields
        ? { fieldValues: Object.fromEntries(Object.entries(rawFields).map(([k, v]) => [k, String(v ?? "")])) }
        : {}),
    },
  };
}

export function reduceAskUserState(
  state: AskUserState,
  event: AskUserEvent,
): { nextState: AskUserState; effects: AskUserEffect[] } {
  switch (event.type) {
    case "set_mode":
      if (state.phase === "awaiting_user" && event.mode === "non_interactive") {
        return { nextState: { phase: "idle", mode: event.mode }, effects: [{ type: "dismiss_card", requestId: state.pendingQuestion.requestId }] };
      }
      return { nextState: { phase: "idle", mode: event.mode }, effects: [] };
    case "reset_turn":
      if (state.phase === "awaiting_user") {
        return {
          nextState: { phase: "idle", mode: state.mode },
          effects: [{ type: "dismiss_card", requestId: state.pendingQuestion.requestId }],
        };
      }
      return { nextState: { phase: "idle", mode: state.mode }, effects: [] };
    case "request":
      if (state.mode === "non_interactive") {
        const payload: NeedsInputPayload = {
          type: "needs_input",
          status: "needs_input",
          exitCode: ASK_USER_EXIT_CODE,
          requestId: event.request.requestId,
          sessionId: event.sessionId,
          pendingQuestion: event.request,
        };
        return {
          nextState: {
            phase: "needs_input",
            mode: "non_interactive",
            sessionId: event.sessionId,
            pendingQuestion: event.request,
            exitCode: ASK_USER_EXIT_CODE,
          },
          effects: [{ type: "emit_needs_input", payload }],
        };
      }
      return {
        nextState: {
          phase: "awaiting_user",
          mode: "interactive",
          pendingQuestion: event.request,
        },
        effects: [{ type: "show_card", request: event.request }],
      };
    case "respond":
      if (state.phase !== "awaiting_user" && state.phase !== "needs_input") {
        return { nextState: state, effects: [] };
      }
      if (event.response.requestId !== state.pendingQuestion.requestId) {
        return { nextState: state, effects: [] };
      }
      return {
        nextState: { phase: "answered", mode: state.mode, response: event.response },
        effects: [{ type: "dismiss_card", requestId: state.pendingQuestion.requestId }],
      };
  }
}

export function createAskUserRuntimeState(
  initialMode: unknown = "interactive",
  onPendingChange?: () => void,
): AskUserRuntimeState {
  let state: AskUserState = { phase: "idle", mode: normalizeInteractionMode(initialMode) };
  function pendingQuestion() {
    return state.phase === "awaiting_user" || state.phase === "needs_input" ? state.pendingQuestion : null;
  }
  function dispatch(event: AskUserEvent) {
    const previous = pendingQuestion();
    const result = reduceAskUserState(state, event);
    state = result.nextState;
    if (previous !== pendingQuestion()) onPendingChange?.();
    return result.effects;
  }

  return {
    getState: () => state,
    getInteractionMode: () => state.mode,
    setInteractionMode: (mode, fallback) => {
      const nextMode = normalizeInteractionMode(mode, fallback ?? state.mode);
      dispatch({ type: "set_mode", mode: nextMode });
      return state.mode;
    },
    resetForTurn: () => {
      dispatch({ type: "reset_turn" });
    },
    dispatch,
    isNeedsInputTriggered: () => state.phase === "needs_input",
    getPendingQuestion: pendingQuestion,
    onBeforeToolCall: () =>
      state.phase === "needs_input"
        ? { block: true, reason: NEEDS_INPUT_TOOL_TEXT, terminate: true }
        : undefined,
  };
}
