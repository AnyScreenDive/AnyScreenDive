import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDefaultCoreSettings } from "../src/config/settings.ts";
import { listLlmModels, probeLlmHealth, testLlmEndpoint } from "../src/llm/probe.ts";
import { resolveLlmEndpoint } from "../src/llm/registry.ts";
import { startCoreServer } from "../src/server/index.ts";

async function withLoopbackServer(
  handler: http.RequestListener,
  fn: (baseUrl: string, requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>) => Promise<void>,
) {
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function getClosedLoopbackPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("resolveLlmEndpoint maps openai-responses, anthropic, and openai-compatible", () => {
  const resp = resolveLlmEndpoint({
    provider: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    apiKey: "sk-test",
    statefulKvCache: false,
  });
  assert.equal(resp.endpointUrl, "https://api.openai.com/v1/responses");
  assert.equal(resp.headers.Authorization, "Bearer sk-test");

  const respAlreadySuffixed = resolveLlmEndpoint({
    provider: "openai-responses",
    baseUrl: "https://api.openai.com/v1/responses",
    model: "gpt-4.1-mini",
    apiKey: "sk-test",
    statefulKvCache: false,
  });
  assert.equal(respAlreadySuffixed.endpointUrl, "https://api.openai.com/v1/responses");

  const anth = resolveLlmEndpoint({
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-5-6",
    apiKey: "sk-ant",
    statefulKvCache: false,
  });
  assert.equal(anth.endpointUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(anth.headers["x-api-key"], "sk-ant");

  const compat = resolveLlmEndpoint({
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:18123/v1",
    model: "deepseek-flash",
    apiKey: "sk-compat",
    statefulKvCache: false,
  });
  assert.equal(compat.endpointUrl, "http://127.0.0.1:18123/v1/chat/completions");
  assert.equal(compat.headers.Authorization, "Bearer sk-compat");
});

test("fresh settings report hasApiKey=false and configured=false even with unset apiKeyEnv", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "asd-llm-fresh-"));
  const envKeyName = "ASD_UNSET_KEY_FOR_TEST_991";
  delete process.env[envKeyName];
  const prevData = process.env.ANYSCREENDIVE_DATA_DIR;
  const prevCfg = process.env.ANYSCREENDIVE_CONFIG_DIR;
  const prevAdb = process.env.ADB_SERVER_SOCKET;
  process.env.ANYSCREENDIVE_DATA_DIR = path.join(tmpDir, "data");
  process.env.ANYSCREENDIVE_CONFIG_DIR = path.join(tmpDir, "config");
  process.env.ADB_SERVER_SOCKET = "tcp:127.0.0.1:1";

  const handle = await startCoreServer({
    port: 0,
    bindHost: "127.0.0.1",
    tlsMode: "off",
    writeAppControl: false,
    acquireLock: false,
    loadPlugins: false,
  });
  try {
    const def = createDefaultCoreSettings();
    assert.equal(def.llm.default.model, "");
    assert.equal(def.llm.default.apiKeyEnv, undefined);

    const getRes = await fetch(`${handle.baseUrl}/api/v1/settings`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as {
      settings: {
        llm: {
          hasApiKey: boolean;
          hasSkydiveApiKey: boolean;
          piConfigured: boolean;
          skydiveConfigured: boolean;
          configured: boolean;
          default: { hasApiKey: boolean };
        };
      };
    };
    assert.equal(body.settings.llm.default.hasApiKey, false);
    assert.equal(body.settings.llm.hasApiKey, false);
    assert.equal(body.settings.llm.hasSkydiveApiKey, false);
    assert.equal(body.settings.llm.piConfigured, false);
    assert.equal(body.settings.llm.skydiveConfigured, false);
    assert.equal(body.settings.llm.configured, false);

    // Explicitly setting an unset apiKeyEnv must still evaluate hasApiKey=false.
    await fetch(`${handle.baseUrl}/api/v1/settings`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        llm: { default: { model: "gpt-4.1-mini", apiKeyEnv: envKeyName } },
      }),
    });
    const afterUnsetEnv = (await (
      await fetch(`${handle.baseUrl}/api/v1/settings`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      })
    ).json()) as typeof body;
    assert.equal(afterUnsetEnv.settings.llm.default.hasApiKey, false);
    assert.equal(afterUnsetEnv.settings.llm.configured, false);

    process.env[envKeyName] = "sk-live-env-value";
    const afterSetEnv = (await (
      await fetch(`${handle.baseUrl}/api/v1/settings`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      })
    ).json()) as typeof body;
    assert.equal(afterSetEnv.settings.llm.default.hasApiKey, true);
    assert.equal(afterSetEnv.settings.llm.configured, true);
  } finally {
    delete process.env[envKeyName];
    await handle.stop();
    if (prevData === undefined) delete process.env.ANYSCREENDIVE_DATA_DIR;
    else process.env.ANYSCREENDIVE_DATA_DIR = prevData;
    if (prevCfg === undefined) delete process.env.ANYSCREENDIVE_CONFIG_DIR;
    else process.env.ANYSCREENDIVE_CONFIG_DIR = prevCfg;
    if (prevAdb === undefined) delete process.env.ADB_SERVER_SOCKET;
    else process.env.ADB_SERVER_SOCKET = prevAdb;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("llm-health and test-llm classify loopback responses across all 3 protocols + vision", async () => {
  const closedPort = await getClosedLoopbackPort();
  const baseSettings = createDefaultCoreSettings();
  const unconf = await probeLlmHealth(baseSettings, {});
  assert.equal(unconf.configured, false);
  assert.equal(unconf.pi.status, "unconfigured");

  const unreachSettings = {
    ...baseSettings,
    llm: {
      default: {
        provider: "openai-compatible" as const,
        baseUrl: `http://127.0.0.1:${closedPort}/v1`,
        model: "deepseek-flash",
        apiKey: "sk-local",
        statefulKvCache: false,
      },
    },
  };
  const unreach = await probeLlmHealth(unreachSettings, {});
  assert.equal(unreach.configured, true);
  assert.equal(unreach.pi.status, "unreachable");
  assert.equal(unreach.pi.host, `127.0.0.1:${closedPort}`);

  let mode: "ok" | "401" | "404" | "429" | "no_vision" = "ok";
  await withLoopbackServer(
    (req, res) => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "auth required" }));
        return;
      }
      if (mode === "401") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid API key" }));
        return;
      }
      if (mode === "404") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "model not found" }));
        return;
      }
      if (mode === "429") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "insufficient_quota" }));
        return;
      }
      if (mode === "no_vision") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "image content part is not supported by this model" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "ok" }));
    },
    async (baseUrl, requests) => {
      const saved = {
        ...baseSettings,
        llm: {
          default: {
            provider: "openai-compatible" as const,
            baseUrl: `${baseUrl}/v1`,
            model: "deepseek-flash",
            apiKey: "sk-saved-secret",
            statefulKvCache: false,
          },
        },
      };

      // HTTP 401 on GET /models reports status="error" with code="401" (0 tokens).
      const health = await probeLlmHealth(saved, {});
      assert.equal(health.pi.status, "error");
      assert.equal(health.pi.code, "401");

      // OpenAI Responses protocol uses /responses with input + max_output_tokens.
      const respRes = await testLlmEndpoint(
        "pi",
        { provider: "openai-responses", baseUrl: `${baseUrl}/v1`, model: "gpt-4.1-mini", apiKey: "sk-r" },
        saved,
        {},
      );
      assert.equal(respRes.ok, true);
      const respReq = requests.at(-1)!;
      assert.equal(respReq.url, "/v1/responses");
      assert.equal(respReq.headers.authorization, "Bearer sk-r");
      assert.equal(JSON.parse(respReq.body).max_output_tokens, 16);

      // Anthropic protocol uses /v1/messages with x-api-key.
      const anthRes = await testLlmEndpoint(
        "pi",
        { provider: "anthropic", baseUrl, model: "claude-sonnet-5-6", apiKey: "sk-a" },
        saved,
        {},
      );
      assert.equal(anthRes.ok, true);
      const anthReq = requests.at(-1)!;
      assert.equal(anthReq.url, "/v1/messages");
      assert.equal(anthReq.headers["x-api-key"], "sk-a");

      // Skydive sends 1x1 PNG image_url and reuses saved key ONLY for same origin + provider.
      const skyRes = await testLlmEndpoint(
        "skydive",
        { provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, model: "deepseek-flash" },
        saved,
        {},
      );
      assert.equal(skyRes.ok, true);
      assert.equal(skyRes.visionChecked, true);
      const skyReq = requests.at(-1)!;
      assert.equal(skyReq.headers.authorization, "Bearer sk-saved-secret");
      assert.ok(skyReq.body.includes("data:image/png;base64,"));

      // Different origin must NOT inherit saved secret.
      const missingKeyRes = await testLlmEndpoint(
        "pi",
        { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${closedPort}/v1`, model: "x" },
        saved,
        {},
      );
      assert.equal(missingKeyRes.ok, false);
      assert.equal(missingKeyRes.errorCode, "MISSING_KEY");

      mode = "401";
      assert.equal(
        (await testLlmEndpoint("pi", { provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, model: "m", apiKey: "bad" }, saved, {})).errorCode,
        "AUTH_FAILED",
      );
      mode = "404";
      assert.equal(
        (await testLlmEndpoint("pi", { provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, model: "m", apiKey: "k" }, saved, {})).errorCode,
        "MODEL_NOT_FOUND",
      );
      mode = "429";
      assert.equal(
        (await testLlmEndpoint("pi", { provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, model: "m", apiKey: "k" }, saved, {})).errorCode,
        "QUOTA_EXCEEDED",
      );
      mode = "no_vision";
      assert.equal(
        (await testLlmEndpoint("skydive", { provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, model: "m", apiKey: "k" }, saved, {})).errorCode,
        "VISION_UNSUPPORTED",
      );
    },
  );
});

test("listLlmModels supports OpenAI /models, Anthropic /v1/models, Ollama /api/tags fallback, 404 degradation, and same-origin key reuse", async () => {
  const baseSettings = createDefaultCoreSettings();
  let mode: "openai" | "anthropic" | "ollama_tags" | "404" = "openai";

  await withLoopbackServer(
    (req, res) => {
      if (mode === "404") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (mode === "anthropic") {
        assert.equal(req.url, "/v1/models");
        assert.equal(req.headers["x-api-key"], "sk-ant-list");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "claude-sonnet-5-6" }, { id: "claude-opus-5-6" }, { id: "claude-sonnet-5-6" }] }));
        return;
      }
      if (mode === "ollama_tags") {
        if (req.url === "/v1/models") {
          res.writeHead(404);
          res.end();
          return;
        }
        assert.equal(req.url, "/api/tags");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3-vl:8b" }, { name: "llama3:8b" }] }));
        return;
      }
      assert.equal(req.url, "/v1/models");
      assert.equal(req.headers.authorization, "Bearer sk-saved-list");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-4.1-mini" }, { id: "deepseek-flash" }, { id: "deepseek-flash" }] }));
    },
    async (baseUrl) => {
      const saved = {
        ...baseSettings,
        llm: {
          default: {
            provider: "openai-compatible" as const,
            baseUrl: `${baseUrl}/v1`,
            model: "gpt-4.1-mini",
            apiKey: "sk-saved-list",
            statefulKvCache: false,
          },
        },
      };

      // OpenAI /models strips /chat/completions suffix and reuses saved same-origin key.
      const oai = await listLlmModels(
        { target: "pi", provider: "openai-compatible", baseUrl: `${baseUrl}/v1/chat/completions` },
        saved,
        {},
      );
      assert.equal(oai.ok, true);
      assert.deepEqual(oai.models, ["gpt-4.1-mini", "deepseek-flash"]);

      mode = "anthropic";
      const anth = await listLlmModels(
        { target: "pi", provider: "anthropic", baseUrl, apiKey: "sk-ant-list" },
        saved,
        {},
      );
      assert.equal(anth.ok, true);
      assert.deepEqual(anth.models, ["claude-sonnet-5-6", "claude-opus-5-6"]);

      mode = "ollama_tags";
      const oll = await listLlmModels(
        { target: "pi", provider: "ollama", baseUrl },
        saved,
        {},
      );
      assert.equal(oll.ok, true);
      assert.deepEqual(oll.models, ["qwen3-vl:8b", "llama3:8b"]);

      mode = "404";
      const missing = await listLlmModels(
        { target: "pi", provider: "openai-compatible", baseUrl: `${baseUrl}/v1`, apiKey: "sk-saved-list" },
        saved,
        {},
      );
      assert.equal(missing.ok, false);
      assert.deepEqual(missing.models, []);
      assert.equal(missing.errorCode, "MODEL_NOT_FOUND");

      for (const badBase of ["http://[::ffff:169.254.169.254]/v1", "http://100.100.100.200/v1", "http://[fd00:ec2::254]/v1"]) {
        assert.equal((await testLlmEndpoint("pi", { provider: "openai-compatible", baseUrl: badBase, model: "m", apiKey: "k" }, saved, {})).ok, false);
        assert.equal((await listLlmModels({ target: "pi", provider: "openai-compatible", baseUrl: badBase, apiKey: "k" }, saved, {})).ok, false);
      }
    },
  );
});
