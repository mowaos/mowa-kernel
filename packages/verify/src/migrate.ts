// Migration preview (docs/migration.md, draft): where would open cases land under a new
// flow, by an explicit state mapping, and what could happen next? Simulated: the
// recorded migration operation doesn't exist yet, so this works on a copy of each case's
// session and records nothing. Browser-safe: no file system, no clock; the kernel is
// passed in, as with verifyBundle.
import { canon } from "./spec-hash.js";
import type { BundleStep, WasmBindings } from "./types.js";
import { DiffInputError, type DiffOutcome } from "./diff.js";
import { asSimulated, bundleSessions, describeOutcome, isTerminal, loadCandidate, outcomeOf } from "./replay-common.js";

export const MIGRATION_MAPPING_FORMAT = "mowa.migration-mapping/1-draft";
export const MIGRATION_PREVIEW_FORMAT = "mowa.migration-preview/1-draft";

export interface MigrationMapping {
  type: typeof MIGRATION_MAPPING_FORMAT;
  from: { flowHash: string; format?: string };
  to: { flowHash: string; format?: string };
  states: Record<string, string>;
}

export type PreviewResult = "moves" | "moves-changed" | "attention" | "refused-unmapped" | "refused-target" | "refused-kernel";

/** One way out of a state: who may take it, and what the kernel says on the last recorded facts. */
export interface PreviewMove {
  eventType: string;
  actors: string[];
  outcome: DiffOutcome;
}

export interface PreviewCase {
  sessionId: string;
  caseId: string;
  /** The session version the preview starts from (its last recorded step). */
  version: number;
  fromState: string;
  /** The mapped state; null when the case is refused. */
  toState: string | null;
  result: PreviewResult;
  /** Why a case needs attention or was refused. */
  reasons: string[];
  before: PreviewMove[];
  after: PreviewMove[];
}

export interface PreviewGroup {
  result: PreviewResult;
  fromState: string;
  toState: string | null;
  reasons: string[];
  count: number;
  cases: { sessionId: string; caseId: string; version: number }[];
}

export interface MigrationPreviewReport {
  format: typeof MIGRATION_PREVIEW_FORMAT;
  /**
   * False when the kernel has `migrate` (since 0.15): each case then moves by the real
   * operation, as a dry run, and nothing is recorded. True with an older kernel: the move
   * is simulated by copying the session.
   */
  simulated: boolean;
  from: { flowId: string; version: string; flowHash: string };
  to: { flowId: string; version: string; flowHash: string };
  kernel: { version: string; format: string | null };
  /** The time the next moves were evaluated at (milliseconds since the epoch). */
  asOf: number;
  baselineVerified: boolean;
  /** False when any case was refused or needs attention. */
  ok: boolean;
  totals: {
    open: number;
    moves: number;
    movesChanged: number;
    attention: number;
    refusedUnmapped: number;
    refusedTarget: number;
    /** Cases the kernel's migrate refuses for another reason (format, workflow, time), with its code. */
    refusedKernel: number;
    closed: number;
    otherFlow: number;
  };
  groups: PreviewGroup[];
  cases: PreviewCase[];
  notes: string[];
  /** Mapped states the new flow no longer has: old name → new name. Moves into them count as moves into the new name. */
  renamed: Record<string, string>;
}

export interface MigrationPreviewOptions {
  /** Evaluate next moves at this time. Default: the latest recorded `asOf` in the bundles. */
  asOf?: number;
  /** Set only if every bundle passed verifyBundle first. */
  baselineVerified?: boolean;
}

type Flow = Record<string, unknown>;
type Node = { terminal?: unknown; onEnter?: { kind: string }[]; transitions?: Record<string, { allowedActors?: string[]; guard?: unknown }> };

const nodesOf = (flow: Flow) => (flow.nodes ?? {}) as Record<string, Node>;

