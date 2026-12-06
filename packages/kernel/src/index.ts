// Type entry point. At run time Node resolves ./node.js and everything else
// ./browser.js (package.json "exports"); both export the same API.
export type { LoadKernelOptions, LoadKernelsOptions, MowaKernel, WasmSource } from "./types.js";
export { loadKernel, loadKernels, OLDER_KERNELS, type OlderKernel } from "./node.js";
