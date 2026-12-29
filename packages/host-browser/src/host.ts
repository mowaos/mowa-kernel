/**
 * MowaBrowserHost: The Primary Browser Runtime Coordinator.
 *
 * Implements the atomic Read-Compute-Write cycle:
 *   1. Acquire session mutex via `SessionLock` (`navigator.locks`).
 *   2. Idempotency fast-path lookup with `intentHash` conflict checking.
 *   3. Read current `WorkflowSession` from `sessions` store.
 *   4. Execute pure transition in WASM kernel via `WasmKernelBridge` (auto-reloading on handle eviction).
 *   5. Atomic commit across `sessions`, `idempotency`, `audit_log`, `outbox`, `steps`
 *      (the step record keeps the event, facts and context, so the decision can be replayed).
 *   6. Release lock.
 *   7. Asynchronously trigger `OutboxDispatcher` outside the lock.
 */

import { WasmKernelBridge } from "./kernel.js";
import { MemorySessionLock, type SessionLock } from "./locks.js";
import { OutboxDispatcher } from "./outbox.js";
import { anchorKey, MemoryStorage, type MowaStorage } from "./storage.js";
import {
  AnchorImportError,
  type BundleAnchor,
  type BundleEffectStatus,
  FlowHandleNotFoundError,
  FlowHashMismatchError,
  IdempotencyConflictError,
  IncompleteStepHistoryError,
  type CanonicalEvent,
  type Commit,
  type DecisionContext,
  type DecisionFacts,
  type FlowDefinition,
  type OutboxRecord,
  type OutboxStatus,
  type SignedMigrationBatch,
  StaleSessionError,
  type VerificationBundle,
  type WorkflowSession,
  UnsupportedFormatError,
} from "./types.js";
import {
  validateCanonicalEvent,
  validateDecisionContext,
  validateDecisionFacts,
  validateFlowDefinition,
  ValidationError,
} from "./validation.js";

export interface MowaBrowserHostOptions {
  storage?: MowaStorage;
  lock?: SessionLock;
  outboxDispatcher?: OutboxDispatcher;
  /**
   * Kernels of older record formats, so sessions started under them keep running
   * (docs/host-contract.md, section 6.2; since 0.13). Use the latest release of each
   * format. New sessions always start on the host's main kernel.
   */
  olderKernels?: WasmKernelBridge[];
  /**
   * Refuse a SYSTEM step without `mowa.policy` and `mowa.trigger` in its context
   * references (docs/context-refs.md, section 6; since 0.13.1). On by default since
   * 0.14; pass `false` to opt out.
   */
  requireSystemReferences?: boolean;
}

/** The references every SYSTEM step carries (docs/context-refs.md, section 6). */
export const SYSTEM_STEP_REFERENCES = ["mowa.policy", "mowa.trigger"] as const;

export class MowaBrowserHost {
  private readonly storage: MowaStorage;
  private readonly lock: SessionLock;
  private readonly outbox: OutboxDispatcher;
  private readonly requireSystemReferences: boolean;
  /** One kernel per record format: the main kernel's, then each older one's. */
  private readonly kernels = new Map<string, WasmKernelBridge>();
  /** Per kernel: flowHash -> flowHandle. Handles are only valid in the kernel that made them. */
  private readonly flowHandles = new Map<WasmKernelBridge, Map<string, string>>();

  constructor(
    private readonly kernel: WasmKernelBridge,
    options: MowaBrowserHostOptions = {}
  ) {
    this.storage = options.storage ?? new MemoryStorage();
    this.lock = options.lock ?? new MemorySessionLock();
    this.outbox = options.outboxDispatcher ?? new OutboxDispatcher(this.storage);
    this.requireSystemReferences = options.requireSystemReferences ?? true;
    for (const k of [kernel, ...(options.olderKernels ?? [])]) {
      const format = k.getRecordFormat();
      if (format === null) {
        throw new Error(`Kernel ${k.getVersion()} writes no record format (0.12.0 or earlier): a host cannot load it next to others.`);
      }
      if (this.kernels.has(format)) {
        throw new Error(`Two kernels write record format '${format}': load only the latest release of each format.`);
      }
      this.kernels.set(format, k);
      this.flowHandles.set(k, new Map());
    }
  }

