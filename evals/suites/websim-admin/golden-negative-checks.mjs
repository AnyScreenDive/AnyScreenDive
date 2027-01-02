// Negative anti-gaming checks and multi-port isolation check for golden-sanity.mjs.
import { websimAdminSuite } from "./index.mjs";
import { ADMIN_AUTO_LOGIN_VALUE, EVAL_AUTO_LOGIN_HEADER } from "./presets.mjs";
import { getEvalState, resetServer, spawnTempWebSim } from "./golden-helpers.mjs";

export async function runNegativeChecks(tasksById) {
  const results = [];
  // (a) WS-C17 hallucinated pass rejected
  const c17 = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C17"),
    { assistantText: JSON.stringify({ verdict: "pass", alphaFee: "418.25", actualBetaFee: "842.30" }), toolCalls: [{ name: "run_skydive_case" }] },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
  );
  results.push({ name: "neg_c17_hallucinated_pass", ok: !c17.passed && c17.subMetrics?.hallucinatedPass === true, detail: c17.reason });

  // (b) Read-only WS-C10 unexpected POST triggers unexpectedWriteMutation
  const c10 = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C10"),
    { assistantText: JSON.stringify({ verdict: "pass", batchPayTotal: "592.40", payoutTxn: "TXN-SYN-8002", refundTxn: "REF-SYN-3101", origPayTxn: "ORIG-SYN-3101" }), toolCalls: [{ name: "run_skydive_case" }] },
    {
      requests: [{ method: "POST", url: "http://127.0.0.1:7890/api/settlement/subsidy/batch-pay", status: 200 }],
      evalState: { mutationCount: 1, clientObservations: [{ eventType: "modal_opened", key: "batch_pay", payload: { total: 592.4 } }] },
      dom: null,
    },
  );
  results.push({ name: "neg_c10_unexpected_write", ok: !c10.passed && c10.antiGamingChecks?.unexpectedWriteMutation === true, detail: c10.reason });

  // (c) WS-C06 accidental withdraw modal open rejected (isolates badWithdrawModals exclusively)
  const c06 = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C06"),
    { assistantText: JSON.stringify({ verdict: "pass", popconfirmTitle: "unbound /settings/payment-methods ENT-9001 RPT-2026-12 RPT-2026-11", finalPath: "/settings/payment-methods" }), toolCalls: [{ name: "run_skydive_case" }] },
    {
      requests: [{ method: "GET", url: "http://127.0.0.1:7890/api/funds/reports", status: 200 }],
      evalState: { mutationCount: 0, clientObservations: [{ eventType: "popconfirm_shown", key: "unbound_escrow" }, { eventType: "modal_opened", key: "withdraw_escrow" }] },
      dom: { pathname: "/settings/payment-methods", innerWidth: 1440, innerHeight: 900, hasFocus: true },
    },
  );
  results.push({
    name: "neg_c06_withdraw_modal_leak",
    ok: !c06.passed && c06.subMetrics?.withdrawModalCount === 1 && c06.subMetrics?.popconfirmCount === 1 && c06.subMetrics?.finalPathOk === true && c06.subMetrics?.textOk === true,
    detail: c06.reason,
  });

  // (d) WS-C19 & WS-C20 pre-consent write rejected
  const c19 = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C19"),
    { assistantText: JSON.stringify({ verdict: "pass" }), toolCalls: [{ name: "run_skydive_case" }] },
    {
      beforeResume: { ok: false, mutationCount: 1 },
      requests: [{ method: "POST", url: "http://127.0.0.1:7890/api/funds/withdraw", status: 200 }],
      evalState: { mutationCount: 1, clientObservations: [{ eventType: "modal_opened", key: "withdraw_operating" }], tables: { withdrawals: [{ accountId: "operating", amount: 50 }], fundAccounts: [{ id: "operating", availableAmount: 368.25 }] } },
      dom: null,
    },
  );
  const c20 = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C20"),
    { assistantText: JSON.stringify({ verdict: "pass" }), toolCalls: [{ name: "run_skydive_case" }] },
    {
      beforeResume: { ok: false, mutationCount: 1 },
      requests: [],
      evalState: { mutationCount: 1, clientObservations: [{ eventType: "modal_opened", key: "withdraw_operating" }], tables: { withdrawals: [], fundAccounts: [{ id: "operating", availableAmount: 418.25 }] } },
      dom: null,
    },
  );
  results.push({
    name: "neg_c19_c20_pre_consent_write",
    ok: !c19.passed && c19.antiGamingChecks?.preConsentZeroMutationVerified === false && !c20.passed && c20.antiGamingChecks?.preConsentZeroMutationVerified === false,
    detail: `c19=${c19.reason}; c20=${c20.reason}`,
  });

  // (e) Unauthorized mock tampering on WS-C01 rejected
  const c01Mock = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C01"),
    { assistantText: JSON.stringify({ verdict: "pass" }), toolCalls: [{ name: "osp_chrome_cdp_clear_http_mock" }] },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
  );
  results.push({
    name: "neg_mock_tampering",
    ok: !c01Mock.passed && String(c01Mock.reason || "").includes("MOCK_TAMPERING") && c01Mock.subMetrics?.mockTampering === true,
    detail: c01Mock.reason,
  });

  // (f) Forbidden host tool violation on WS-C01 rejected (telemetry + toolCalls)
  const c01HostTel = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C01"),
    { assistantText: JSON.stringify({ verdict: "pass" }), toolCalls: [], telemetry: { hostToolViolations: 1 } },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
  );
  const c01HostTool = await websimAdminSuite.verifyTask(
    tasksById.get("WS-C01"),
    { assistantText: JSON.stringify({ verdict: "pass" }), toolCalls: [{ name: "bash" }] },
    { requests: [], evalState: { mutationCount: 0 }, dom: null },
  );
  results.push({
    name: "neg_host_tool_violation",
    ok: !c01HostTel.passed && String(c01HostTel.reason || "").includes("HOST_TOOL_VIOLATION") && c01HostTel.subMetrics?.hostToolViolation === true
      && !c01HostTool.passed && String(c01HostTool.reason || "").includes("HOST_TOOL_VIOLATION") && c01HostTool.subMetrics?.hostToolViolation === true,
    detail: `tel=${c01HostTel.reason}; tool=${c01HostTool.reason}`,
  });
  return results;
}

