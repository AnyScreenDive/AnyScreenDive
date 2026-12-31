import assert from "node:assert/strict";
import test from "node:test";
import {
  localizeSchemaFieldLabel,
  localizeSchemaOptionLabel,
  normalizeStarterPromptItems,
  orderHomeSectionIds,
  toRunCardActionDTO,
  type WorkbenchExtensionPack,
} from "../src/extensions/types.ts";
import { applyI18nOverrides, i18n, setAppLanguage } from "../src/i18n/index.ts";
import { readHashOrSearchParam } from "../src/lib/routes.ts";
import { setCustomControlEventHandler, useWorkbenchStore } from "../src/store/workbenchStore.ts";

test("reads a tab deep link from the hash before the page query", () => {
  assert.equal(readHashOrSearchParam("tab", { hash: "#/skills?tab=fixture%20library", search: "?tab=installed" }), "fixture library");
  assert.equal(readHashOrSearchParam("tab", { hash: "#/skills", search: "?tab=fixture-library" }), "fixture-library");
  assert.equal(readHashOrSearchParam("tab", { hash: "#/skills?other=1", search: "" }), null);
});

test("orderHomeSectionIds preserves populated-first default and honors explicit homeSectionOrder", () => {
  const defaultOrdered = orderHomeSectionIds({
    pluginIds: ["usb-android", "chrome-cdp", "vnc-remote-desktop"],
    customSectionIds: ["extra-pool"],
    deviceCountByPlugin: { "usb-android": 0, "chrome-cdp": 2, "vnc-remote-desktop": 0 },
  });
  assert.deepEqual(defaultOrdered, ["chrome-cdp", "usb-android", "vnc-remote-desktop", "extra-pool"]);

  const explicitOrdered = orderHomeSectionIds({
    pluginIds: ["usb-android", "chrome-cdp", "vnc-remote-desktop"],
    customSectionIds: ["extra-pool", "local-vms"],
    deviceCountByPlugin: { "usb-android": 0, "chrome-cdp": 2, "vnc-remote-desktop": 0 },
    homeSectionOrder: ["extra-pool", "local-vms", "usb-android", "unknown-section"],
  });
  assert.deepEqual(explicitOrdered, [
    "extra-pool",
    "local-vms",
    "usb-android",
    "chrome-cdp",
    "vnc-remote-desktop",
  ]);
});

test("localizeSchemaFieldLabel and localizeSchemaOptionLabel localize Profile fields in zh-CN and en", () => {
  setAppLanguage("zh-CN");
  const t = (key: string, opts?: Record<string, unknown> | string) =>
    typeof opts === "string" ? i18n.t(key, opts) : i18n.t(key, opts);

  assert.equal(localizeSchemaFieldLabel("name", "Display Name", t), "显示名称");
  assert.equal(localizeSchemaFieldLabel("initialUrl", "Initial URL", t), "默认起始网址");
  assert.equal(localizeSchemaFieldLabel("viewportWidth", "Viewport Width", t), "视口宽度");
  assert.equal(localizeSchemaFieldLabel("viewportHeight", "Viewport Height", t), "视口高度");
  assert.equal(localizeSchemaFieldLabel("browserPath", "Browser Executable Path", t), "浏览器可执行路径");
  assert.equal(localizeSchemaOptionLabel("", "Auto-detect", t), "自动检测");

  setAppLanguage("en");
  assert.equal(localizeSchemaFieldLabel("name", "Display Name", t), "Display Name");
  assert.equal(localizeSchemaFieldLabel("initialUrl", "Initial URL", t), "Initial URL");
  assert.equal(localizeSchemaFieldLabel("viewportWidth", "Viewport Width", t), "Viewport Width");
  assert.equal(localizeSchemaFieldLabel("viewportHeight", "Viewport Height", t), "Viewport Height");
  assert.equal(localizeSchemaFieldLabel("browserPath", "Browser Executable Path", t), "Browser Executable Path");
  assert.equal(localizeSchemaOptionLabel("", "Auto-detect", t), "Auto-detect");
});

test("WorkbenchExtensionPack contract wires i18nOverrides, starter normalization, RunCard DTO, and control events", () => {
  const receivedEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
  const pack: WorkbenchExtensionPack = {
    brand: { name: "Fixture Edition", devBadge: true },
    defaultLocale: "zh-CN",
    homeSectionOrder: ["fixture-pool", "chrome-cdp"],
    onExtensionControlEvent: (ev) => receivedEvents.push({ event: ev.event, data: ev.data }),
    i18nOverrides: {
      en: { brand: { tagline: "Custom edition workbench" } },
    },
  };

  applyI18nOverrides(pack.i18nOverrides);
  setAppLanguage("en");
  assert.equal(i18n.t("brand.tagline"), "Custom edition workbench");

  const unsub = setCustomControlEventHandler(pack.onExtensionControlEvent ?? null);
  try {
    useWorkbenchStore.getState().applyControlEventBatch([
      { type: "custom", event: "fixture.updated", data: { online: 4 } },
    ]);
    assert.deepEqual(receivedEvents, [{ event: "fixture.updated", data: { online: 4 } }]);
  } finally {
    unsub();
  }

  const starters = normalizeStarterPromptItems([{ id: "s1", title: "Check dashboard", prompt: "Open dashboard and verify cards" }]);
  assert.equal(starters[0]?.icon, "inspect");
  assert.equal(starters[0]?.stepCount, 1);

  const actionCard = toRunCardActionDTO(
    {
      runId: "run-99",
      title: "Checkout smoke",
      status: "passed",
      outcome: "pass",
      isTerminal: true,
      stagesPassed: 2,
      totalStages: 2,
      wallSec: 4.2,
      runDirectoryPath: "/tmp/runs/run-99",
      sharedURLString: "https://example.com/reports/run-99",
      hasReportFile: true,
      hasVideo: true,
      stages: [],
      ticks: [],
    },
    "/api/v1/reports/run-99/artifacts/report.html",
  );
  assert.equal(actionCard.runId, "run-99");
  assert.equal(actionCard.durationMs, 4200);
  assert.equal(actionCard.reportUrl, "/api/v1/reports/run-99/artifacts/report.html");
  assert.equal(actionCard.runDirectoryPath, "/tmp/runs/run-99");
  assert.equal(actionCard.sharedURLString, "https://example.com/reports/run-99");
});
