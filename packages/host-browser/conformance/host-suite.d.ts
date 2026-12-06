import type { MowaStorage } from "../dist/index.js";

export interface HostSuiteOptions {
  /** The @mowaos/host-browser module the storage was built against. */
  lib: typeof import("../dist/index.js");
  /** The kernel's bindings: startJson, advanceJson, loadFlowJson, dedupKeyJson, kernelVersion, recordFormat. */
  wasmPkg: unknown;
  /** A new, empty storage for each test. */
  makeStorage: () => MowaStorage | Promise<MowaStorage>;
  /** Deletes every step record from a storage, to imitate a host from before 0.5.0. */
  clearSteps: (storage: MowaStorage) => void | Promise<void>;
  /**
   * Optional: overwrites the flow stored under `flowHash` with `flow`, bypassing the
   * storage's own rules, as someone with database access could (test 19). Without it the
   * suite tries `saveFlow`; a storage that keeps a flow's first content passes either way.
   */
  tamperFlow?: (storage: MowaStorage, flowHash: string, flow: unknown) => void | Promise<void>;
}

/** Registers the host conformance tests (node:test) for one storage adapter. */
export function hostSuite(name: string, options: HostSuiteOptions): void;
