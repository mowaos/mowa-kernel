// Browser and bundler entry point (package.json "exports" default condition).
// Same API as the Node entry, except that the kernel must be passed in:
//
//   import { loadKernel } from "@mowaos/kernel";
//   const report = await verifyBundle(bundle, { wasm: await loadKernel() });
import type { VerifyOptions, VerifyReport } from "./types.js";
import { verifyBundleWith } from "./verify-core.js";

export * from "./types.js";
export * from "./spec-hash.js";
export * from "./anchor.js";
export * from "./anchor-report.js";
export * from "./person.js";
export * from "./keys.js";
export * from "./context-refs.js";
export * from "./format.js";
export * from "./options.js";
export * from "./diff.js";
export * from "./migrate.js";
export * from "./migration-approval.js";
export { jsonEqual, verifyBundleWith } from "./verify-core.js";

export async function verifyBundle(
  bundleInput: unknown,
  options: VerifyOptions = {}
): Promise<VerifyReport> {
  if (!options.wasm) {
    throw new Error(
      "In the browser, pass the kernel: verifyBundle(bundle, { wasm: await loadKernel() }) with loadKernel from @mowaos/kernel."
    );
  }
  return verifyBundleWith(bundleInput, options.wasm, options);
}
