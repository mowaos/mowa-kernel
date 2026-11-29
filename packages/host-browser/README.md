# @mowaos/host-browser

Browser host for the [MO·WA OS kernel](../../README.md). It runs the kernel's WASM build
in the browser and provides what the kernel deliberately leaves out:

- **Storage:** `IndexedDbStorage` (and `MemoryStorage` for tests), with atomic commits
  and compare-and-swap on the session version.
- **Locking:** `WebLocksSessionLock` serialises work per session across tabs.
- **Outbox:** `OutboxDispatcher` runs side effects with exponential backoff. Effects
  that need a person's approval wait in `AWAIT_CONFIRMATION` until confirmed or rejected.
- **Input validation** at the boundary, before anything reaches the kernel.
- **Verification:** every step's event, facts and context are kept with its commit,
  and `exportVerificationBundle(sessionIds)` exports a case so anyone can replay its
  decisions with the open kernel.
- **Anchors** (since 0.7.0, [docs/anchoring.md](../../docs/anchoring.md)):
  `importAnchors(anchors)` stores an issuer's anchors once they fit the host's records
  (the session and step exist, with the same `resultHash`), and exported bundles carry
  them. `MowaStorage` adapters support anchors through the optional `saveAnchor` and
  `getAnchors` methods; `IndexedDbStorage` keeps them in its version 4 schema, which
  existing databases upgrade to on first open.

The kernel's WASM module is passed in, not bundled, so you control which verified
build you run:

```js
import init, * as wasm from "./pkg-web/mowa_wasm.js";
import { MowaBrowserHost, WasmKernelBridge, IndexedDbStorage, WebLocksSessionLock } from "@mowaos/host-browser";

await init();
const host = new MowaBrowserHost(new WasmKernelBridge(wasm), {
  storage: new IndexedDbStorage(),
  lock: new WebLocksSessionLock(),
});
```

**Conformance suite** (since 0.8.0): a storage adapter written elsewhere runs the same
tests as `MemoryStorage` and `SqliteStorage`, under `node --test`:

```js
import * as lib from "@mowaos/host-browser";
import { hostSuite } from "@mowaos/host-browser/conformance";
import { loadKernel } from "@mowaos/kernel";

hostSuite("MyStorage", {
  lib,
  wasmPkg: await loadKernel(),
  makeStorage: () => new MyStorage(),
  clearSteps: (storage) => storage.deleteAllSteps(), // imitates a host from before 0.5.0
});
```

What every host must guarantee is specified in the
[host contract](../../docs/host-contract.md). Each release attaches the WASM build and its
SHA-256 checksum. Licensed under Apache-2.0.
