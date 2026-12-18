/**
 * Kernels of older record formats shipped in this package (older-kernels.json), newest
 * format first. Each is the latest release that writes its format.
 */
export interface OlderKernel {
  /** The record format it writes, e.g. `"mowa.record/1-draft.1"`. */
  readonly format: string;
  /** The release it is, e.g. `"0.13.1"`. */
  readonly release: string;
  /** SHA-256 of its WASM, as published in that release's SHA256SUMS. */
  readonly wasmSha256: string;
  /** Its folder under `wasm/`. */
  readonly dir: string;
}

export const OLDER_KERNELS: readonly OlderKernel[] = Object.freeze([
  Object.freeze({
    format: "mowa.record/1-draft.2",
    release: "0.14.2",
    wasmSha256: "66522aebcfa75dab2c0b9e2d65eeaa7b91fa7a41cb66db70ecc3624214a6d3c7",
    dir: "draft.2",
  }),
  Object.freeze({
    format: "mowa.record/1-draft.1",
    release: "0.13.1",
    wasmSha256: "dfff8d8bbd23484f7db6bf2d889937af54475380936a0284e03059de31af046c",
    dir: "draft.1",
  }),
]);
