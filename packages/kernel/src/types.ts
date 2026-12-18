/**
 * The kernel's JSON boundary. Every call takes and returns a JSON string, as
 * described in docs/kernel-spec.md and docs/host-contract.md.
 *
 * This is the shape `WasmKernelBridge` in `@mowaos/host-browser` and
 * `verifyBundle` in `@mowaos/verify` accept.
 */
export interface MowaKernel {
  /** `flow` → `{status: "OK", flowHandle, flowHash}` */
  loadFlowJson(input: string): string;
  /** `{sessionId, event, flow, ctx}` → `{status: "OK", commit}` */
  startJson(input: string): string;
  /** `{session, event, flow, facts?, ctx}` → `{status: "OK", commit}` */
  advanceJson(input: string): string;
  /** `{op, sessionId, event}` → `{status: "OK", dedupKey, intentHash}` */
  dedupKeyJson(input: string): string;
  /**
   * `{session, event, oldFlow, newFlow, mapping, ctx}` → `{status: "OK", commit}`: move an
   * open session to a new flow version (kernel-spec.md, section 12). Since 0.15, format
   * draft.3; kernels of older formats don't have it.
   */
  migrateJson?(input: string): string;
  /**
   * The kernel release, e.g. `"0.13.0"`. Recorded on each commit as
   * `commit.kernelVersion`, outside every hash (since 0.13).
   */
  kernelVersion(): string;
  /**
   * The record format this kernel writes, e.g. `"mowa.record/1-draft.3"`. Recorded in
   * every session and audit record and covered by `resultHash` (since 0.13).
   */
  recordFormat(): string;
}

/** Where the browser entry gets the `.wasm` binary from. */
export type WasmSource =
  | string
  | URL
  | Request
  | Response
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Module
  | Promise<Response>;

export interface LoadKernelOptions {
  /**
   * Browser entry only. Defaults to `mowa_wasm_bg.wasm` next to the package's
   * JavaScript, which bundlers such as Vite and webpack resolve automatically.
   * Pass a URL (e.g. `chrome.runtime.getURL("mowa_wasm_bg.wasm")`) or the bytes
   * when your environment serves it from somewhere else. Ignored in Node.
   */
  wasm?: WasmSource;
}

export interface LoadKernelsOptions extends LoadKernelOptions {
  /**
   * Browser entry only: where each older kernel's `.wasm` comes from, by record format
   * (e.g. `{"mowa.record/1-draft.1": chrome.runtime.getURL("draft.1/mowa_wasm_bg.wasm")}`).
   * Defaults to `wasm/<format folder>/mowa_wasm_bg.wasm` in the package. Ignored in Node.
   */
  olderWasm?: Record<string, WasmSource>;
}