/** Checks a mapping's shape. Throws DiffInputError when it is malformed. */
export function parseMapping(input: unknown): MigrationMapping {
  const m = input as Partial<MigrationMapping> | null;
  if (!m || typeof m !== "object" || Array.isArray(m) || m.type !== MIGRATION_MAPPING_FORMAT) {
    throw new DiffInputError(`The mapping must be a JSON object with "type": "${MIGRATION_MAPPING_FORMAT}".`);
  }
  for (const side of ["from", "to"] as const) {
    const v = m[side] as { flowHash?: unknown; format?: unknown } | undefined;
    if (!v || typeof v !== "object" || typeof v.flowHash !== "string" || !/^[0-9a-f]{64}$/.test(v.flowHash)) {
      throw new DiffInputError(`The mapping's "${side}.flowHash" must be a 64-character hex hash.`);
    }
    if (v.format !== undefined && typeof v.format !== "string") throw new DiffInputError(`The mapping's "${side}.format" must be a string.`);
  }
  if (!m.states || typeof m.states !== "object" || Array.isArray(m.states) || Object.keys(m.states).length === 0) {
    throw new DiffInputError('The mapping\'s "states" must be a non-empty object: old state → new state.');
  }
  for (const [k, v] of Object.entries(m.states)) {
    if (typeof v !== "string" || v === "") throw new DiffInputError(`The mapping for state '${k}' must be a state name.`);
  }
  for (const k of Object.keys(m)) {
    if (!["type", "from", "to", "states"].includes(k)) throw new DiffInputError(`The mapping has an unknown field '${k}'.`);
  }
  return m as MigrationMapping;
}

function readsStateAge(guard: unknown): boolean {
  if (!guard || typeof guard !== "object") return false;
  const g = guard as { op?: unknown; args?: unknown; guard?: unknown };
  if (g.op === "state_age") return true;
  return Object.values(g).some((v) => (Array.isArray(v) ? v.some(readsStateAge) : typeof v === "object" && readsStateAge(v)));
}

/**
 * The old flow's moves with renamed targets translated: a state the new flow no longer has,
 * listed in the mapping, counts as its mapped state, so a rename isn't a change. A state
 * both flows have is compared as it is, even if the mapping moves open cases out of it.
 */
function throughMapping(moves: PreviewMove[], renamed: Record<string, string>): PreviewMove[] {
  return moves.map((m) => ("toState" in m.outcome && renamed[m.outcome.toState] !== undefined ? { ...m, outcome: { ...m.outcome, toState: renamed[m.outcome.toState]! } } : m));
}

/** Every way out of `state` in `flow`, each tried once on the kernel with the first allowed actor. */
function movesFrom(session: Record<string, unknown>, flow: Flow, simulated: Flow, facts: unknown, ctx: Record<string, unknown>, asOf: number, wasm: WasmBindings): PreviewMove[] {
  const node = nodesOf(flow)[String(session.state)];
  const transitions = node?.transitions ?? {};
  return Object.keys(transitions)
    .sort()
    .map((eventType) => {
      const actors = [...(transitions[eventType]!.allowedActors ?? [])];
      const id = `preview-${String(session.caseId)}-${eventType}`;
      const event = { id, type: eventType, source: "migration-preview", caseId: session.caseId, timestamp: asOf, idempotencyKey: id, actor: { type: actors[0] ?? "SYSTEM", id: "preview" }, payload: {} };
      const out = JSON.parse(wasm.advanceJson(JSON.stringify({ session, event, flow: simulated, facts, ctx: { ...ctx, asOf } }))) as {
        status: string;
        commit?: BundleStep["commit"];
        error?: { code?: string };
      };
      const outcome: DiffOutcome = out.status === "OK" && out.commit ? outcomeOf(out.commit, simulated) : { refusal: out.error?.code ?? out.status };
      return { eventType, actors, outcome };
    });
}

