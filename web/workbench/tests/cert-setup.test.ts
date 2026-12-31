import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSetupGuideUrl,
  buildTrustInstallCommand,
  CERT_BYPASS_DISMISSED_KEY,
  CERT_BYPASS_KEY,
  consumeCertQueryMarker,
  detectClientOs,
  dismissCertBypassBanner,
  shouldShowCertBypassBanner,
} from "../src/lib/certSetup.ts";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    snapshot: () => Object.fromEntries(map.entries()),
  };
}

function makeFakeWindow(initialUrl: string) {
  const parsed = new URL(initialUrl);
  let replaced: string | null = null;
  let events = 0;
  return {
    location: {
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      host: parsed.host,
    },
    history: {
      state: { from: "test" },
      replaceState(_state: unknown, _title: string, url: string) {
        replaced = url;
      },
    },
    dispatchEvent() {
      events += 1;
      return true;
    },
    get replaced() {
      return replaced;
    },
    get events() {
      return events;
    },
  };
}

test("consumeCertQueryMarker persists bypass, clears on trusted, and strips only cert query param", () => {
  const storage = makeMemoryStorage();

  const wBypass = makeFakeWindow("https://panel.example:19627/?foo=1&cert=bypass#/settings");
  storage.setItem(CERT_BYPASS_DISMISSED_KEY, "1");
  assert.equal(consumeCertQueryMarker(wBypass, storage), "bypass");
  assert.equal(wBypass.replaced, "/?foo=1#/settings");
  assert.equal(storage.getItem(CERT_BYPASS_KEY), "1");
  assert.equal(storage.getItem(CERT_BYPASS_DISMISSED_KEY), null);
  assert.equal(wBypass.events, 1);

  assert.equal(shouldShowCertBypassBanner({ tlsTier: "local-ca", caAvailable: true, embedMode: false }, storage), true);
  assert.equal(shouldShowCertBypassBanner({ tlsTier: "local-ca", caAvailable: true, embedMode: true }, storage), false);
  assert.equal(shouldShowCertBypassBanner({ tlsTier: "acme", caAvailable: true, embedMode: false }, storage), false);
  assert.equal(shouldShowCertBypassBanner({ tlsTier: "local-ca", caAvailable: false, embedMode: false }, storage), false);

  dismissCertBypassBanner(storage, wBypass);
  assert.equal(shouldShowCertBypassBanner({ tlsTier: "local-ca", caAvailable: true, embedMode: false }, storage), false);
  assert.equal(storage.getItem(CERT_BYPASS_DISMISSED_KEY), "1");

  const wTrusted = makeFakeWindow("https://panel.example:19627/?cert=trusted#/devices");
  assert.equal(consumeCertQueryMarker(wTrusted, storage), "trusted");
  assert.equal(wTrusted.replaced, "/#/devices");
  assert.deepEqual(storage.snapshot(), {});

  const wPlain = makeFakeWindow("https://panel.example:19627/?x=2#/devices");
  assert.equal(consumeCertQueryMarker(wPlain, storage), null);
  assert.equal(wPlain.replaced, null);
});

test("setup URL and one-line trust command builders stay clean across OS targets", () => {
  const loc = { host: "203.0.113.10:19627" };
  assert.equal(buildSetupGuideUrl(loc), "http://203.0.113.10:19627/setup");
  assert.equal(detectClientOs("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "windows");
  assert.equal(detectClientOs("Mozilla/5.0 (X11; Linux x86_64)"), "linux");
  assert.equal(detectClientOs("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"), "macos");
  assert.equal(buildTrustInstallCommand(loc, "windows"), "irm http://203.0.113.10:19627/tls/trust.ps1 | iex");
  assert.equal(buildTrustInstallCommand(loc, "macos"), "curl -fsSL http://203.0.113.10:19627/tls/trust.sh | bash");
  assert.equal(buildTrustInstallCommand(loc, "linux"), "curl -fsSL http://203.0.113.10:19627/tls/trust.sh | bash");
});
