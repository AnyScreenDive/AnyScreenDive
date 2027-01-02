# Third-Party Licenses

AnyScreenDive is licensed under the MIT License (see [LICENSE](LICENSE)). This repository incorporates or builds upon the following third-party open-source projects.

## Embedded Upstream Source (`skydive/upstream/`)

### MiG-NJU/MiniSkydive

- **Repository**: <https://github.com/MiG-NJU/MiniSkydive>
- **Imported Baseline**: `f64c0325d63e551028caa061f39ce9ee43fbe7ef` (`git subtree` prefix `skydive/upstream/`)
- **License**: Apache License 2.0
- **Full License Text**: [skydive/upstream/LICENSE](skydive/upstream/LICENSE)

All files under `skydive/upstream/` remain unmodified from the upstream Apache 2.0 release. AnyScreenDive extensions live exclusively under `skydive/skydive_ext/`.

## Runtime & Build Dependency Policy

First-party npm and PyPI dependencies are limited to permissive licenses (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`) resolved from public registries (`https://registry.npmjs.org` and PyPI). Key runtime packages include:

- **TypeScript / Node 24**: `hono`, `@hono/node-server`, `@hono/zod-validator`, `zod`, `zod-to-json-schema`, `p-queue`, `p-retry`, `execa`, `tree-kill`, `ws`, `reconnecting-websocket`, `undici`, `write-file-atomic`, `env-paths`, `lru-cache`, `fflate`, `yaml`, `sharp`, `image-size`, `chrome-remote-interface`, `chrome-launcher`, `@yume-chan/scrcpy`, `@earendil-works/pi-coding-agent`
- **Web Workbench**: `react`, `react-dom`, `@base-ui/react`, `zustand`, `@assistant-ui/react`, `@tanstack/react-virtual`, `fast-json-patch`, `i18next`, `react-i18next`, `react-markdown`, `remark-gfm`, `react-textarea-autosize`, `sonner`, `lucide-react`, `tailwindcss` (dev)
- **Python (`skydive/`)**: `pydantic`, `Pillow`, `httpx`, `websockets`

### Notable Third-Party Components

#### Genymobile/scrcpy (`scrcpy-server` v3.3.3)

- **Repository**: <https://github.com/Genymobile/scrcpy>
- **License**: Apache License 2.0
- **Distribution**: **Not committed to this repository.** `plugins/usb-android` resolves or downloads `scrcpy-server` v3.3.3 at runtime (from `SCRCPY_SERVER_PATH`, `<dataDir>/scrcpy-server-v3.3.3.jar`, version-matched system share paths, or the official `Genymobile/scrcpy` release unless `ANYSCREENDIVE_SCRCPY_AUTO_DOWNLOAD=0`).

#### sharp & libvips Prebuilt Binaries

- **Package**: `sharp` (<https://github.com/lovell/sharp>)
- **License**: `Apache-2.0`
- **Optional Prebuilt Binaries**: `sharp`'s dynamically linked optional prebuilt runtime packages (`@img/sharp-libvips-*`, `@img/sharp-wasm32`, `@img/sharp-win32-*`) bundle `libvips` and carry `LGPL-3.0-or-later` licenses under standard dynamic-linking compliance (per `sharp`'s upstream distribution). No modifications are made to `libvips`, and users may replace or rebuild the shared library per the LGPL terms.

#### Transitive & Build-Time Notices (`MPL-2.0` / WASM)

- **`lightningcss` (`1.33.0`, `MPL-2.0`)**: Build-only `devDependency` pulled in by `@tailwindcss/cli` in `web/workbench/`; never bundled into runtime browser output.
- **`certifi` (`2026.11.20`, `MPL-2.0`)**: Transitive PyPI runtime CA root certificate bundle pulled in by `httpx` in `skydive/`; distributed unmodified under MPL-2.0 file-level terms.
- **`node-forge` (`1.7.0`, `BSD-3-Clause OR GPL-2.0`)**: Transitive dependency pulled in by `acme-client` in `core/`; distributed strictly under the `BSD-3-Clause` license option.
- **`@silvia-odwyer/photon-node` (`0.3.4`, `Apache-2.0`)**: No longer a direct dependency of `core/`; retained solely as a transitive dependency of `@earendil-works/pi-coding-agent` (`photon_rs_bg.wasm` for Pi's `image-resize-worker.js`).

Refer to each package's `package.json`, `package-lock.json`, and `skydive/pyproject.toml` for exact installed versions and individual license declarations.
