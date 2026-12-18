# @mowaos/kernel

The **MO·WA OS** kernel as one npm package. It's the same WebAssembly binary in Node and in browsers, with no Rust toolchain or `wasm-bindgen` needed.

```bash
npm install @mowaos/kernel
```

```js
import { loadKernel } from "@mowaos/kernel";

const kernel = await loadKernel();
kernel.kernelVersion(); // "0.15.0"
kernel.recordFormat(); // "mowa.record/1-draft.3"
```

`loadKernel()` returns the kernel's JSON boundary: `loadFlowJson`, `startJson`, `advanceJson`, `dedupKeyJson`, `kernelVersion` and `recordFormat` (since 0.13). Each call takes and returns a JSON string, as described in the [kernel specification](https://github.com/mowaos/mowa-kernel/blob/main/docs/kernel-spec.md) and [host contract](https://github.com/mowaos/mowa-kernel/blob/main/docs/host-contract.md). The first call loads the binary; later calls return the same instance.

## Where it runs

| Environment | What to do |
| --- | --- |
| Node 20+ | Nothing. The `node` export loads the binary from the package. |
| Vite, webpack 5 | Nothing. The bundler finds `mowa_wasm_bg.wasm` (through `new URL(…, import.meta.url)`) and emits it with your assets. |
| Chrome extension, or a custom server | Copy `@mowaos/kernel/mowa_wasm_bg.wasm` into your build and pass its URL: `loadKernel({ wasm: chrome.runtime.getURL("mowa_wasm_bg.wasm") })`. |
| Anywhere else | Pass the bytes or a `Response`: `loadKernel({ wasm: bytes })`. |

The server must send `.wasm` files as `application/wasm`.

## Sessions of older record formats (since 0.14)

A session keeps the record format it started under, and a kernel advances only sessions of its own format ([host contract](https://github.com/mowaos/mowa-kernel/blob/main/docs/host-contract.md), section 6.2). So the package also ships the latest kernel of each older format: 0.13.1 for `mowa.record/1-draft.1`, in `wasm/draft.1/`, checked against the SHA-256 of its published WASM (`older-kernels.json`, `OLDER_KERNELS`).

```js
import { loadKernels } from "@mowaos/kernel";
import { MowaBrowserHost, WasmKernelBridge } from "@mowaos/host-browser";

const [kernel, ...older] = await loadKernels(); // draft.3, then draft.2 and draft.1
const host = new MowaBrowserHost(new WasmKernelBridge(kernel), {
  olderKernels: older.map((k) => new WasmKernelBridge(k)),
});
```

New sessions start on the newest format; open draft.1 sessions finish on the draft.1 kernel. A host with no older sessions can keep using `loadKernel()`. In browsers, `loadKernels({ olderWasm: { "mowa.record/1-draft.1": url } })` says where each older `.wasm` is served from, as `wasm` does for the newest; in Node, each older binary is hashed before it is used.

## With the browser host and the verifier

The object `loadKernel()` returns plugs straight into the other packages:

```js
import { loadKernel } from "@mowaos/kernel";
import { MowaBrowserHost, WasmKernelBridge } from "@mowaos/host-browser";
import { verifyBundle } from "@mowaos/verify";

const kernel = await loadKernel();
const host = new MowaBrowserHost(new WasmKernelBridge(kernel));
// ... run sessions, then:
const report = await verifyBundle(await host.exportVerificationBundle([sessionId]), { wasm: kernel });
```

## Checking the binary

`mowa_wasm_bg.wasm` in this package is built from the tagged source and is byte-identical to the `mowa_wasm_bg-v<version>.wasm` asset on the matching [GitHub release](https://github.com/mowaos/mowa-kernel/releases), listed in its `SHA256SUMS`:

```bash
sha256sum node_modules/@mowaos/kernel/wasm/mowa_wasm_bg.wasm
```

Since 0.13 no hash depends on the kernel version: a decision replays on any release of its record format. Pin `@mowaos/kernel` to an exact version in production all the same.
