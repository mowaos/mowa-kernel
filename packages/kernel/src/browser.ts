import init, {
  advanceJson,
  dedupKeyJson,
  kernelVersion,
  loadFlowJson,
  migrateJson,
  recordFormat,
  startJson,
} from "../wasm/mowa_wasm.web.js";
import initDraft1, * as draft1 from "../wasm/draft.1/mowa_wasm.web.js";
import initDraft2, * as draft2 from "../wasm/draft.2/mowa_wasm.web.js";

import { OLDER_KERNELS } from "./older.js";
import type { LoadKernelOptions, LoadKernelsOptions, MowaKernel, WasmSource } from "./types.js";

export type { LoadKernelOptions, LoadKernelsOptions, MowaKernel, WasmSource } from "./types.js";
export { OLDER_KERNELS, type OlderKernel } from "./older.js";

const kernel: MowaKernel = Object.freeze({
  loadFlowJson,
  startJson,
  advanceJson,
  dedupKeyJson,
  migrateJson,
  kernelVersion,
  recordFormat,
});

// The glue of each older format's kernel, by its folder under wasm/ (older.ts).
const olderGlue: Record<string, { init: typeof initDraft1; kernel: MowaKernel }> = {
  "draft.2": {
    init: initDraft2,
    kernel: Object.freeze({
      loadFlowJson: draft2.loadFlowJson,
      startJson: draft2.startJson,
      advanceJson: draft2.advanceJson,
      dedupKeyJson: draft2.dedupKeyJson,
      kernelVersion: draft2.kernelVersion,
      recordFormat: draft2.recordFormat,
    }),
  },
  "draft.1": {
    init: initDraft1,
    kernel: Object.freeze({
      loadFlowJson: draft1.loadFlowJson,
      startJson: draft1.startJson,
      advanceJson: draft1.advanceJson,
      dedupKeyJson: draft1.dedupKeyJson,
      kernelVersion: draft1.kernelVersion,
      recordFormat: draft1.recordFormat,
    }),
  },
};

let ready: Promise<MowaKernel> | undefined;
const olderReady = new Map<string, Promise<MowaKernel>>();

/**
 * Load the kernel. The binary is fetched and compiled once per page or worker;
 * later calls return the same instance, and their `wasm` option is ignored.
 */
export function loadKernel(options: LoadKernelOptions = {}): Promise<MowaKernel> {
  ready ??= init(options.wasm === undefined ? undefined : { module_or_path: options.wasm }).then(
    () => kernel,
    (err: unknown) => {
      ready = undefined;
      throw err;
    }
  );
  return ready;
}

function loadOlder(dir: string, wasm: WasmSource | undefined): Promise<MowaKernel> {
  const glue = olderGlue[dir];
  if (!glue) return Promise.reject(new Error(`@mowaos/kernel: no glue for wasm/${dir}.`));
  let p = olderReady.get(dir);
  if (!p) {
    p = glue.init(wasm === undefined ? undefined : { module_or_path: wasm }).then(
      () => glue.kernel,
      (err: unknown) => {
        olderReady.delete(dir);
        throw err;
      }
    );
    olderReady.set(dir, p);
  }
  return p;
}

/**
 * Load one kernel per record format this package ships, newest first: this release's
 * kernel, then the latest kernel of each older format (host-contract.md, section 6.2).
 * Each binary is fetched and compiled once. In browsers the WASM files are not hashed at
 * load: the package test checks them against their pinned SHA-256.
 */
export async function loadKernels(options: LoadKernelsOptions = {}): Promise<MowaKernel[]> {
  const kernels = [await loadKernel({ wasm: options.wasm })];
  for (const pin of OLDER_KERNELS) {
    const older = await loadOlder(pin.dir, options.olderWasm?.[pin.format]);
    if (older.recordFormat() !== pin.format) {
      throw new Error(`@mowaos/kernel: wasm/${pin.dir} records ${older.recordFormat()}, pinned ${pin.format}.`);
    }
    kernels.push(older);
  }
  return kernels;
}