  /** With `requireSystemReferences`, a SYSTEM step must name its policy and its trigger. */
  private checkSystemReferences(event: CanonicalEvent, ctx: DecisionContext): void {
    if (!this.requireSystemReferences || event.actor.type !== "SYSTEM") return;
    for (const name of SYSTEM_STEP_REFERENCES) {
      if (!Object.hasOwn(ctx.contextRefs, name)) {
        throw new ValidationError(`context.contextRefs.${name}`, "required on a SYSTEM step (requireSystemReferences)");
      }
    }
  }

  /** The record formats this host can advance sessions of; the first is the one new sessions use. */
  recordFormats(): string[] {
    return [...this.kernels.keys()];
  }

  /** The kernel of the session's record format (host-contract.md, section 6.2). */
  private kernelFor(session: WorkflowSession): WasmKernelBridge {
    const format = typeof session.format === "string" ? session.format : null;
    const k = format === null ? undefined : this.kernels.get(format);
    if (!k) throw new UnsupportedFormatError(session.id, format, this.recordFormats());
    return k;
  }

  private handles(kernel: WasmKernelBridge): Map<string, string> {
    return this.flowHandles.get(kernel)!;
  }

  getStorage(): MowaStorage {
    return this.storage;
  }

  getOutbox(): OutboxDispatcher {
    return this.outbox;
  }

  async getOutboxByStatus(status: OutboxStatus, limit?: number): Promise<OutboxRecord[]> {
    return await this.storage.getOutboxByStatus(status, limit);
  }

  /**
   * Install and validate a flow definition.
   * Caches in WASM memory and writes to the `flows` store ONCE.
   */
  async installFlow(
    flowRaw: unknown
  ): Promise<{ flowHash: string; flowHandle: string }> {
    const flow = validateFlowDefinition(flowRaw);
    const { flowHandle, flowHash } = this.kernel.loadFlow(flow);

    await this.storage.saveFlow(flowHash, flow);
    this.handles(this.kernel).set(flowHash, flowHandle);

    return { flowHash, flowHandle };
  }

  /**
   * Resolve an active flow handle, loading it from storage if not yet cached in WASM.
   */
  private async resolveFlow(kernel: WasmKernelBridge, flowHash: string): Promise<string | FlowDefinition> {
    const handles = this.handles(kernel);
    const cached = handles.get(flowHash);
    if (cached) return cached;

    const stored = await this.storage.getFlow(flowHash);
    if (!stored) {
      throw new Error(`Flow with hash '${flowHash}' not found in storage.`);
    }

    const loaded = kernel.loadFlow(stored);
    if (loaded.flowHash !== flowHash) {
      throw new FlowHashMismatchError(flowHash, loaded.flowHash);
    }
    handles.set(flowHash, loaded.flowHandle);
    return loaded.flowHandle;
  }

  /**
   * Operator confirmation API for human-in-the-loop review.
   */
  async confirmEffect(outboxId: string): Promise<void> {
    await this.outbox.confirmEffect(outboxId);
  }

  /**
   * Operator rejection API for human-in-the-loop review.
   */
  async rejectEffect(outboxId: string, reason: string): Promise<void> {
    await this.outbox.rejectEffect(outboxId, reason);
  }

  /**
   * Operator recovery API to requeue a failed dead-letter task back to pending.
   */
  async requeueEffect(outboxId: string): Promise<void> {
    await this.outbox.requeueEffect(outboxId);
  }

  /**
   * Returns earliest timestamp when a pending outbox effect is due.
   */
  async getNextDueAt(): Promise<number | null> {
    return await this.outbox.getNextDueAt();
  }

  /**
   * A pass that nobody waits for. If storage fails, the step stands and its effects stay PENDING
   * for the next pass. Left unhandled, the error would end a Node process that serves others.
   */
  private dispatchInBackground(): void {
    this.outbox.dispatchPending().catch((err: unknown) => console.error("mowa: dispatching effects failed; the next pass tries again:", err));
  }

