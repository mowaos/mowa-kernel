/**
 * Core type definitions for MO·WA OS Browser Host Adapter.
 * Matches mowa-core and mowa-wasm wire contracts.
 */

export interface ActorRef {
  type: string;
  id: string;
}

export type Value =
  | null
  | boolean
  | number
  | string
  | Value[]
  | { [key: string]: Value };

export interface CanonicalEvent {
  id: string;
  type: string;
  source: string;
  caseId: string;
  timestamp: number;
  effectiveAt?: number | null;
  idempotencyKey: string;
  actor: ActorRef;
  payload: Record<string, Value>;
}

export interface WorkflowSession {
  id: string;
  /** Record format the session was started under, e.g. `"mowa.record/1-draft.2"` (since 0.13). */
  format: string;
  caseId: string;
  workflowId: string;
  workflowVersion: string;
  flowHash: string;
  state: string;
  variables: Record<string, Value>;
  version: number;
  createdAt: number;
  updatedAt: number;
  /**
   * `asOf` of the step that moved the session into its current state (since 0.14,
   * format draft.2). Absent in draft.1 sessions.
   */
  stateEnteredAt?: number;
  lastResultHash?: string | null;
}

export interface DecisionContext {
  asOf: number;
  contextRefs: Record<string, string>;
}

/** A fact value: a status, or (since 0.14) an integer, e.g. a time in epoch ms. */
export type FactValue = string | number;

export interface DecisionFacts {
  facts: Record<string, FactValue>;
}

export interface SideEffect {
  id: string;
  kind: string;
  payload: Value;
}

export interface TransitionAudit {
  transitionId: string;
  sessionId: string;
  caseId: string;
  fromVersion: number | null;
  eventId: string;
  eventType: string;
  resolvedKey: string | null;
  fromState: string | null;
  toState: string;
  guardFailed: boolean;
  workflowId: string;
  workflowVersion: string;
  flowHash: string;
  /** Record format, equal to the session's. Covered by `resultHash` (since 0.13). */
  format: string;
  decisionHash: string;
  contextRefs: Record<string, string>;
  factsHash: string;
  actor: ActorRef;
  timestamp: number;
  /** The flow a migration moved from; null on other steps. Since 0.15 (draft.3); absent before. */
  fromFlowHash?: string | null;
  /** The mapping a migration moved by; null on other steps. Since 0.15 (draft.3); absent before. */
  mappingHash?: string | null;
  prevResultHash?: string | null;
  resultHash: string;
}

export interface Commit {
  newSession: WorkflowSession;
  expectedSessionVersion: number | null;
  audit: TransitionAudit;
  /** The kernel release that made the commit. Outside every hash (since 0.13; before, in the audit record). */
  kernelVersion: string;
  dedupKey: string;
  outbox: SideEffect[];
}

export type FlowStatus = "DRAFT" | "ACTIVE" | "DEPRECATED";

export interface Transition {
  to: string;
  allowedActors: string[];
  guard?: unknown;
  onGuardFail?: string;
}

export interface FlowNode {
  id: string;
  type: string;
  tier: "T0" | "T1" | "T2" | "T3" | "T4";
  terminal?: boolean;
  transitions?: Record<string, Transition>;
  onEnter?: Array<{ kind: string; payload?: Value }>;
}

export interface FlowDefinition {
  id: string;
  version: string;
  status: FlowStatus;
  startNode: string;
  startActors: string[];
  description?: string;
  /** Allowed statuses, or (since 0.14) an integer type `{type: "int", min, max}`. */
  declaredFacts?: Record<string, string[] | { type: "int"; min: number; max: number }>;
  nodes: Record<string, FlowNode>;
  effectiveFrom: number;
  effectiveTo?: number | null;
}

export interface KernelError {
  code: string;
  [key: string]: unknown;
}

export type KernelResponse =
  | { status: "OK"; commit: Commit }
  | { status: "KERNEL_ERROR"; error: KernelError }
  | { status: "FLOW_INVALID"; errors: unknown[] }
  | { status: "FLOW_HANDLE_NOT_FOUND"; handle: string }
  | { status: "BAD_REQUEST"; reason: string; field?: string; value?: string };

export type LoadFlowResponse =
  | { status: "OK"; flowHandle: string; flowHash: string }
  | { status: "FLOW_INVALID"; errors: unknown[] }
  | { status: "BAD_REQUEST"; reason: string };

