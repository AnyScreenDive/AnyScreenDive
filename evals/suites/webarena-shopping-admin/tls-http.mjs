// TLS/CA helpers for the HAR recorder: auto-reads app-control.json `caCertPath`,
// passes `ca` to HTTPS discovery requests, and extends default trust for WSS WebSocket.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { resolveCoreControl } from "../../sdk/cli-driver.mjs";

let loadedCaCertPath = null;

function authHeaders(token) {
  const headers = { Accept: "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["X-AnyScreenDive-Token"] = token;
  }
  return headers;
}

export function resolveCaCertPath({ caCertPath, coreUrl, dataDir, env } = {}) {
  if (typeof caCertPath === "string" && caCertPath.trim()) return caCertPath.trim();
  try {
    return resolveCoreControl({ coreUrl, dataDir, env }).caCertPath ?? null;
  } catch {
    return null;
  }
}

export function readCaCert(caCertPath) {
  if (typeof caCertPath !== "string" || !caCertPath.trim()) return null;
  try {
    return fs.readFileSync(caCertPath, "utf8");
  } catch {
    return null;
  }
}

/** Global WebSocket cannot receive a per-socket `ca`, so extend the default trust store once. */
export function ensureTrustedCa(caCertPath) {
  if (typeof caCertPath !== "string" || !caCertPath.trim()) return;
  const resolved = caCertPath.trim();
  if (loadedCaCertPath === resolved) return;
  const pem = readCaCert(resolved);
  if (!pem) return;
  try {
    if (typeof tls.setDefaultCACertificates === "function" && typeof tls.getCACertificates === "function") {
      const current = tls.getCACertificates("default");
      if (Array.isArray(current) && !current.includes(pem)) tls.setDefaultCACertificates([...current, pem]);
      loadedCaCertPath = resolved;
    }
  } catch {
    // Older Node runtimes cannot extend the default store; HTTPS discovery still passes `ca`.
  }
}

export function fetchJson(url, token, timeoutMs, ca = null) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = target.protocol === "https:" ? https : http;
    const req = transport.request(
      target,
      {
        method: "GET",
        headers: authHeaders(token),
        ...(target.protocol === "https:" && ca ? { ca } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = null;
          }
          resolve({ ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, status: res.statusCode ?? 0, body, text });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