  /**
   * Start a new workflow session.
   */
  async startSession(params: {
    sessionId: string;
    event: unknown;
    flowHash: string;
    ctx: unknown;
  }): Promise<Commit> {
    const event = validateCanonicalEvent(params.event);
    const ctx = validateDecisionContext(params.ctx);
    this.checkSystemReferences(event, ctx);

    return await this.lock.acquire(params.sessionId, async () => {
      // 1. Compute dedup key & intent hash, check idempotency store
      const { dedupKey, intentHash } = this.kernel.dedupKey("START", params.sessionId, event);
      const existing = await this.storage.getIdempotency(dedupKey);
      if (existing) {
        // Enforce intent hash match; accept legacy records without intentHash
        if (existing.intentHash && existing.intentHash !== intentHash) {
          throw new IdempotencyConflictError(dedupKey, existing.intentHash, intentHash);
        }
        return existing.commit;
      }

      // 2. Resolve flow handle (reloading from IDB if evicted)
      let flow = await this.resolveFlow(this.kernel, params.flowHash);

      // 3. Compute pure start transition in WASM. New sessions start on the main kernel's format.
      let commit: Commit;
      try {
        commit = this.kernel.start(params.sessionId, event, flow, ctx);
      } catch (err) {
        if (err instanceof FlowHandleNotFoundError) {
          this.handles(this.kernel).delete(params.flowHash);
          flow = await this.resolveFlow(this.kernel, params.flowHash);
          commit = this.kernel.start(params.sessionId, event, flow, ctx);
        } else {
          throw err;
        }
      }

      // 4. Atomic commit with step inputs (INSERT expects null version)
      await this.storage.atomicCommit(params.sessionId, null, commit, {
        intentHash,
        inputs: { call: "start", event, ctx },
      });

      return commit;
    }).finally(() => {
      // 5. Asynchronously trigger outbox outside the lock
      this.dispatchInBackground();
    });
  }

  /**
   * Advance an existing workflow session.
   *
   * `expectedResultHash` is the session's `lastResultHash` as the caller last saw it. It is
   * compared under the session lock, on the snapshot the step is decided on, so a step that
   * another caller recorded in between is always noticed (`StaleSessionError`). Comparing it
   * before this call leaves a gap. A repeat of a recorded request (same idempotency key)
   * still returns the stored commit.
   */
  async advanceSession(params: {
    sessionId: string;
    event: unknown;
    facts?: unknown;
    ctx: unknown;
    expectedResultHash?: string;
  }): Promise<Commit> {
    const event = validateCanonicalEvent(params.event);
    const ctx = validateDecisionContext(params.ctx);
    this.checkSystemReferences(event, ctx);
    const facts = validateDecisionFacts(params.facts);

    return await this.lock.acquire(params.sessionId, async () => {
      // 1. Read session snapshot, and pick the kernel of its record format (host-contract.md, 6.2)
      const session = await this.storage.getSession(params.sessionId);
      if (!session) {
        throw new Error(`Session '${params.sessionId}' not found.`);
      }
      const kernel = this.kernelFor(session);

      // 2. Compute dedup key & intent hash, check idempotency store
      const { dedupKey, intentHash } = kernel.dedupKey("ADVANCE", params.sessionId, event);
      const existing = await this.storage.getIdempotency(dedupKey);
      if (existing) {
        // Enforce intent hash match; accept legacy records without intentHash
        if (existing.intentHash && existing.intentHash !== intentHash) {
          throw new IdempotencyConflictError(dedupKey, existing.intentHash, intentHash);
        }
        return existing.commit;
      }

      // The caller's view must still hold. The commit's version check covers writers that do not share this lock.
      const actual = session.lastResultHash ?? null;
      if (params.expectedResultHash !== undefined && params.expectedResultHash !== actual) {
        throw new StaleSessionError(params.sessionId, params.expectedResultHash, actual);
      }

      // 3. Resolve pinned flow handle (reloading from IDB if evicted)
      let flow = await this.resolveFlow(kernel, session.flowHash);

      // 4. Compute pure advance transition in WASM
      let commit: Commit;
      try {
        commit = kernel.advance(session, event, flow, facts, ctx);
      } catch (err) {
        if (err instanceof FlowHandleNotFoundError) {
          this.handles(kernel).delete(session.flowHash);
          flow = await this.resolveFlow(kernel, session.flowHash);
          commit = kernel.advance(session, event, flow, facts, ctx);
        } else {
          throw err;
        }
      }

      // 5. Atomic commit with step inputs and CAS check
      await this.storage.atomicCommit(params.sessionId, session.version, commit, {
        intentHash,
        inputs: { call: "advance", event, facts, ctx },
      });

      return commit;
    }).finally(() => {
      // 6. Asynchronously trigger outbox outside the lock
      this.dispatchInBackground();
    });
  }

