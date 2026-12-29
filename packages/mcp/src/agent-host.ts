// The host the MCP server and the review commands share. It holds the rules of the host
// contract (docs/host-contract.md, section 7) for agents:
//   - the host sets the actor: an agent is always actor type "AI";
//   - the host supplies the facts (from a file a person controls), never the agent;
//   - the host supplies the time (asOf);
//   - effects wait for a person (AWAIT_CONFIRMATION) unless a handler is configured.
// It knows nothing about MCP; server.ts maps tools and resources onto it.
import type { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";

import {
  CasConflictError,
  FlowHashMismatchError,
  KernelExecutionError,
  MowaBrowserHost,
  OutboxDispatcher,
  StaleSessionError,
  UnsupportedFormatError,
  ValidationError,
  WasmKernelBridge,
  type ActorRef,
  type BundleAnchor,
  type Commit,
  type EffectExecutionResult,
  type FactValue,
  type FlowDefinition,
  type OutboxRecord,
  type StepRecord,
  type VerificationBundle,
  type WasmKernelModule,
  type WorkflowSession,
} from "@mowaos/host-browser";

import {
  buildMigrationBatch,
  checkPersonSignature,
  effectDecisionMessage,
  mappingHashOf,
  migrationSignatureMessage,
  PERSON_KEY_REF,
  PERSON_SIG_REF,
  personSignatureMessage,
  type PersonKey,
} from "@mowaos/verify";

import type { PersonSigner } from "./person-key.js";
import { SqliteStorage, type EffectSignature, type StepMeta } from "./sqlite-storage.js";

/** Proof that an effect was decided by the kernel: hand it to whatever carries the effect out. */
export interface EffectReceipt {
  effectId: string;
  kind: string;
  caseId: string;
  transitionId: string;
  flowHash: string;
  decisionHash: string;
  resultHash: string;
}

export type EffectHandler = (record: OutboxRecord, receipt: EffectReceipt) => Promise<EffectExecutionResult>;

export interface AgentHostOptions {
  db: DatabaseSync;
  kernel: WasmKernelModule;
  /** Kernels of older record formats, for cases started under them (since 0.14). */
  olderKernels?: WasmKernelModule[];
  /** Flow for new cases. Optional for the review commands, which use each case's pinned flow. */
  flow?: FlowDefinition;
  /** JSON file of facts ({ "check:x": "PASS" }), read on every decision. */
  factsPath?: string;
  /** Effect handlers by kind. Kinds without one wait for a person (AWAIT_CONFIRMATION). */
  effects?: Record<string, EffectHandler>;
  now?: () => number;
  newId?: () => string;
  /**
   * The people file's keys (docs/person-signatures.md). When given, every step by a
   * person, and every confirm and reject, must be signed by a key listed for them.
   */
  people?: PersonKey[];
}

export interface Refusal {
  ok: false;
  code: string;
  message: string;
  details?: unknown;
  /** The case as it is now, when there is one, so the caller can recover. */
  current?: CaseView;
}

export interface Action {
  event: string;
  to: string;
  /** Present when the move depends on facts; where the case goes if they fail. */
  onGuardFail?: string;
  guarded: boolean;
}

export interface CaseView {
  caseId: string;
  workflow: string;
  state: string;
  terminal: boolean;
  version: number;
  /** Pass this back as `expect` to act only if nothing changed in between. */
  expect: string;
  /** Moves the given actor may propose now. */
  actions: Action[];
  /** Moves only others (for an agent: people) can make now. */
  waitingFor: { event: string; to: string; allowedActors: string[] }[];
  /** Effects waiting for a person to confirm. */
  awaitingConfirmation: { effectId: string; kind: string; payload: unknown }[];
  /** Facts the host currently supplies. Read-only: they come from the host, not the caller. */
  facts: Record<string, FactValue>;
}

export interface Committed {
  ok: true;
  case: CaseView;
  step: {
    version: number;
    event: string;
    from: string | null;
    to: string;
    guardFailed: boolean;
    decisionHash: string;
    resultHash: string;
    effects: { effectId: string; kind: string; status: string }[];
  };
}

export const AGENT_ACTOR_TYPE = "AI";

type Awaitable<T> = T | Promise<T>;

export interface CaseSummary {
  caseId: string;
  workflow: string;
  state: string;
  version: number;
}

/**
 * What McpServer needs from a host (since 0.9.0). AgentHost is the local one, on
 * SQLite; a remote server implements the same methods over its own storage.
 */
export interface McpHost {
  listCases(limit?: number): Awaitable<CaseSummary[]>;
  getCase(caseId: string, actorType: string): Promise<CaseView | null>;
  startCase(params: { actor: ActorRef; payload?: unknown; meta?: StepMeta }): Promise<Committed | Refusal>;
  propose(params: { caseId: string; event: string; actor: ActorRef; payload?: unknown; expect?: string; meta?: StepMeta }): Promise<Committed | Refusal>;
  history(caseId: string): Promise<{ steps: StepSummary[]; effects: EffectSummary[] } | null>;
  exportBundle(caseIds: string[]): Promise<VerificationBundle>;
}
/** The host's own log. An unexpected error's text can carry internal details, so it stays here. */
function log(what: string, err: unknown): void {
  process.stderr.write(`mowa-mcp: ${what}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
}

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_PAYLOAD_BYTES = 16 * 1024;

function flowKinds(flow: FlowDefinition): string[] {
  return Object.values(flow.nodes).flatMap((n) => (n.onEnter ?? []).map((e) => e.kind));
}

export class AgentHost implements McpHost {
  readonly storage: SqliteStorage;
  private readonly host: MowaBrowserHost;
  private readonly now: () => number;
  private readonly newId: () => string;
  private flowHash: string | null = null;

  private constructor(private readonly options: AgentHostOptions) {
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomBytes(6).toString("hex"));
    this.storage = new SqliteStorage(options.db, this.now);
    const outbox = new OutboxDispatcher(this.storage);
    const kinds = new Set([...this.storage.listFlows(), ...(options.flow ? [options.flow] : [])].flatMap(flowKinds));
    for (const kind of kinds) {
      const handler = options.effects?.[kind];
      outbox.registerHandler(kind, async (record) =>
        handler ? handler(record, await this.receipt(record)) : "AWAIT_CONFIRMATION"
      );
    }
    this.host = new MowaBrowserHost(new WasmKernelBridge(options.kernel), {
      storage: this.storage,
      outboxDispatcher: outbox,
      olderKernels: (options.olderKernels ?? []).map((k) => new WasmKernelBridge(k)),
    });
  }

  static async open(options: AgentHostOptions): Promise<AgentHost> {
    const host = new AgentHost(options);
    if (options.flow) host.flowHash = (await host.host.installFlow(options.flow)).flowHash;
    return host;
  }

  kernelVersion(): string {
    return this.options.kernel.kernelVersion();
  }

  /** Facts from the host's file. The caller of a tool never supplies these. */
  readFacts(): Record<string, FactValue> {
    return this.readFactsFile().facts;
  }

  /**
   * The facts, and the SHA-256 of the exact file they were read from. Each decision
   * records that hash in `contextRefs["mowa.facts"]` as `file:<sha256>` (context-refs.md,
   * section 4), so an edited facts file shows in the record (host-contract.md, section 7).
   */
  private readFactsFile(): { facts: Record<string, FactValue>; ref?: string } {
    const path = this.options.factsPath;
    if (!path || !existsSync(path)) return { facts: {} };
    const bytes = readFileSync(path);
    const ref = `file:${createHash("sha256").update(bytes).digest("hex")}`;
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Facts file ${path} must hold a JSON object.`);
    for (const [k, v] of Object.entries(raw)) {
      const ok = typeof v === "string" || (typeof v === "number" && Number.isSafeInteger(v));
      if (!ok) throw new Error(`Fact '${k}' in ${path} must be a string status or an integer.`);
    }
    return { facts: raw as Record<string, FactValue>, ref };
  }

  private makeEvent(caseId: string, type: string, actor: ActorRef, payload: Record<string, unknown>) {
    return {
      id: `ev-${this.newId()}`,
      type,
      source: "mowa-mcp",
      caseId,
      timestamp: this.now(),
      idempotencyKey: `ik-${this.newId()}`,
      actor,
      payload,
    };
  }

  private async settle(): Promise<void> {
    // The host dispatches the outbox in the background after a commit; finish it here so
    // the answer shows settled effect statuses.
    await new Promise((r) => setTimeout(r, 0));
    await this.host.getOutbox().dispatchPending();
  }

  private refusal(err: unknown, current?: CaseView): Refusal {
    if (err instanceof KernelExecutionError) {
      const details = err.details as { error?: { code?: string } ; reason?: string };
      const code = details?.error?.code ?? err.status;
      return { ok: false, code, message: describe(code, details), details: details?.error ?? details, current };
    }
    if (err instanceof StaleSessionError || err instanceof CasConflictError) {
      return { ok: false, code: "STALE", message: "Someone else acted on this case at the same moment. Read it again.", current };
    }
    if (err instanceof ValidationError) {
      return { ok: false, code: "BAD_REQUEST", message: err.message, current };
    }
    if (err instanceof UnsupportedFormatError || err instanceof FlowHashMismatchError) {
      return { ok: false, code: "HOST_ERROR", message: err.message, current }; // found before anything is written
    }
    // Storage can fail after it has written, so this never says that nothing was recorded.
    log("unexpected error", err);
    const message = "The host failed, and it is not known whether the step was recorded. Do not send it again: read the case first.";
    return { ok: false, code: "HOST_ERROR", message, current };
  }

  private checkPayload(payload: unknown): { value: Record<string, unknown> } | Refusal {
    if (payload === undefined) return { value: {} };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, code: "BAD_REQUEST", message: "payload must be a JSON object." };
    }
    if (JSON.stringify(payload).length > MAX_PAYLOAD_BYTES) {
      return { ok: false, code: "BAD_REQUEST", message: `payload is larger than ${MAX_PAYLOAD_BYTES} bytes.` };
    }
    return { value: payload as Record<string, unknown> };
  }

  /** Start a new case on the configured flow. The case id is minted here. */
  async startCase(params: { actor: ActorRef; payload?: unknown; meta?: StepMeta }): Promise<Committed | Refusal> {
    if (!this.flowHash) return { ok: false, code: "NO_FLOW", message: "This host has no flow for new cases (start it with --flow)." };
    const payload = this.checkPayload(params.payload);
    if (!("value" in payload)) return payload;
    const caseId = `case-${this.newId()}`;
    const event = this.makeEvent(caseId, "CASE_STARTED", params.actor, payload.value);
    try {
      const commit = await this.host.startSession({
        sessionId: caseId,
        event,
        flowHash: this.flowHash,
        ctx: { asOf: event.timestamp, contextRefs: {} },
      });
      return await this.committed(commit, params.actor.type, params.meta);
    } catch (err) {
      return this.refusal(err);
    }
  }

  /** Propose an event on a case, as the given actor, with the host's current facts. */
  async propose(params: {
    caseId: string;
    event: string;
    actor: ActorRef;
    payload?: unknown;
    expect?: string;
    meta?: StepMeta;
    /** A person's key, to sign the step (docs/person-signatures.md). Never an agent's. */
    signer?: PersonSigner;
  }): Promise<Committed | Refusal> {
    if (!ID.test(params.caseId)) return { ok: false, code: "BAD_REQUEST", message: "caseId is not a valid case id." };
    if (!ID.test(params.event)) return { ok: false, code: "BAD_REQUEST", message: "event must be an event name, such as APPROVE." };
    const session = await this.storage.getSession(params.caseId);
    if (!session) return { ok: false, code: "UNKNOWN_CASE", message: `No case '${params.caseId}'. Start one, or list cases.` };
    const current = await this.view(session, params.actor.type);
    if (params.expect !== undefined && params.expect !== session.lastResultHash) {
      return {
        ok: false,
        code: "STALE",
        message: "The case changed since you last read it. Nothing was done. Here is the case as it is now.",
        current,
      };
    }
    const payload = this.checkPayload(params.payload);
    if (!("value" in payload)) return { ...payload, current };
    let facts: Record<string, FactValue>;
    let factsRef: string | undefined;
    try {
      ({ facts, ref: factsRef } = this.readFactsFile());
    } catch (err) {
      return { ok: false, code: "HOST_FACTS_INVALID", message: (err as Error).message, current };
    }
    const event = this.makeEvent(params.caseId, params.event, params.actor, payload.value);
    const contextRefs: Record<string, string> = factsRef ? { "mowa.facts": factsRef } : {};
    // The person signs the event and the state they acted on: this session, and its latest result hash.
    const signed = await this.signStep(event, params.actor, params.signer, { sessionId: session.id, prevResultHash: session.lastResultHash ?? null });
    if (!signed.ok) return { ...signed, current };
    Object.assign(contextRefs, signed.refs);
    try {
      const commit = await this.host.advanceSession({
        sessionId: params.caseId,
        event,
        facts: { facts },
        ctx: { asOf: event.timestamp, contextRefs },
        // Checked again under the case's lock: the check above only answers early. A signature
        // covers the state it was made on, so a signed step needs that state too.
        expectedResultHash: params.expect ?? (params.signer ? (session.lastResultHash ?? undefined) : undefined),
      });
      return await this.committed(commit, params.actor.type, params.meta);
    } catch (err) {
      const raced = err instanceof StaleSessionError || err instanceof CasConflictError;
      return this.refusal(err, raced ? ((await this.getCase(params.caseId, params.actor.type)) ?? current) : current);
    }
  }

  /**
   * The step's signature refs, checked against the people file. An agent's step is never
   * signed. With a people file, a person's step must be signed by a key listed for them.
   */
  private async signStep(
    event: Record<string, unknown>,
    actor: ActorRef,
    signer: PersonSigner | undefined,
    state: { sessionId: string; prevResultHash: string | null }
  ): Promise<{ ok: true; refs: Record<string, string> } | Refusal> {
    if (actor.type === AGENT_ACTOR_TYPE) {
      if (signer) return { ok: false, code: "BAD_REQUEST", message: "An agent's step is never signed with a person's key." };
      return { ok: true, refs: {} };
    }
    if (!signer) {
      if (this.options.people) {
        return { ok: false, code: "PERSON_SIGNATURE_REQUIRED", message: "This host needs a person's step signed with their key (--key). Nothing was recorded." };
      }
      return { ok: true, refs: {} };
    }
    if (signer.actorId !== actor.id) {
      return { ok: false, code: "BAD_REQUEST", message: `The key is for ${signer.actorId}, not ${actor.id}.` };
    }
    const message = personSignatureMessage(event, state);
    const signature = signer.sign(message);
    const check = await this.checkSigner(signer, message, signature);
    if (!check.ok) return check;
    return { ok: true, refs: { [PERSON_KEY_REF]: signer.keyId, [PERSON_SIG_REF]: signature } };
  }

  /** With a people file: the key must be listed for the signer's actor id, and the signature valid. */
  private async checkSigner(signer: PersonSigner, message: Uint8Array, signature: string): Promise<{ ok: true } | Refusal> {
    const people = this.options.people;
    if (!people) return { ok: true };
    const key = people.find((k) => k.keyId === signer.keyId && k.actorId === signer.actorId);
    if (!key) {
      return { ok: false, code: "PERSON_KEY_UNTRUSTED", message: `The key ${signer.keyId.slice(0, 8)}… is not in this host's people file for ${signer.actorId}. Nothing was recorded.` };
    }
    if (!(await checkPersonSignature(key, message, signature))) {
      return { ok: false, code: "PERSON_SIGNATURE_INVALID", message: "The signature does not verify. Nothing was recorded." };
    }
    return { ok: true };
  }

  /**
   * Signs and checks a person's confirm or reject. Throws if refused; the caller keeps the
   * signature once the decision applied.
   */
  private async signEffectDecision(effectId: string, decision: "CONFIRM" | "REJECT", signer?: PersonSigner): Promise<EffectSignature> {
    if (!signer) {
      if (this.options.people) throw new Error("PERSON_SIGNATURE_REQUIRED: this host needs a confirm or reject signed with the person's key (--key).");
      // Kept unsigned: the bundle still shows the decision, and a verifier that requires signatures refuses it.
      return { effectId, decision, actorId: null, at: this.now() };
    }
    const record = await this.storage.getOutbox(effectId);
    if (!record) throw new Error(`No effect '${effectId}'.`);
    const message = effectDecisionMessage(effectId, decision, record.transitionId);
    const signature = signer.sign(message);
    const check = await this.checkSigner(signer, message, signature);
    if (!check.ok) throw new Error(`${check.code}: ${check.message}`);
    return { effectId, decision, actorId: signer.actorId, keyId: signer.keyId, signature, at: this.now() };
  }

  /**
   * The answer for a recorded step. The step stands whatever fails here, so a failure is never
   * reported as a refusal of the step. The code stays HOST_ERROR: clients already know it as
   * "the host failed, do not assume", where a new code would read as "nothing was recorded".
   */
  private async committed(commit: Commit, actorType: string, meta?: StepMeta): Promise<Committed | Refusal> {
    const { newSession: session, audit } = commit;
    try {
      if (meta && Object.keys(meta).length > 0) this.storage.saveStepMeta(audit.transitionId, meta);
    } catch (err) {
      log(`case '${session.id}' step ${session.version} is recorded, but its trace was not saved`, err);
    }
    try {
      await this.settle();
    } catch (err) {
      log(`case '${session.id}' step ${session.version} is recorded, but its effects did not settle yet`, err);
    }
    try {
      return await this.answer(commit, actorType);
    } catch (err) {
      log(`case '${session.id}' step ${session.version} is recorded, but its answer failed`, err);
      return {
        ok: false,
        code: "HOST_ERROR",
        message: `Step ${session.version} (${audit.eventType}) of case '${session.id}' was recorded, but the host failed while preparing its answer. Do not send it again: read the case.`,
        details: { recorded: true, caseId: session.id, version: session.version, resultHash: audit.resultHash },
      };
    }
  }

  private async answer(commit: Commit, actorType: string): Promise<Committed> {
    const session = commit.newSession;
    const records = new Map(this.storage.outboxForSession(session.id).map((r) => [r.outboxId, r]));
    return {
      ok: true,
      case: await this.view(session, actorType),
      step: {
        version: session.version,
        event: commit.audit.eventType,
        from: commit.audit.fromState,
        to: commit.audit.toState,
        guardFailed: commit.audit.guardFailed,
        decisionHash: commit.audit.decisionHash,
        resultHash: commit.audit.resultHash,
        effects: commit.outbox.map((e) => ({ effectId: e.id, kind: e.kind, status: records.get(e.id)?.status ?? "PENDING" })),
      },
    };
  }

  private async flowOf(session: WorkflowSession): Promise<FlowDefinition> {
    const flow = await this.storage.getFlow(session.flowHash);
    if (!flow) throw new Error(`Flow ${session.flowHash} for case '${session.id}' is not in storage.`);
    return flow;
  }

  /** What a given actor type sees on a case: its moves, everyone else's, and what waits. */
  async view(session: WorkflowSession, actorType: string): Promise<CaseView> {
    const flow = await this.flowOf(session);
    const node = flow.nodes[session.state];
    const transitions = Object.entries(node?.transitions ?? {});
    let facts: Record<string, FactValue> = {};
    try {
      const all = this.readFacts();
      const declared = flow.declaredFacts ?? {};
      facts = Object.fromEntries(Object.entries(all).filter(([k]) => Object.hasOwn(declared, k)));
    } catch {
      // An unreadable facts file is reported when someone acts; the view still works.
    }
    return {
      caseId: session.id,
      workflow: `${session.workflowId}@${session.workflowVersion}`,
      state: session.state,
      terminal: Boolean(node?.terminal),
      version: session.version,
      expect: session.lastResultHash ?? "",
      actions: transitions
        .filter(([, t]) => t.allowedActors.includes(actorType))
        .map(([event, t]) => ({
          event,
          to: t.to,
          guarded: Boolean(t.guard),
          ...(t.onGuardFail ? { onGuardFail: t.onGuardFail } : {}),
        })),
      waitingFor: transitions
        .filter(([, t]) => !t.allowedActors.includes(actorType))
        .map(([event, t]) => ({ event, to: t.to, allowedActors: t.allowedActors })),
      awaitingConfirmation: this.storage
        .outboxForSession(session.id)
        .filter((r) => r.status === "AWAIT_CONFIRMATION")
        .map((r) => ({ effectId: r.outboxId, kind: r.effect.kind, payload: r.effect.payload })),
      facts,
    };
  }

  async getCase(caseId: string, actorType: string): Promise<CaseView | null> {
    const session = ID.test(caseId) ? await this.storage.getSession(caseId) : null;
    return session ? this.view(session, actorType) : null;
  }

  /** The case's history, step by step, with each effect and its status. */
  async history(caseId: string): Promise<{ steps: StepSummary[]; effects: EffectSummary[] } | null> {
    const session = ID.test(caseId) ? await this.storage.getSession(caseId) : null;
    if (!session) return null;
    const steps = (await this.storage.getSteps(caseId)).map(summarise(this.storage));
    const effects = this.storage.outboxForSession(caseId).map((r) => ({
      effectId: r.outboxId,
      kind: r.effect.kind,
      payload: r.effect.payload,
      status: r.status,
    }));
    return { steps, effects };
  }

  listCases(limit = 50): CaseSummary[] {
    return this.storage.listSessions(limit).map((s) => ({
      caseId: s.id,
      workflow: `${s.workflowId}@${s.workflowVersion}`,
      state: s.state,
      version: s.version,
    }));
  }

  async receipt(record: OutboxRecord): Promise<EffectReceipt> {
    const audit = await this.storage.getAudit(record.transitionId);
    if (!audit) throw new Error(`No audit record for ${record.transitionId}.`);
    return {
      effectId: record.outboxId,
      kind: record.effect.kind,
      caseId: record.sessionId,
      transitionId: record.transitionId,
      flowHash: audit.flowHash,
      decisionHash: audit.decisionHash,
      resultHash: audit.resultHash,
    };
  }

  /** A person confirms an effect that waits for them. Returns its receipt. */
  async confirmEffect(effectId: string, signer?: PersonSigner): Promise<EffectReceipt> {
    const signature = await this.signEffectDecision(effectId, "CONFIRM", signer);
    await this.host.confirmEffect(effectId);
    this.keepSignature(signature, "confirmed");
    try {
      return await this.receipt((await this.storage.getOutbox(effectId)) as OutboxRecord);
    } catch (err) {
      log(`effect '${effectId}' is confirmed, but its receipt failed`, err);
      throw new Error(`Effect '${effectId}' is confirmed, but the host could not read its receipt. Do not confirm it again: look at the case.`);
    }
  }

  async rejectEffect(effectId: string, reason: string, signer?: PersonSigner): Promise<void> {
    const signature = await this.signEffectDecision(effectId, "REJECT", signer);
    await this.host.rejectEffect(effectId, reason);
    this.keepSignature(signature, "rejected");
  }

  /** The decision already applied, so a failure to keep its signature must say so. */
  private keepSignature(signature: EffectSignature, done: string): void {
    try {
      this.storage.saveEffectSignature(signature);
    } catch (err) {
      log(`effect '${signature.effectId}' is ${done}, but who decided was not saved`, err);
      throw new Error(`Effect '${signature.effectId}' is ${done}, but the record of who decided could not be saved. Do not repeat the decision; tell the host's operator.`);
    }
  }

  /**
   * Move cases to a new version of their flow by `mapping` (docs/migration.md, section 4;
   * since 0.15). For people, never for agents: there is no migrate tool. Each case is
   * approved by the signer's signature over that case (`mowa.migration-signature/1`), or,
   * with `batch`, by one signed operator batch over all of them (`mowa.migration`), with the
   * signer as the operator. Without a signer, and only on a host with no people file, the
   * steps carry no approval, and a verifier reports them as such. Cases are migrated one by
   * one; a refused case does not stop the others.
   */
  async migrate(params: {
    caseIds: string[];
    newFlow: unknown;
    mapping: Record<string, unknown>;
    actor: ActorRef;
    signer?: PersonSigner;
    batch?: boolean;
    notAfter?: number;
  }): Promise<{ results: Array<{ caseId: string } & (Committed | Refusal)>; batch?: { hash: string; size: number } }> {
    const refuse = (code: string, message: string) => ({ results: params.caseIds.map((caseId) => ({ caseId, ok: false as const, code, message })) });
    if (params.actor.type === AGENT_ACTOR_TYPE || params.actor.type === "SYSTEM") {
      return refuse("MIGRATION_ACTOR", "A migration is approved by a person or an operator, never by an agent or the system.");
    }
    if (params.signer && params.signer.actorId !== params.actor.id) {
      return refuse("BAD_REQUEST", `The key is for ${params.signer.actorId}, not ${params.actor.id}.`);
    }
    if (!params.signer && this.options.people) {
      return refuse("PERSON_SIGNATURE_REQUIRED", "This host needs a migration signed with a key (--key). Nothing was recorded.");
    }
    if (params.batch && !params.signer) return refuse("BAD_REQUEST", "A batch is signed by its operator: give a key (--key).");
    let newFlowHash: string;
    try {
      newFlowHash = (await this.host.installFlow(params.newFlow)).flowHash;
    } catch (err) {
      const refused = this.refusal(err);
      if (refused.code === "HOST_ERROR") refused.message = "The host failed while installing the new flow. No case was changed.";
      return { results: params.caseIds.map((caseId) => ({ caseId, ...refused })) };
    }
    const mappingHash = mappingHashOf(params.mapping);
    const sessions = new Map<string, WorkflowSession>();
    for (const caseId of params.caseIds) {
      const s = await this.storage.getSession(caseId);
      if (s) sessions.set(caseId, s);
    }

    // One batch over every case that exists, each at its latest step.
    let built: Awaited<ReturnType<typeof buildMigrationBatch>> | undefined;
    let signedBatch: { batch: Record<string, unknown>; keyId: string; sig: string } | undefined;
    if (params.batch && params.signer) {
      const cases = [...sessions.values()].filter((s) => s.lastResultHash).map((s) => ({ sessionId: s.id, prevResultHash: s.lastResultHash! }));
      if (cases.length === 0) return refuse("BAD_REQUEST", "None of these cases exists.");
      const formats = new Set([...sessions.values()].map((s) => s.format));
      if (formats.size !== 1) return refuse("BAD_REQUEST", "A batch moves cases of one record format: migrate the formats apart.");
      try {
        built = await buildMigrationBatch(cases, {
          operatorId: params.signer.actorId,
          mappingHash,
          fromFormat: String([...formats][0]),
          toFormat: this.options.kernel.recordFormat?.() ?? "",
          ...(params.notAfter === undefined ? {} : { notAfter: params.notAfter }),
        });
      } catch (err) {
        return refuse("BAD_REQUEST", (err as Error).message);
      }
      signedBatch = { batch: { ...built.batch }, keyId: params.signer.keyId, sig: params.signer.sign(built.message) };
      // With a people file, the operator's key must be listed in it too.
      const check = await this.checkSigner(params.signer, built.message, signedBatch.sig);
      if (!check.ok) return refuse(check.code, check.message);
    }

    const results: Array<{ caseId: string } & (Committed | Refusal)> = [];
    for (const caseId of params.caseIds) {
      const session = sessions.get(caseId);
      if (!session) {
        results.push({ caseId, ok: false, code: "UNKNOWN_CASE", message: `No case '${caseId}'.` });
        continue;
      }
      // Without a view the migration still gets its own answer: cases before it may be recorded.
      const current = await this.view(session, params.actor.type).catch(() => undefined);
      const event = this.makeEvent(caseId, "mowa.migrate", params.actor, {});
      const contextRefs: Record<string, string> = {};
      if (built && signedBatch) {
        contextRefs["mowa.migration"] = built.refs[caseId]!;
      } else if (params.signer) {
        const message = migrationSignatureMessage({ event, mappingHash, sessionId: caseId, prevResultHash: session.lastResultHash ?? null });
        const signature = params.signer.sign(message);
        const check = await this.checkSigner(params.signer, message, signature);
        if (!check.ok) {
          results.push({ caseId, ...check, current });
          continue;
        }
        contextRefs[PERSON_KEY_REF] = params.signer.keyId;
        contextRefs[PERSON_SIG_REF] = signature;
      }
      try {
        const commit = await this.host.migrateSession({
          sessionId: caseId,
          event,
          newFlowHash,
          mapping: params.mapping,
          ctx: { asOf: event.timestamp, contextRefs },
          ...(signedBatch ? { migrationBatch: signedBatch } : {}),
          // The approval, signed or not, is for the case as it was read above.
          expectedResultHash: session.lastResultHash ?? undefined,
        });
        results.push({ caseId, ...(await this.committed(commit, params.actor.type)) });
      } catch (err) {
        const raced = err instanceof StaleSessionError || err instanceof CasConflictError;
        const now = raced ? await this.getCase(caseId, params.actor.type).catch(() => null) : null;
        results.push({ caseId, ...this.refusal(err, now ?? current) });
      }
    }
    return { results, ...(built ? { batch: { hash: built.hash, size: built.batch.size } } : {}) };
  }

  /**
   * The record, with every person's confirm and reject on its effects, signed or not
   * (docs/person-signatures.md, section 4), so a verifier checks those decisions too.
   */
  async exportBundle(caseIds: string[]): Promise<VerificationBundle> {
    const bundle = await this.host.exportVerificationBundle(caseIds);
    const decisions: NonNullable<VerificationBundle["effectDecisions"]> = [];
    const byId = new Map<string, OutboxRecord>();
    for (const caseId of caseIds) {
      for (const record of this.storage.outboxForSession(caseId)) {
        byId.set(`${caseId}\n${record.outboxId}`, record);
        for (const d of this.storage.effectSignatures(record.outboxId)) {
          decisions.push({
            sessionId: caseId,
            effectId: d.effectId,
            transitionId: record.transitionId,
            decision: d.decision,
            by: d.actorId,
            at: d.at,
            ...(d.keyId && d.signature ? { personKey: d.keyId, personSig: d.signature } : {}),
          });
        }
      }
    }
    // Every effect kind without a custom handler waits for a person on this host, even if
    // its stored record was altered before export.
    const effectStatuses = bundle.effectStatuses?.map((s) => {
      const record = byId.get(`${s.sessionId}\n${s.effectId}`);
      const waitsOnHost = record ? !this.options.effects?.[record.effect.kind] : false;
      return waitsOnHost && !s.awaitedConfirmation ? { ...s, awaitedConfirmation: true } : s;
    });
    return {
      ...bundle,
      ...(effectStatuses ? { effectStatuses } : {}),
      ...(decisions.length ? { effectDecisions: decisions } : {}),
    };
  }

  /** Stores issued anchors, so exported bundles carry them. For people, never for agents. */
  async importAnchors(anchors: unknown[]): Promise<{ imported: number; unchanged: number }> {
    return this.host.importAnchors(anchors);
  }

  /** The anchors stored for a case. */
  async anchors(caseId: string): Promise<BundleAnchor[]> {
    return (await this.storage.getAnchors(caseId)) ?? [];
  }
}