export type DedupResponse =
  | { status: "OK"; dedupKey: string; intentHash: string }
  | { status: "BAD_REQUEST"; reason: string; field?: string; value?: string };

// Storage Models
export type OutboxStatus =
  | "PENDING"
  | "AWAIT_CONFIRMATION"
  | "DISPATCHED"
  | "FAILED_DLQ"
  | "REJECTED";

export interface OutboxRecord {
  outboxId: string;
  sessionId: string;
  transitionId: string;
  effect: SideEffect;
  status: OutboxStatus;
  /** Set once the effect has entered `AWAIT_CONFIRMATION`, so exports know it waited for a person. */
  awaitedConfirmation?: boolean;
  attempts: number;
  createdAt: number;
  nextAttemptAt: number;
  lastAttemptAt?: number;
  unhandledSince?: number;
  lastError?: string;
}

export interface IdempotencyRecord {
  dedupKey: string;
  sessionId: string;
  intentHash?: string;
  commit: Commit;
  createdAt: number;
}

/**
 * What the kernel was given for one step. Kept with every commit so the decision can
 * be replayed later (docs/host-contract.md, section 6). `facts` is present for
 * `advance` only, exactly as supplied (including facts the flow does not declare).
 */
export interface StepInputs {
  call: "start" | "advance" | "migrate";
  event: CanonicalEvent;
  facts?: DecisionFacts;
  ctx: DecisionContext;
  /** `migrate` only (since 0.15): the mapping, exactly as supplied. */
  mapping?: Record<string, unknown>;
  /** `migrate` only, for an operator-approved step: the signed batch it names in `mowa.migration`. */
  migrationBatch?: SignedMigrationBatch;
}

/** An operator's signed batch of migrations (docs/migration.md, section 4.4; since 0.15). */
export interface SignedMigrationBatch {
  batch: Record<string, unknown>;
  keyId: string;
  sig: string;
}

/** One committed step: its inputs and the commit they produced. */
export interface StepRecord extends StepInputs {
  transitionId: string;
  sessionId: string;
  /** `commit.newSession.version`: 0 for `start`, then 1, 2, … */
  version: number;
  commit: Commit;
}

/** Written by `atomicCommit` together with the commit itself. */
export interface CommitRecord {
  intentHash: string;
  inputs: StepInputs;
}

/**
 * Everything needed to verify a set of sessions without access to the host
 * (docs/host-contract.md, section 6.1). Format version 1; may change before 1.0.
 */
export interface VerificationBundle {
  format: "mowa.verification-bundle/1";
  /**
   * Version of the kernel that exported the bundle. Information only: verifiers accept
   * steps by `commit.audit.format` (since 0.13). Each step's own release is in
   * `commit.kernelVersion`.
   */
  kernelVersion: string;
  /** Every flow the sessions use, keyed by flow hash. */
  flows: Record<string, FlowDefinition>;
  sessions: Array<{
    sessionId: string;
    steps: Array<Omit<StepInputs, "mapping" | "migrationBatch"> & { commit: Commit }>;
  }>;
  /** The mappings of migration steps, keyed by `mappingHash` (since 0.15). Present only when there are any. */
  mappings?: Record<string, Record<string, unknown>>;
  /** The operator batches migration steps name, keyed by the batch's hash (since 0.15). Present only when there are any. */
  migrationBatches?: Record<string, SignedMigrationBatch>;
  /** Reference data named in `contextRefs`, or where to obtain it. Supplied by the caller. */
  contextData: Record<string, unknown>;
  /** Anchors for these sessions (docs/anchoring.md, section 5). Present only when there are any. */
  anchors?: BundleAnchor[];
  /**
   * People's confirm and reject decisions on these sessions' effects, signed or not
   * (docs/person-signatures.md, section 4; since 0.11.0). Supplied by the host, which
   * keeps them; present only when there are any.
   */
  effectDecisions?: BundleEffectDecision[];
  /**
   * Host-asserted status of every outbox effect produced by the exported sessions
   * (docs/person-signatures.md, section 4; since 0.12.0). Present when any step
   * produced an effect, so a verifier can tell an effect still waiting from a
   * confirmed or rejected effect whose decision was left out of `effectDecisions`.
   */
  effectStatuses?: BundleEffectStatus[];
}