/**
 * Preview moving the open cases in `bundles` to `candidateFlow` by `mapping`. Simulated:
 * nothing is recorded. Throws DiffInputError on bad input (docs/migration.md, section 5).
 */
export function previewMigration(
  bundles: unknown[],
  candidateFlow: unknown,
  mapping: unknown,
  wasm: WasmBindings,
  options: MigrationPreviewOptions = {}
): MigrationPreviewReport {
  const map = parseMapping(mapping);
  const { candidate, simulated, flowHash } = loadCandidate(candidateFlow, wasm);
  if (map.to.flowHash !== flowHash) {
    throw new DiffInputError(`The mapping's "to.flowHash" (${map.to.flowHash.slice(0, 12)}…) is not the new flow's hash (${flowHash.slice(0, 12)}…).`);
  }
  const loaded = bundles.map((b, i) => bundleSessions(b, i));
  const oldFlow = loaded.map((b) => b.flows[map.from.flowHash]).find(Boolean);
  if (!oldFlow) throw new DiffInputError(`No bundle holds the mapping's "from" flow (${map.from.flowHash.slice(0, 12)}…).`);
  if (oldFlow.id !== candidate.id) {
    throw new DiffInputError(`A migration can't change the workflow id ('${String(oldFlow.id)}' → '${String(candidate.id)}'): that is a new workflow.`);
  }
  if (map.from.flowHash === map.to.flowHash) throw new DiffInputError("The mapping's old and new flow are the same.");
  const oldNodes = nodesOf(oldFlow);
  const newNodes = nodesOf(candidate);
  for (const k of Object.keys(map.states)) {
    if (!oldNodes[k]) throw new DiffInputError(`The mapping names state '${k}', which the old flow doesn't have.`);
    if (oldNodes[k]!.terminal === true) throw new DiffInputError(`The mapping names state '${k}', which is terminal in the old flow: closed cases don't move.`);
  }
  const oldSimulated = asSimulated(oldFlow);
  const renamed = Object.fromEntries(Object.entries(map.states).filter(([old]) => !newNodes[old]));

  let asOf = options.asOf;
  if (asOf === undefined) {
    asOf = Number.MIN_SAFE_INTEGER;
    for (const b of loaded) for (const s of b.sessions) for (const st of s.steps ?? []) asOf = Math.max(asOf, Number((st.ctx as { asOf?: unknown })?.asOf ?? asOf));
    if (asOf === Number.MIN_SAFE_INTEGER) throw new DiffInputError("The bundles hold no steps.");
  }
  if (!Number.isSafeInteger(asOf)) throw new DiffInputError("asOf must be an integer number of milliseconds.");

  const notes: string[] = [];
  const kernelFormat = wasm.recordFormat?.() ?? null;
  const dryRun = typeof wasm.migrateJson === "function";
  if (!dryRun && map.to.format !== undefined && map.to.format !== kernelFormat) {
    notes.push(`The mapping moves cases to format ${map.to.format}; this kernel writes ${String(kernelFormat)}, so the format change is not simulated.`);
  }

  const totals = { open: 0, moves: 0, movesChanged: 0, attention: 0, refusedUnmapped: 0, refusedTarget: 0, refusedKernel: 0, closed: 0, otherFlow: 0 };
  const cases: PreviewCase[] = [];
  for (const b of loaded) {
    for (const s of b.sessions) {
      const steps = s.steps ?? [];
      const last = steps[steps.length - 1];
      if (!last) continue;
      const session = last.commit.newSession as Record<string, unknown>;
      if (session.flowHash !== map.from.flowHash || (map.from.format !== undefined && session.format !== map.from.format)) {
        totals.otherFlow += 1;
        continue;
      }
      const fromState = String(session.state);
      if (isTerminal(oldFlow, fromState)) {
        totals.closed += 1;
        continue;
      }
      totals.open += 1;
      const factsStep = [...steps].reverse().find((st) => st.facts && Object.keys((st.facts as { facts?: object }).facts ?? {}).length > 0);
      const facts = factsStep?.facts ?? { facts: {} };
      const ctx = { ...(last.ctx as Record<string, unknown>) };
      const before = movesFrom(session, oldFlow, oldSimulated, facts, ctx, asOf, wasm);
      const base = { sessionId: String(s.sessionId), caseId: String(session.caseId), version: Number(session.version), fromState, before };

      const target = map.states[fromState];
      if (target === undefined) {
        totals.refusedUnmapped += 1;
        cases.push({ ...base, toState: null, result: "refused-unmapped", reasons: [`'${fromState}' is not in the mapping`], after: [] });
        continue;
      }
      const node = newNodes[target];
      if (!node || node.terminal === true) {
        totals.refusedTarget += 1;
        cases.push({ ...base, toState: null, result: "refused-target", reasons: [node ? `'${target}' is terminal in the new flow` : `the new flow has no state '${target}'`], after: [] });
        continue;
      }
      // With migrate (since 0.15), the kernel's own operation, as a dry run: it enforces
      // decision D9 itself. Before, a simulation of it: keep stateEnteredAt and variables,
      // version + 1, no onEnter effects.
      let moved: Record<string, unknown>;
      if (dryRun) {
        const at = Math.max(asOf, Number(session.updatedAt ?? asOf));
        const event = {
          id: `preview-${String(s.sessionId)}`,
          type: "mowa.migrate",
          source: "mowa-verify.migrate-preview",
          caseId: session.caseId,
          timestamp: at,
          idempotencyKey: `preview-${String(s.sessionId)}`,
          actor: { type: "HUMAN", id: "preview" },
          payload: {},
        };
        const out = JSON.parse(
          wasm.migrateJson!(JSON.stringify({ session, event, oldFlow: oldSimulated, newFlow: simulated, mapping, ctx: { asOf: at, contextRefs: {} } }))
        ) as { status: string; commit?: { newSession: Record<string, unknown> }; error?: { code?: string } };
        if (out.status !== "OK" || !out.commit) {
          const code = out.error?.code ?? out.status;
          totals.refusedKernel += 1;
          cases.push({ ...base, toState: null, result: "refused-kernel", reasons: [`the kernel's migrate refuses it: ${code}`], after: [] });
          continue;
        }
        moved = out.commit.newSession;
      } else {
        moved = { ...session, flowHash, workflowVersion: candidate.version, state: target, version: Number(session.version) + 1 };
      }
      const after = movesFrom(moved, candidate, simulated, facts, ctx, asOf, wasm);
      const mappedBefore = throughMapping(before, renamed);
      const reasons: string[] = [];
      const gone = before.map((m) => m.eventType).filter((ev) => !after.some((a) => a.eventType === ev));
      if (target !== fromState && gone.length > 0) {
        reasons.push(`moving '${fromState}' to '${target}' skips what the case was waiting for: ${gone.join(", ")} no longer possible`);
      }
      if (target !== fromState && (node.onEnter ?? []).length > 0) reasons.push(`'${target}' has entry effects that a migration does not send: ${node.onEnter!.map((e) => e.kind).join(", ")}`);
      if (target !== fromState && Object.values(node.transitions ?? {}).some((t) => readsStateAge(t.guard))) {
        reasons.push(`'${target}' has a time guard; its clock keeps counting from when the case entered '${fromState}'`);
      }
      let result: PreviewResult;
      if (reasons.length > 0) {
        result = "attention";
        totals.attention += 1;
      } else if (canon(mappedBefore) === canon(after)) {
        result = "moves";
        totals.moves += 1;
      } else {
        result = "moves-changed";
        totals.movesChanged += 1;
      }
      cases.push({ ...base, toState: target, result, reasons, after });
    }
  }
  cases.sort((a, b) => a.sessionId.localeCompare(b.sessionId));

  const groups = new Map<string, PreviewGroup>();
  for (const c of cases) {
    const key = canon([c.result, c.fromState, c.toState, c.reasons]);
    let g = groups.get(key);
    if (!g) {
      g = { result: c.result, fromState: c.fromState, toState: c.toState, reasons: c.reasons, count: 0, cases: [] };
      groups.set(key, g);
    }
    g.count += 1;
    g.cases.push({ sessionId: c.sessionId, caseId: c.caseId, version: c.version });
  }
  const order: PreviewResult[] = ["refused-unmapped", "refused-target", "refused-kernel", "attention", "moves-changed", "moves"];
  const sorted = [...groups.values()].sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result) || b.count - a.count || a.fromState.localeCompare(b.fromState));

  return {
    format: MIGRATION_PREVIEW_FORMAT,
    simulated: !dryRun,
    from: { flowId: String(oldFlow.id), version: String(oldFlow.version), flowHash: map.from.flowHash },
    to: { flowId: String(candidate.id), version: String(candidate.version), flowHash },
    kernel: { version: wasm.kernelVersion(), format: kernelFormat },
    asOf,
    baselineVerified: options.baselineVerified === true,
    ok: totals.refusedUnmapped + totals.refusedTarget + totals.refusedKernel + totals.attention === 0,
    totals,
    groups: sorted,
    cases,
    notes,
    renamed,
  };
}

