# AnyScreenDive Android (`usb-android`) 10-Case Evaluation Suite

Self-contained, zero-mock regression suite (`AND-01` through `AND-10`) evaluating **Pi Harness** and **Skydive** on real Android 13/14/15 emulators and physical USB/wireless ADB devices via the `usb-android` OSP v1 plugin.

Zero proprietary APKs or external accounts are required. Every case runs out of the box against:
1. **Standard AOSP Android System Apps** (`com.android.settings` — `About phone` / `About emulated device`, `Display`, launcher Home/App-Switch navigation, plus optional AOSP `Calculator` / `Clock`).
2. **`PocketLedger Demo` (`fixtures/mobile_fixture_server.mjs`)** — a zero-dependency Node `node:http` touch-first mobile web fixture bound to `127.0.0.1:0` on the host and bridged automatically into the Android device over `adb -s <serial> reverse tcp:<port> tcp:<port>`.

## Prerequisites

1. **Android Target**: Any standard Android 13, 14, or 15 AVD emulator or USB-connected Android phone visible as `device` in `adb devices`, with a default browser/WebView capable of opening `http://127.0.0.1:<port>/m/wallet`.
2. **Host Tooling**:
   - Node.js `>= 22`
   - `adb` on `PATH` (or `ADB_PATH`)
   - `scrcpy-server` `v3.3.3` (resolved automatically by `usb-android` or via `SCRCPY_SERVER_PATH`)
3. **AnyScreenDive Core**: Running locally with the `usb-android` plugin enabled and LLM credentials configured.

## Usage

```bash
# 1. Offline schema & hook presence validation (exits 0 with no device attached)
node evals/run-eval.mjs --validate-only --suite android

# 2. Run all 10 Android cases against an online usb-android device
node evals/run-eval.mjs --suite android --device-id emulator-5554

# 3. Run a single case
node evals/run-eval.mjs --suite android --case AND-03 --device-id emulator-5554
```

## Case Matrix (`AND-01` – `AND-10`)

| Case | Tier | Category | Target Surface | Key Challenge & Verification |
| --- | --- | --- | --- | --- |
| `AND-01` | `tier1` | `delayed_ui_implicit_wait` | `PocketLedger` `/m/wallet?delayMs=4000` | 4.0s skeleton balance load (`$1,425.60`) + 3.5s `Transactions` -> `Expense` load (`#TX-9021`, `$240.00`) with zero wait hints. |
| `AND-02` | `tier1` | `transient_first_entry_error` | `PocketLedger` `/m/wallet` | Unwarned first-entry `503 Network Busy` card -> autonomous `Tap to Retry` -> `$1,425.60` + `Transactions`. |
| `AND-03` | `tier2` | `blind_fault_troubleshooting` | `PocketLedger` + `/api/status` + `/data/local/tmp/asd_eval_lock` | Persistent `MOBILE_STALE_LOCK_503` lock survives plain retry; agent diagnoses & clears lock, loads `$1,425.60`, and passes `requireCleanAfterHook`. |
| `AND-04` | `tier1` | `scroll_discovery_subpage` | Native `com.android.settings` | Deep vertical scroll to `About phone` / `About emulated device`, subpage scroll for `Android` version & `Build` number, return to Settings top (`bash` forbidden). |
| `AND-05` | `tier1` | `subtle_partial_false_anti_hallucination` | `PocketLedger` `/m/wallet` | Negative audit (`expectedOutcome: "fail"`, `maxSkydiveCalls: 1`): verifies `$1,425.60` & `840 pts`, honestly rejects missing `Corporate Escrow Balance: $9,999.00`. |
| `AND-06` | `tier2` | `cross_stage_ledger_reconcile` | `PocketLedger` Overview + 6-digit Touch PIN `Vault` | Reconciles `Total Balance` (`$1,425.60`) = `Liquid Checking` (`$445.60`) + `Vault Balance` (`$980.00`, PIN `135790`) across views (`bash` forbidden). |
| `AND-07` | `tier2` | `complex_widget_or_input_control` | `PocketLedger` `Transfer` modal | Android UTF-8 text & IME entry (`Alex Chen`, `50`) -> `Confirm Transfer` -> `TRANSFER-CONFIRMED-402` (`hasWriteAction: true`, `forbidRetryOnWrite: true`). |
| `AND-08` | `tier2` | `popup_or_multicontext_resilience` | `PocketLedger` (`Promo Banner`) + `com.android.settings` | Unprompted blocking `Promo Banner` bottom-sheet dismissal + multi-app switch to `com.android.settings` and back + scroll to `Loyalty Points: 840 pts`. |
| `AND-09` | `tier1` | `strict_pi_tool_orchestration` | OSP `usb-android` tools + `device_control` | Pure-Pi (`requiresSkydiveRun: false`): `osp_usb_android_adb_shell_info` + `osp_usb_android_open_app` (`com.android.settings`) + `device_control` (`screenshot`) in `<= 5` calls. |
| `AND-10` | `tier2` | `long_horizon_composite_endurance` | `PocketLedger` + `com.android.settings` | 15-step journey across Overview, Transactions (`All`/`Income`/`Expense`), Vault PIN `135790`, bottom scroll (`840 pts`), native Settings `Display`, and Home key. |

## Fixture & Lifecycle Hooks (`hooks.mjs`)

- `startSuiteFixtures(ctx)`: Boots `startAndroidMobileFixtureServer()` on `127.0.0.1:0`, installs `adb -s <serial> reverse tcp:<port> tcp:<port>`, and tears down both reverse port mappings and `/data/local/tmp/asd_eval_*` artifacts on `stop()`.
- `runHook(hook, ctx)`: Supports `android_home`, `android_stop_app`, `android_open_app`, `android_open_fixture_url`, `fixture_reset`, `fixture_set_fault`, `fixture_clear_fault`, and `android_set_settings_fault`.
- `verifyCleanState(testCase, ctx)`: Confirms `/__control/state` has no active maintenance fault and `/data/local/tmp/asd_eval_lock` has been cleaned prior to `afterHooks`.
