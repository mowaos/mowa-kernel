import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { VerifyOptions, VerifyReport, WasmBindings } from "./types.js";
import { verifyBundleWith } from "./verify-core.js";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

export function loadWasmModule(wasmPath?: string): WasmBindings {
  const candidates = wasmPath
    ? [resolve(process.cwd(), wasmPath)]
    : [
        resolve(here, "..", "wasm", "mowa_wasm.js"),
        resolve(here, "..", "..", "..", "pkg", "mowa_wasm.js"),
      ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = require(candidate) as Partial<WasmBindings>;
      if (
        typeof mod.startJson === "function" &&
        typeof mod.advanceJson === "function" &&
        typeof mod.loadFlowJson === "function" &&
        typeof mod.kernelVersion === "function"
      ) {
        return mod as WasmBindings;
      }
      throw new Error(`Module at '${candidate}' does not export expected mowa_wasm bindings.`);
    }
  }

  throw new Error(
    `Could not locate mowa_wasm.js (checked: ${candidates.join(", ")}). Pass --wasm <path> or run 'npm run build'.`
  );
}

let bundledReferences: WasmBindings[] | undefined;

/**
 * The reference kernels this package ships, one per older record format (since 0.14),
 * each checked against its pinned SHA-256 before it is used.
 */
export function loadReferenceKernels(): WasmBindings[] {
  if (!bundledReferences) {
    const root = resolve(here, "..", "wasm", "reference");
    const indexFile = resolve(root, "index.json");
    const index = existsSync(indexFile)
      ? (JSON.parse(readFileSync(indexFile, "utf8")) as { format: string; release: string; wasmSha256: string; dir: string }[])
      : [];
    bundledReferences = index.map((pin) => {
      const got = createHash("sha256").update(readFileSync(resolve(root, pin.dir, "mowa_wasm_bg.wasm"))).digest("hex");
      if (got !== pin.wasmSha256) {
        throw new Error(`@mowaos/verify: the ${pin.format} reference kernel has SHA-256 ${got}, pinned ${pin.wasmSha256}.`);
      }
      const k = require(resolve(root, pin.dir, "mowa_wasm.js")) as WasmBindings;
      if (k.recordFormat?.() !== pin.format || k.kernelVersion() !== pin.release) {
        throw new Error(`@mowaos/verify: wasm/reference/${pin.dir} is not ${pin.release} (${pin.format}).`);
      }
      return k;
    });
  }
  return [...bundledReferences];
}

/**
 * Verify a `mowa.verification-bundle/1`. Uses `options.wasm` if given, else the
 * kernel at `options.wasmPath`, else the kernel bundled with this package. Steps of
 * older record formats replay on `options.referenceKernels`, else on the reference
 * kernels this package ships (since 0.14).
 */
export async function verifyBundle(
  bundleInput: unknown,
  options: VerifyOptions = {}
): Promise<VerifyReport> {
  const wasm = options.wasm ?? loadWasmModule(options.wasmPath);
  // A kernel from before formats keeps the exact-version rule: no reference kernels.
  const referenceKernels = options.referenceKernels ?? (wasm.recordFormat ? loadReferenceKernels() : []);
  return verifyBundleWith(bundleInput, wasm, { ...options, referenceKernels });
}