  /**
   * Move an open session to a new version of its flow by an explicit mapping (docs/migration.md,
   * section 4; since 0.15). The kernel enforces the rules of migration; the approval travels in
   * `ctx.contextRefs`: a person's signature (`mowa.personKey`, `mowa.personSig`) or an operator
   * batch (`mowa.migration`), whose signed batch is passed as `migrationBatch` and kept with the
   * step, so exported bundles carry it. The host does not check the approval; verifiers do.
   * The new flow must be installed. Runs on the host's main kernel, which also takes sessions
   * of the format before its own.
   *
   * `expectedResultHash` is the `lastResultHash` the approval was given on, compared under the
   * session lock as in `advanceSession` (`StaleSessionError`). Always pass it: an approval covers
   * that state, and a migration recorded on another one can never verify.
   */
  async migrateSession(params: {
    sessionId: string;
    event: unknown;
    newFlowHash: string;
    mapping: Record<string, unknown>;
    ctx: unknown;
    migrationBatch?: SignedMigrationBatch;
    expectedResultHash?: string;
  }): Promise<Commit> {
    const event = validateCanonicalEvent(params.event);
    const ctx = validateDecisionContext(params.ctx);
    const named = Object.hasOwn(ctx.contextRefs, "mowa.migration");
    if (named !== (params.migrationBatch !== undefined)) {
      throw new ValidationError(
        "migrationBatch",
        named ? "required when contextRefs names mowa.migration" : "given, but contextRefs names no mowa.migration"
      );
    }
    const kernel = this.kernel;
    if (!kernel.canMigrate()) throw new Error(`Kernel ${kernel.getVersion()} has no migrate operation (since 0.15).`);

    return await this.lock.acquire(params.sessionId, async () => {
      const session = await this.storage.getSession(params.sessionId);
      if (!session) {
        throw new Error(`Session '${params.sessionId}' not found.`);
      }

      const { dedupKey, intentHash } = kernel.dedupKey("MIGRATE", params.sessionId, event);
      const existing = await this.storage.getIdempotency(dedupKey);
      if (existing) {
        if (existing.intentHash && existing.intentHash !== intentHash) {
          throw new IdempotencyConflictError(dedupKey, existing.intentHash, intentHash);
        }
        return existing.commit;
      }

      const actual = session.lastResultHash ?? null;
      if (params.expectedResultHash !== undefined && params.expectedResultHash !== actual) {
        throw new StaleSessionError(params.sessionId, params.expectedResultHash, actual);
      }

      const run = async () =>
        kernel.migrate(
          session,
          event,
          await this.resolveFlow(kernel, session.flowHash),
          await this.resolveFlow(kernel, params.newFlowHash),
          params.mapping,
          ctx
        );
      let commit: Commit;
      try {
        commit = await run();
      } catch (err) {
        if (err instanceof FlowHandleNotFoundError) {
          this.handles(kernel).delete(session.flowHash);
          this.handles(kernel).delete(params.newFlowHash);
          commit = await run();
        } else {
          throw err;
        }
      }

      await this.storage.atomicCommit(params.sessionId, session.version, commit, {
        intentHash,
        inputs: {
          call: "migrate",
          event,
          ctx,
          mapping: params.mapping,
          ...(params.migrationBatch ? { migrationBatch: params.migrationBatch } : {}),
        },
      });
      return commit;
    });
  }

