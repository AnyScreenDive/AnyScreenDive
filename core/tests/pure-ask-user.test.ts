import assert from "node:assert/strict";
import test from "node:test";
import {
  ASK_USER_EXIT_CODE,
  createAskUserRuntimeState,
  normalizeAskUserRequest,
  normalizeAskUserResponse,
  normalizeInteractionMode,
  reduceAskUserState,
} from "../src/pi/pure-ask-user.ts";

test("normalizeAskUserRequest enforces options/fields per kind", () => {
  assert.equal(normalizeInteractionMode("non-interactive"), "non_interactive");
  assert.equal(normalizeInteractionMode("interactive"), "interactive");

  const missingOpts = normalizeAskUserRequest({
    title: "Pick",
    prompt: "Choose one",
    kind: "single_select",
  });
  assert.equal(missingOpts.ok, false);

  const validForm = normalizeAskUserRequest(
    {
      title: "Creds",
      prompt: "Enter API key",
      kind: "form",
      fields: [{ key: "token", label: "Token", maskInput: true }],
    },
    "req-1",
  );
  assert.equal(validForm.ok, true);
  if (validForm.ok) assert.equal(validForm.request.requestId, "req-1");
});

test("interactive mode shows unbounded card and clears on matching response", () => {
  const req = normalizeAskUserRequest(
    { title: "Confirm", prompt: "Continue?", kind: "text" },
    "req-int",
  );
  assert.equal(req.ok, true);
  if (!req.ok) return;

  const state0 = createAskUserRuntimeState("interactive");
  const eff1 = state0.dispatch({ type: "request", request: req.request, sessionId: "s1" });
  assert.equal(eff1[0]?.type, "show_card");
  assert.equal(state0.isNeedsInputTriggered(), false);
  assert.equal(state0.onBeforeToolCall(), undefined);

  const ignored = reduceAskUserState(state0.getState(), {
    type: "respond",
    response: { requestId: "wrong-id", status: "submitted", text: "nope" },
  });
  assert.equal(ignored.nextState.phase, "awaiting_user");

  const reply = normalizeAskUserResponse("req-int", {
    ok: true,
    result: { status: "submitted", text: "yes" },
  });
  const eff2 = state0.dispatch({ type: "respond", response: reply.response });
  assert.equal(eff2[0]?.type, "dismiss_card");
  assert.equal(state0.getPendingQuestion(), null);
});

test("non_interactive mode triggers needs_input exit code 3 and blocks subsequent tools", () => {
  const req = normalizeAskUserRequest(
    { title: "OTP", prompt: "Provide code", kind: "text" },
    "req-cli",
  );
  assert.equal(req.ok, true);
  if (!req.ok) return;

  const state = createAskUserRuntimeState("non_interactive");
  const effects = state.dispatch({ type: "request", request: req.request, sessionId: "sess-9" });
  assert.equal(effects.length, 1);
  assert.equal(effects[0]?.type, "emit_needs_input");
  if (effects[0]?.type === "emit_needs_input") {
    assert.equal(effects[0].payload.exitCode, ASK_USER_EXIT_CODE);
    assert.equal(effects[0].payload.exitCode, 3);
    assert.equal(effects[0].payload.status, "needs_input");
    assert.equal(effects[0].payload.sessionId, "sess-9");
    assert.equal(effects[0].payload.pendingQuestion.requestId, "req-cli");
  }
  assert.equal(state.isNeedsInputTriggered(), true);
  assert.equal(state.onBeforeToolCall()?.terminate, true);
});
