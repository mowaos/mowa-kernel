export interface WasmBindings {
  startJson(reqJson: string): string;
  advanceJson(reqJson: string): string;
  loadFlowJson(reqJson: string): string;
  kernelVersion(): string;
  /**
   * The record format the kernel writes (since 0.13). A kernel without it is from before
   * formats (0.12.0 or earlier): it verifies only bundles of its own exact release.
   */
  recordFormat?(): string;
  /** `migrate` (since 0.15, format draft.3): kernels of older formats don't have it. */
  migrateJson?(reqJson: string): string;
}

export interface BundleStep {
  /** `migrate` since 0.15: a migration step, which has no `facts` (migration.md, section 4). */
  call: "start" | "advance" | "migrate";
  event: Record<string, unknown>;
  facts?: Record<string, unknown>;
  ctx: Record<string, unknown>;
  commit: {
    newSession: {
      sessionId: string;
      caseId: string;
      flowId: string;
      flowVersion: string;
      flowHash: string;
      currentNode: string;
      version: number;
      terminal: boolean;
      lastResultHash?: string | null;
      [key: string]: unknown;
    };
    audit: {
      transitionId: string;
      decisionHash: string;
      resultHash: string;
      prevResultHash: string | null;
      flowHash: string;
      factsHash: string;
      /** Since 0.13; equal to `newSession.format`. Absent on records from 0.12.0 and earlier. */
      format?: string;
      [key: string]: unknown;
    };
    outbox: Array<{
      id: string;
      kind: string;
      payload: unknown;
      [key: string]: unknown;
    }>;
    dedupKey: string;
    expectedSessionVersion: number | null;
    [key: string]: unknown;
  };
}

export interface VerificationBundle {
  format: "mowa.verification-bundle/1";
  kernelVersion: string;
  flows: Record<string, Record<string, unknown>>;
  sessions: Array<{
    sessionId: string;
    steps: BundleStep[];
  }>;
  contextData?: Record<string, unknown>;
  /** The mappings of the bundle's migration steps, keyed by `mappingHash` (since 0.15). */
  mappings?: Record<string, unknown>;
  /** The signed operator batches its migration steps name, keyed by the batch's hash (since 0.15). */
  migrationBatches?: Record<string, unknown>;
}

import type { AnchorOptions, AnchorReport } from "./anchor-report.js";
import type { PersonOptions, PersonReport } from "./person.js";
import type { ReferenceOptions, ReferenceReport } from "./context-refs.js";
import type { MigrationOptions, MigrationReport } from "./migration-approval.js";

export interface VerifyOptions extends AnchorOptions, PersonOptions, ReferenceOptions, MigrationOptions {
  /**
   * The kernel to replay with, e.g. `await loadKernel()` from `@mowaos/kernel`.
   * Required in browsers. In Node, defaults to `wasmPath` or the bundled kernel.
   */
  wasm?: WasmBindings;
  /** Node only: path to a custom `mowa_wasm.js` module. */
  wasmPath?: string;
  /**
   * Reference kernels of other record formats (hashing-spec.md, section 9.2), each the
   * WASM of the first release that writes its format. Steps are replayed with the kernel
   * of their own format; `wasm` covers its own. In Node, defaults to the reference
   * kernels this package ships (since 0.14); in browsers, pass them.
   */
  referenceKernels?: WasmBindings[];
}

export interface VerificationFailure {
  scope: "bundle" | "flow" | "session" | "step";
  sessionId?: string;
  flowHash?: string;
  stepIndex?: number;
  version?: number;
  field?: string;
  message: string;
}

export interface SessionVerificationResult {
  sessionId: string;
  stepsVerified: number;
  finalVersion: number | null;
  finalResultHash: string | null;
  ok: boolean;
}

export interface VerifyReport {
  /**
   * Overall verdict: integrity passed, no anchor, person signature or migration approval
   * failed, and every requirement is met.
   */
  ok: boolean;
  /** Integrity only (replay and independent hashing): what `ok` meant before 0.7.0. */
  integrityOk: boolean;
  /** Anchoring, reported separately from integrity (docs/anchoring.md, section 6). */
  anchors: AnchorReport;
  /** Person signatures, reported separately (docs/person-signatures.md, since 0.10.1). */
  people: PersonReport;
  /** Reserved context references and fact signatures (docs/context-refs.md, since 0.13). */
  references: ReferenceReport;
  /** Migration approvals (docs/migration.md, section 4.5; since 0.15). */
  migrations: MigrationReport;
  bundleFormat: string | null;
  /** Information only since 0.13: steps are accepted by record format, not by kernel version. */
  bundleKernelVersion: string | null;
  verifierKernelVersion: string;
  /** The record formats this verifier replays (since 0.13); empty for a kernel from before formats. */
  verifierRecordFormats: string[];
  /** The record formats of the bundle's steps, in first-seen order (since 0.13). */
  recordFormats: string[];
  flowsChecked: number;
  sessionsChecked: number;
  totalStepsVerified: number;
  sessions: SessionVerificationResult[];
  errors: VerificationFailure[];
}
