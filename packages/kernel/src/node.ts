import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { OLDER_KERNELS } from "./older.js";
import type { LoadKernelOptions, LoadKernelsOptions, MowaKernel } from "./types.js";

export type { LoadKernelOptions, LoadKernelsOptions, MowaKernel, WasmSource } from "./types.js";
export { OLDER_KERNELS, type OlderKernel } from "./older.js";

const require = createRequire(import.meta.url);

let kernel: MowaKernel | undefined;
let all: MowaKernel[] | undefined;

function bind(mod: MowaKernel): MowaKernel {
  return Object.freeze({
    loadFlowJson: mod.loadFlowJson,
    startJson: mod.startJson,
    advanceJson: mod.advanceJson,
    dedupKeyJson: mod.dedupKeyJson,
    ...(mod.migrateJson ? { migrateJson: mod.migrateJson } : {}),
    kernelVersion: mod.kernelVersion,
    recordFormat: mod.recordFormat,
  });
}

/**
 * Load the kernel. In Node the binary is read from the package synchronously,
 * so this resolves at once; it is async so the same code runs in browsers.
 */
export async function loadKernel(_options: LoadKernelOptions = {}): Promise<MowaKernel> {
  kernel ??= bind(require("../wasm/mowa_wasm.node.cjs") as MowaKernel);
  return kernel;
}

/**
 * Load one kernel per record format this package ships, newest first: this release's
 * kernel, then the latest kernel of each older format (host-contract.md, section 6.2).
 * Each older kernel's WASM is checked against its pinned SHA-256 before it is used.
 */
export async function loadKernels(_options: LoadKernelsOptions = {}): Promise<MowaKernel[]> {
  if (!all) {
    const kernels = [await loadKernel()];
    for (const pin of OLDER_KERNELS) {
      const bytes = readFileSync(new URL(`../wasm/${pin.dir}/mowa_wasm_bg.wasm`, import.meta.url));
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== pin.wasmSha256) {
        throw new Error(`@mowaos/kernel: the ${pin.format} kernel has SHA-256 ${got}, pinned ${pin.wasmSha256}.`);
      }
      const older = bind(require(`../wasm/${pin.dir}/mowa_wasm.node.cjs`) as MowaKernel);
      if (older.recordFormat() !== pin.format || older.kernelVersion() !== pin.release) {
        throw new Error(`@mowaos/kernel: wasm/${pin.dir} is ${older.kernelVersion()} (${older.recordFormat()}), pinned ${pin.release} (${pin.format}).`);
      }
      kernels.push(older);
    }
    all = kernels;
  }
  return [...all];
}