export interface StepSummary {
  version: number;
  event: string;
  actor: string;
  from: string | null;
  to: string;
  guardFailed: boolean;
  at: number;
  resultHash: string;
  traceparent?: string;
}

export interface EffectSummary {
  effectId: string;
  kind: string;
  payload: unknown;
  status: string;
}

function summarise(storage: SqliteStorage) {
  return (s: StepRecord): StepSummary => {
    const meta = storage.getStepMeta(s.transitionId);
    return {
      version: s.version,
      event: s.event.type,
      actor: `${s.event.actor.type}:${s.event.actor.id}`,
      from: s.commit.audit.fromState,
      to: s.commit.audit.toState,
      guardFailed: s.commit.audit.guardFailed,
      at: s.ctx.asOf,
      resultHash: s.commit.audit.resultHash,
      ...(meta?.traceparent ? { traceparent: meta.traceparent } : {}),
    };
  };
}

// Plain-language reasons for the kernel's refusals (docs/kernel-spec.md, section 9).
function describe(code: string, details: unknown): string {
  const e = (details as { error?: Record<string, unknown> })?.error ?? {};
  switch (code) {
    case "UNAUTHORIZED":
      return `Refused: actor type ${String(e.actor)} may not do ${String(e.key)} here. Nothing was recorded.`;
    case "START_UNAUTHORIZED":
      return `Refused: actor type ${String(e.actor)} may not start a case on this flow.`;
    case "NO_TRANSITION":
      return `Refused: there is no ${String(e.key)} from state ${String(e.state)}. List the actions to see what is possible.`;
    case "SESSION_TERMINAL":
      return `Refused: the case has ended (state ${String(e.state)}).`;
    case "MISSING_REQUIRED_FACT":
      return `Refused: the host has not supplied fact '${String(e.fact)}'. Only a person can set facts.`;
    case "INVALID_FACT_STATUS":
      return `Refused: the host's fact '${String(e.fact)}' has a status the flow does not allow. A person must fix the facts.`;
    case "GUARD_NOT_SATISFIED":
      return "Refused: the conditions for this move are not met, and the flow has no fallback.";
    default:
      return `Refused by the kernel: ${code}.`;
  }
}