/** Host-asserted status of one outbox effect, as a bundle carries it (since 0.12.0). */
export interface BundleEffectStatus {
  sessionId: string;
  effectId: string;
  /** The step that produced the effect. */
  transitionId: string;
  status: OutboxStatus;
  /** True when the effect waited for a person to confirm or reject it. */
  awaitedConfirmation?: boolean;
}

/** One person's confirm or reject of an effect, as a bundle carries it. */
export interface BundleEffectDecision {
  sessionId: string;
  effectId: string;
  /** The step that produced the effect. */
  transitionId: string;
  decision: "CONFIRM" | "REJECT";
  /** Who decided, as the host recorded it (a `person:` id), or null if it did not know. */
  by: string | null;
  at: number;
  /** keyId and base64 Ed25519 signature of the effect-decision message, when signed. */
  personKey?: string;
  personSig?: string;
}

/** One anchor, as issued and as carried in a bundle (docs/anchoring.md, section 5). */
export interface BundleAnchor {
  type: "mowa.anchor/1";
  sessionId: string;
  version: number;
  resultHash: string;
  leafIndex: number;
  inclusionPath: string[];
  checkpoint: {
    type: "mowa.anchor-checkpoint/1";
    origin: string;
    treeSize: number;
    rootHash: string;
    time: number;
  };
  signatures: { keyId: string; signature: string }[];
}

/**
 * Thrown by `importAnchors` when an anchor does not fit this host's records. Nothing
 * from the call is stored.
 */
export class AnchorImportError extends Error {
  constructor(
    public readonly index: number,
    public readonly reason: string
  ) {
    super(`Anchor ${index} not imported: ${reason}`);
    this.name = "AnchorImportError";
  }
}

/**
 * The session's latest `resultHash` is not the one the caller decided on
 * (`advanceSession`'s `expectedResultHash`). Nothing was written.
 */
export class StaleSessionError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly expectedResultHash: string,
    public readonly actualResultHash: string | null
  ) {
    super(`Session '${sessionId}' changed: expected result hash '${expectedResultHash}', found '${actualResultHash ?? "none"}'. Nothing was changed.`);
    this.name = "StaleSessionError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor(
    public readonly dedupKey: string,
    public readonly existingIntentHash: string,
    public readonly incomingIntentHash: string
  ) {
    super(
      `Idempotency key '${dedupKey}' was previously committed with intent '${existingIntentHash}', conflicting with incoming intent '${incomingIntentHash}'.`
    );
    this.name = "IdempotencyConflictError";
  }
}

/**
 * No kernel of the session's record format is loaded (docs/host-contract.md, section 6.2).
 * `sessionFormat` is null for a session written by kernel 0.12.0 or earlier, which
 * finishes on the release that started it.
 */
export class UnsupportedFormatError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly sessionFormat: string | null,
    public readonly loadedFormats: string[]
  ) {
    super(
      sessionFormat === null
        ? `Session '${sessionId}' has no record format: it was started by kernel 0.12.0 or earlier and finishes on that release.`
        : `Session '${sessionId}' has record format '${sessionFormat}', and no kernel of that format is loaded (loaded: ${loadedFormats.join(", ")}).`
    );
    this.name = "UnsupportedFormatError";
  }
}

export class FlowHandleNotFoundError extends Error {
  constructor(public readonly handle: string) {
    super(`Flow handle '${handle}' not found in WASM cache.`);
    this.name = "FlowHandleNotFoundError";
  }
}

/**
 * The flow stored under a hash does not hash to it: storage was changed behind the
 * host's back. The host refuses to use it, rather than run a substituted flow.
 */
export class FlowHashMismatchError extends Error {
  constructor(
    public readonly expectedFlowHash: string,
    public readonly actualFlowHash: string
  ) {
    super(`The flow stored under '${expectedFlowHash}' hashes to '${actualFlowHash}': storage was changed, and the flow is refused.`);
    this.name = "FlowHashMismatchError";
  }
}

/**
 * Thrown by `exportVerificationBundle` when a session's stored steps do not cover every
 * version from 0 to the current one, for example a session committed before the 0.5.0
 * storage upgrade. Such a session cannot be replayed, so it cannot be exported.
 */
export class IncompleteStepHistoryError extends Error {
  constructor(
    public readonly sessionId: string,
    public readonly stepCount: number,
    public readonly sessionVersion: number
  ) {
    super(
      `Session '${sessionId}' has an incomplete step history (${stepCount} steps for version ${sessionVersion}); it cannot be exported for verification.`
    );
    this.name = "IncompleteStepHistoryError";
  }
}