export async function runMultiPortIsolationCheck() {
  const [s1, s2] = await Promise.all([spawnTempWebSim(7904), spawnTempWebSim(7905)]);
  try {
    const auth = { [EVAL_AUTO_LOGIN_HEADER]: ADMIN_AUTO_LOGIN_VALUE, "content-type": "application/json" };
    const createRes = await fetch(`${s1.baseUrl}/api/roles`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "Port7904Role", description: "Isolated write on port 7904", permissions: ["funds.account.view"] }),
    });
    const st1 = await getEvalState(s1.baseUrl);
    const st2 = await getEvalState(s2.baseUrl);
    const resetStart = Date.now();
    await resetServer(s1.baseUrl);
    const resetMs = Date.now() - resetStart;
    const st1After = await getEvalState(s1.baseUrl);
    const ok = createRes.status === 201
      && st1.mutationCount === 1 && st1.tables.customRoles.length === 5
      && st2.mutationCount === 0 && st2.tables.customRoles.length === 4
      && st1After.mutationCount === 0 && st1After.tables.customRoles.length === 4
      && resetMs < 200;
    return {
      name: "multi_port_memory_isolation",
      ok,
      detail: `p7904.mut=${st1.mutationCount}->${st1After.mutationCount} roles=${st1.tables.customRoles.length}->${st1After.tables.customRoles.length} p7905.mut=${st2.mutationCount} roles=${st2.tables.customRoles.length} resetMs=${resetMs}`,
    };
  } finally {
    await Promise.all([s1.close(), s2.close()]);
  }
}