  /**
   * Export everything needed to verify the given sessions without access to this host
   * (docs/host-contract.md, section 6.1): every step's inputs and commit, and every flow
   * they used. `contextData` is copied into the bundle as given, for the reference data
   * named in `contextRefs`.
   *
   * Throws if a session has no complete step history (for example, one committed by a
   * host version before 0.5.0, which did not keep step inputs).
   */
  async exportVerificationBundle(
    sessionIds: string[],
    contextData: Record<string, unknown> = {}
  ): Promise<VerificationBundle> {
    const flows: Record<string, FlowDefinition> = {};
    const sessions: VerificationBundle["sessions"] = [];
    const effectStatuses: BundleEffectStatus[] = [];
    const mappings: Record<string, Record<string, unknown>> = {};
    const migrationBatches: Record<string, SignedMigrationBatch> = {};

    for (const sessionId of sessionIds) {
      const session = await this.storage.getSession(sessionId);
      if (!session) {
        throw new Error(`Session '${sessionId}' not found.`);
      }
      const steps = await this.storage.getSteps(sessionId);
      const complete =
        steps.length === session.version + 1 && steps.every((s, i) => s.version === i);
      if (!complete) {
        throw new IncompleteStepHistoryError(sessionId, steps.length, session.version);
      }

      for (const step of steps) {
        const flowHash = step.commit.newSession.flowHash;
        if (!(flowHash in flows)) {
          const flow = await this.storage.getFlow(flowHash);
          if (!flow) {
            throw new Error(`Flow '${flowHash}' used by session '${sessionId}' is not in storage.`);
          }
          flows[flowHash] = flow;
        }
        for (const effect of step.commit.outbox) {
          const record = await this.storage.getOutbox(effect.id);
          if (!record) continue;
          const waited = Boolean(
            record.awaitedConfirmation || record.status === "AWAIT_CONFIRMATION" || record.status === "REJECTED"
          );
          effectStatuses.push({
            sessionId,
            effectId: effect.id,
            transitionId: step.commit.audit.transitionId,
            status: record.status,
            ...(waited ? { awaitedConfirmation: true } : {}),
          });
        }
      }

      for (const step of steps) {
        if (step.call !== "migrate") continue;
        const hash = step.commit.audit.mappingHash;
        if (typeof hash === "string" && step.mapping) mappings[hash] = step.mapping;
        const ref = step.ctx.contextRefs["mowa.migration"];
        const batchHash = typeof ref === "string" ? /^batch=([0-9a-f]{64});/.exec(ref)?.[1] : undefined;
        if (batchHash && step.migrationBatch) migrationBatches[batchHash] = step.migrationBatch;
      }

      sessions.push({
        sessionId,
        steps: steps.map(({ call, event, facts, ctx, commit }) =>
          call === "advance" ? { call, event, facts, ctx, commit } : { call, event, ctx, commit }
        ),
      });
    }

    const anchors: BundleAnchor[] = [];
    if (this.storage.getAnchors) {
      for (const sessionId of sessionIds) anchors.push(...(await this.storage.getAnchors(sessionId)));
    }

    return {
      format: "mowa.verification-bundle/1",
      kernelVersion: this.kernel.getVersion(),
      flows,
      sessions,
      contextData,
      // Omitted when empty, so bundles without anchors or effects are unchanged.
      ...(anchors.length > 0 ? { anchors } : {}),
      ...(effectStatuses.length > 0 ? { effectStatuses } : {}),
      ...(Object.keys(mappings).length > 0 ? { mappings } : {}),
      ...(Object.keys(migrationBatches).length > 0 ? { migrationBatches } : {}),
    };
  }