/** Human-readable lines for a migration preview. */
export function formatMigrationPreview(r: MigrationPreviewReport): string[] {
  const t = r.totals;
  const refused = t.refusedUnmapped + t.refusedTarget + (t.refusedKernel ?? 0);
  const mode = r.simulated ? "simulated" : "dry run";
  const lines = [
    `${r.ok ? "PASS" : "REVIEW"} (${mode}): ${t.open} open case(s) of ${r.from.flowId}, ${r.from.version} → ${r.to.version} (${r.to.flowHash.slice(0, 12)}…), next moves at ${new Date(r.asOf).toISOString()}`,
    `${t.moves} move, ${t.movesChanged} move with changed next steps, ${t.attention} need attention, ${refused} refused; ${t.closed} closed and ${t.otherFlow} on another flow left out`,
  ];
  if (!r.baselineVerified) lines.push("The bundles were not verified first: the cases are only what the files claim.");
  for (const n of r.notes) lines.push(n);
  for (const g of r.groups) {
    lines.push("");
    lines.push(`${g.count} × ${g.result}: ${g.fromState} → ${g.toState ?? "stays"}`);
    for (const why of g.reasons) lines.push(`    ${why}`);
    const sample = r.cases.find((c) => c.sessionId === g.cases[0]!.sessionId)!;
    if (g.result === "moves-changed" || g.result === "attention") {
      const before = new Map(throughMapping(sample.before, r.renamed).map((m) => [m.eventType, m]));
      const after = new Map(sample.after.map((m) => [m.eventType, m]));
      for (const ev of [...new Set([...before.keys(), ...after.keys()])].sort()) {
        const b = before.get(ev);
        const a = after.get(ev);
        if (canon(b ?? null) === canon(a ?? null)) continue;
        const show = (m?: PreviewMove) => (m ? `${m.actors.join("/")}: ${describeOutcome(m.outcome)}` : "gone");
        lines.push(`    ${ev}  ${b ? show(b) : "new"} → ${a ? show(a) : "gone"}`);
      }
    }
    for (const c of g.cases.slice(0, 5)) lines.push(`    ${c.caseId} (session ${c.sessionId}, step ${c.version})`);
    if (g.cases.length > 5) lines.push(`    … and ${g.cases.length - 5} more`);
  }
  lines.push("");
  lines.push(
    (r.simulated
      ? "Simulated: nothing is recorded or signed."
      : "Dry run of the kernel's migrate: nothing is recorded or signed, and approvals are not checked.") +
      " Next moves use the last recorded facts; a real step uses the host's facts at the time."
  );
  return lines;
}