  /**
   * Stores anchors from an issuer (docs/anchoring.md), so that exported bundles carry
   * them. Each anchor must fit this host's records: its session exists, and the step at
   * its version has its `resultHash`. Its inclusion path and signatures are not checked
   * here: verifiers check every anchor in full, with the keys they trust. All anchors
   * are checked before any is stored; an anchor already stored is skipped.
   */
  async importAnchors(input: unknown[]): Promise<{ imported: number; unchanged: number }> {
    const save = this.storage.saveAnchor?.bind(this.storage);
    const load = this.storage.getAnchors?.bind(this.storage);
    if (!save || !load) throw new Error("This storage does not support anchors (saveAnchor, getAnchors).");
    if (!Array.isArray(input)) throw new AnchorImportError(0, "expected an array of anchors");

    const fresh: BundleAnchor[] = [];
    let unchanged = 0;
    const seen = new Set<string>();
    for (const [i, raw] of input.entries()) {
      const problem = anchorShapeProblem(raw);
      if (problem) throw new AnchorImportError(i, problem);
      const anchor = structuredClone(raw) as BundleAnchor;
      const steps = await this.storage.getSteps(anchor.sessionId);
      if (steps.length === 0) throw new AnchorImportError(i, `no session '${anchor.sessionId}' in this host`);
      const step = steps.find((s) => s.version === anchor.version);
      if (!step) throw new AnchorImportError(i, `session '${anchor.sessionId}' has no step ${anchor.version}`);
      if (step.commit.audit.resultHash !== anchor.resultHash) {
        throw new AnchorImportError(i, `step ${anchor.version} of '${anchor.sessionId}' has a different resultHash: the anchor is for another history`);
      }
      const key = anchorKey(anchor);
      const stored = (await load(anchor.sessionId)).find((a) => anchorKey(a) === key);
      if (stored) {
        if (JSON.stringify(canonicalOrder(stored)) !== JSON.stringify(canonicalOrder(anchor))) {
          throw new AnchorImportError(i, "a different anchor for the same session, step, log and tree is already stored");
        }
        unchanged += 1;
        continue;
      }
      if (seen.has(key)) {
        unchanged += 1;
        continue;
      }
      seen.add(key);
      fresh.push(anchor);
    }
    for (const anchor of fresh) await save(anchor);
    return { imported: fresh.length, unchanged };
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const isIndex = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** Shape only; no hashing (that is the verifier's job). Null when the shape is right. */
function anchorShapeProblem(x: unknown): string | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return "not an object";
  const a = x as Record<string, unknown>;
  const cp = a.checkpoint as Record<string, unknown> | undefined;
  if (a.type !== "mowa.anchor/1") return "type must be 'mowa.anchor/1'";
  if (typeof a.sessionId !== "string" || !a.sessionId) return "sessionId must be a non-empty string";
  if (!isIndex(a.version)) return "version must be a non-negative safe integer";
  if (typeof a.resultHash !== "string" || !HEX64.test(a.resultHash)) return "resultHash must be 64 lowercase hex characters";
  if (!isIndex(a.leafIndex)) return "leafIndex must be a non-negative safe integer";
  if (!Array.isArray(a.inclusionPath) || !a.inclusionPath.every((h) => typeof h === "string" && HEX64.test(h))) {
    return "inclusionPath must be an array of 64-character hex strings";
  }
  if (typeof cp !== "object" || cp === null || cp.type !== "mowa.anchor-checkpoint/1") return "checkpoint type must be 'mowa.anchor-checkpoint/1'";
  if (typeof cp.origin !== "string" || !cp.origin) return "checkpoint origin must be a non-empty string";
  if (!isIndex(cp.treeSize) || !isIndex(cp.time)) return "checkpoint treeSize and time must be non-negative safe integers";
  if (typeof cp.rootHash !== "string" || !HEX64.test(cp.rootHash)) return "checkpoint rootHash must be 64 lowercase hex characters";
  if (!Array.isArray(a.signatures) || a.signatures.length === 0) return "signatures must be a non-empty array";
  for (const sig of a.signatures as unknown[]) {
    const s = sig as Record<string, unknown>;
    if (typeof s !== "object" || s === null || typeof s.keyId !== "string" || typeof s.signature !== "string") {
      return "each signature must be { keyId, signature }";
    }
  }
  return null;
}

/** Same content, same key order: for comparing two stored copies. */
function canonicalOrder(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canonicalOrder);
  if (x && typeof x === "object") {
    return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canonicalOrder((x as Record<string, unknown>)[k])]));
  }
  return x;
}
