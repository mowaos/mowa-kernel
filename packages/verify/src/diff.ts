// Replay diff (docs/replay-diff.md, draft): re-run recorded cases under a candidate flow
// and report which outcomes would differ. Browser-safe: no file system, no clock; the
// kernel is passed in, as with verifyBundle.
import { canon } from "./spec-hash.js";
import type { BundleStep, WasmBindings } from "./types.js";

export const DIFF_REPORT_FORMAT = "mowa.diff-report/1-draft";
export const DIFF_EXPECTATIONS_FORMAT = "mowa.diff-expectations/1-draft";

/** An accepted step's outcome, or a refusal (docs/replay-diff.md, section 4). */
export type DiffOutcome =
  | { toState: string; guardFailed: boolean; terminal: boolean; effects: { kind: string; payload: unknown }[] }
  | { refusal: string };

export type DiffResult = "unchanged" | "changed" | "needs-facts" | "refused" | "not-applicable";

export interface DiffCaseRef {
  sessionId: string;
  caseId: string;
  version: number;
}

export interface DiffGroup {
  result: "changed" | "needs-facts" | "refused";
  fromState: string | null;
  eventType: string;
  was: DiffOutcome;
  now: DiffOutcome;
  expected: boolean;
  count: number;
  cases: DiffCaseRef[];
}

/** One recorded step next to the candidate's re-run (docs/replay-diff.md, section 4). */
export interface DiffStep {
  version: number;
  eventType: string;
  actorType: string;
  fromState: string | null;
  was: DiffOutcome;
  /** The candidate's outcome; null for a step after the first divergence. */
  now: DiffOutcome | null;
  status: "same" | "diverged" | "not-comparable";
}

/** One case re-run under the candidate: its result and every step, side by side. */
export interface SessionDiff {
  sessionId: string;
  caseId: string;
  result: DiffResult;
  steps: DiffStep[];
}

export interface DiffExpectation {
  fromState?: string;
  eventType?: string;
  was?: string;
  now?: string;
  refusal?: string;
}

export interface DiffReport {
  format: typeof DIFF_REPORT_FORMAT;
  candidate: { flowId: string; version: string; flowHash: string };
  kernel: { version: string; format: string | null };
  baselineVerified: boolean;
  /** True when nothing outside the expectations differs (exit code 0). */
  ok: boolean;
  totals: {
    cases: number;
    unchanged: number;
    changed: number;
    needsFacts: number;
    refused: number;
    notApplicable: number;
    expected: number;
    unexpected: number;
  };
  groups: DiffGroup[];
  /** Expectations that matched no group: a stale expectations file shows up here. */
  unusedExpectations: DiffExpectation[];
}

export interface DiffOptions {
  /** Parsed expectations file (docs/replay-diff.md, section 6). */
  expectations?: unknown;
  /** Whether the caller verified every bundle first; recorded in the report. */
  baselineVerified?: boolean;
}

/** Bad input: an invalid candidate flow, bundle or expectations file. */
export class DiffInputError extends Error {}

const EXPECTATION_FIELDS = ["fromState", "eventType", "was", "now", "refusal"] as const;

/** Check and normalise an expectations file. Throws DiffInputError when it is malformed. */
export function parseExpectations(input: unknown): DiffExpectation[] {
  if (input === undefined) return [];
  const doc = input as { format?: unknown; expect?: unknown };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new DiffInputError("The expectations file must be a JSON object.");
  if (doc.format !== DIFF_EXPECTATIONS_FORMAT) {
    throw new DiffInputError(`The expectations file's format must be '${DIFF_EXPECTATIONS_FORMAT}'.`);
  }
  if (!Array.isArray(doc.expect)) throw new DiffInputError("The expectations file needs an 'expect' array.");
  return doc.expect.map((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new DiffInputError(`expect[${i}] must be an object.`);
    const out: DiffExpectation = {};
    for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
      if (!(EXPECTATION_FIELDS as readonly string[]).includes(k)) {
        throw new DiffInputError(`expect[${i}] has an unknown field '${k}' (allowed: ${EXPECTATION_FIELDS.join(", ")}).`);
      }
      if (typeof v !== "string") throw new DiffInputError(`expect[${i}].${k} must be a string.`);
      out[k as keyof DiffExpectation] = v;
    }
    if (Object.keys(out).length === 0) throw new DiffInputError(`expect[${i}] is empty, so it would match every difference.`);
    if (out.refusal !== undefined && out.now !== undefined) {
      throw new DiffInputError(`expect[${i}] gives both 'now' and 'refusal'; a difference has only one of them.`);
    }
    return out;
  });
}

function matches(e: DiffExpectation, g: DiffGroup): boolean {
  if (e.fromState !== undefined && e.fromState !== g.fromState) return false;
  if (e.eventType !== undefined && e.eventType !== g.eventType) return false;
  if (e.was !== undefined && !("toState" in g.was && g.was.toState === e.was)) return false;
  if (e.now !== undefined && !("toState" in g.now && g.now.toState === e.now)) return false;
  if (e.refusal !== undefined && !("refusal" in g.now && g.now.refusal === e.refusal)) return false;
  return true;
}

/** Simulation may override the lifecycle fields: none is in flowHash (flow-spec.md, section 2). */
function asSimulated(flow: Record<string, unknown>): Record<string, unknown> {
  return { ...flow, status: "ACTIVE", effectiveFrom: Number.MIN_SAFE_INTEGER, effectiveTo: null };
}

function isTerminal(flow: Record<string, unknown>, state: string): boolean {
  const nodes = (flow.nodes ?? {}) as Record<string, { terminal?: unknown }>;
  return nodes[state]?.terminal === true;
}

function outcomeOf(commit: BundleStep["commit"], flow: Record<string, unknown>): DiffOutcome {
  const toState = String(commit.audit.toState);
  return {
    toState,
    guardFailed: commit.audit.guardFailed === true,
    terminal: isTerminal(flow, toState),
    effects: (commit.outbox ?? []).map((e) => ({ kind: e.kind, payload: e.payload ?? null })),
  };
}

function bundleSessions(bundle: unknown, index: number): { flows: Record<string, Record<string, unknown>>; sessions: { sessionId: string; steps: BundleStep[] }[] } {
  const b = bundle as { format?: unknown; flows?: unknown; sessions?: unknown };
  if (!b || typeof b !== "object" || b.format !== "mowa.verification-bundle/1") {
    throw new DiffInputError(`Bundle ${index + 1} is not a mowa.verification-bundle/1.`);
  }
  if (!b.flows || typeof b.flows !== "object" || !Array.isArray(b.sessions)) {
    throw new DiffInputError(`Bundle ${index + 1} has no flows or sessions.`);
  }
  return b as { flows: Record<string, Record<string, unknown>>; sessions: { sessionId: string; steps: BundleStep[] }[] };
}

function loadCandidate(candidateFlow: unknown, wasm: WasmBindings): { candidate: Record<string, unknown>; simulated: Record<string, unknown>; flowHash: string } {
  if (!candidateFlow || typeof candidateFlow !== "object" || Array.isArray(candidateFlow)) {
    throw new DiffInputError("The candidate flow must be a JSON object.");
  }
  const candidate = candidateFlow as Record<string, unknown>;
  const loaded = JSON.parse(wasm.loadFlowJson(JSON.stringify(candidate))) as {
    status: string;
    flowHash?: string;
    errors?: unknown[];
    reason?: string;
  };
  if (loaded.status !== "OK" || !loaded.flowHash) {
    const why = loaded.errors?.length ? ` ${JSON.stringify(loaded.errors)}` : loaded.reason ? ` ${loaded.reason}` : "";
    throw new DiffInputError(`The candidate flow is not valid (${loaded.status}).${why}`);
  }
  return { candidate, simulated: asSimulated(candidate), flowHash: loaded.flowHash };
}

function rerun(
  session: { sessionId: string; steps: BundleStep[] },
  flows: Record<string, Record<string, unknown>>,
  candidate: Record<string, unknown>,
  simulated: Record<string, unknown>,
  wasm: WasmBindings,
  where: string
): SessionDiff {
  const steps = session.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps[0]!.call !== "start") {
    throw new DiffInputError(`Session '${String(session.sessionId)}' in ${where} does not begin with a start step.`);
  }
  const baselineFlow = flows[String(steps[0]!.commit.audit.flowHash)];
  if (!baselineFlow) throw new DiffInputError(`Session '${session.sessionId}' in ${where}: its flow is not in the bundle.`);
  const sessionId = String(session.sessionId);
  const caseId = String(steps[0]!.event.caseId ?? steps[0]!.commit.newSession.caseId);
  const rows: DiffStep[] = steps.map((step) => {
    const audit = step.commit.audit as Record<string, unknown>;
    const actor = step.event.actor as { type?: unknown } | undefined;
    return {
      version: Number(step.commit.newSession.version),
      eventType: String(step.event.type),
      actorType: String(actor?.type ?? ""),
      fromState: typeof audit.fromState === "string" ? audit.fromState : null,
      was: outcomeOf(step.commit, flows[String(audit.flowHash)] ?? baselineFlow),
      now: null,
      status: "not-comparable",
    };
  });
  if (baselineFlow.id !== candidate.id) return { sessionId, caseId, result: "not-applicable", steps: rows };

  let result: DiffResult = "unchanged";
  let prevSession: unknown = null;
  for (const [i, step] of steps.entries()) {
    const row = rows[i]!;
    const req =
      step.call === "start"
        ? { sessionId, event: step.event, flow: simulated, ctx: step.ctx }
        : { session: prevSession, event: step.event, flow: simulated, facts: step.facts ?? { facts: {} }, ctx: step.ctx };
    const out = JSON.parse(step.call === "start" ? wasm.startJson(JSON.stringify(req)) : wasm.advanceJson(JSON.stringify(req))) as {
      status: string;
      commit?: BundleStep["commit"];
      error?: { code?: string };
    };
    if (out.status !== "OK" || !out.commit) {
      const code = out.error?.code ?? out.status;
      row.now = { refusal: code };
      row.status = "diverged";
      result = code === "MISSING_REQUIRED_FACT" ? "needs-facts" : "refused";
      break;
    }
    row.now = outcomeOf(out.commit, simulated);
    if (canon(row.now) !== canon(row.was)) {
      row.status = "diverged";
      result = "changed";
      break;
    }
    row.status = "same";
    prevSession = out.commit.newSession;
  }
  return { sessionId, caseId, result, steps: rows };
}

/**
 * Re-run one session under `candidateFlow` and return every step side by side: the same
 * until the first divergence, then not comparable (docs/replay-diff.md, section 3).
 * `flows` is the bundle's flows. Throws DiffInputError on bad input.
 */
export function diffSession(
  session: { sessionId: string; steps: BundleStep[] },
  flows: Record<string, Record<string, unknown>>,
  candidateFlow: unknown,
  wasm: WasmBindings
): SessionDiff {
  const { candidate, simulated } = loadCandidate(candidateFlow, wasm);
  return rerun(session, flows, candidate, simulated, wasm, "this bundle");
}

/**
 * Re-run every case in `bundles` under `candidateFlow` on `wasm` (the current kernel),
 * and report which outcomes differ (docs/replay-diff.md). Verify the bundles first; pass
 * `baselineVerified: true` when you did. Throws DiffInputError on bad input.
 */
export function diffBundles(
  bundles: unknown[],
  candidateFlow: unknown,
  wasm: WasmBindings,
  options: DiffOptions = {}
): DiffReport {
  const expectations = parseExpectations(options.expectations);
  const { candidate, simulated, flowHash } = loadCandidate(candidateFlow, wasm);

  const totals = { cases: 0, unchanged: 0, changed: 0, needsFacts: 0, refused: 0, notApplicable: 0, expected: 0, unexpected: 0 };
  const groups = new Map<string, DiffGroup>();

  bundles.forEach((bundle, bi) => {
    const { flows, sessions } = bundleSessions(bundle, bi);
    for (const session of sessions) {
      totals.cases += 1;
      const d = rerun(session, flows, candidate, simulated, wasm, `bundle ${bi + 1}`);
      if (d.result === "not-applicable") {
        totals.notApplicable += 1;
        continue;
      }
      if (d.result === "unchanged") {
        totals.unchanged += 1;
        continue;
      }
      if (d.result === "changed") totals.changed += 1;
      else if (d.result === "needs-facts") totals.needsFacts += 1;
      else totals.refused += 1;

      const first = d.steps.find((st) => st.status === "diverged")!;
      const result = d.result as DiffGroup["result"];
      const key = canon([result, first.fromState, first.eventType, first.was, first.now]);
      let group = groups.get(key);
      if (!group) {
        group = { result, fromState: first.fromState, eventType: first.eventType, was: first.was, now: first.now!, expected: false, count: 0, cases: [] };
        groups.set(key, group);
      }
      group.count += 1;
      group.cases.push({ sessionId: d.sessionId, caseId: d.caseId, version: first.version });
    }
  });

  const used = new Set<number>();
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count || canon([a.result, a.fromState, a.eventType]).localeCompare(canon([b.result, b.fromState, b.eventType])));
  for (const g of sorted) {
    g.cases.sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.version - b.version);
    expectations.forEach((e, i) => {
      if (matches(e, g)) {
        g.expected = true;
        used.add(i);
      }
    });
    if (g.expected) totals.expected += g.count;
    else totals.unexpected += g.count;
  }

  return {
    format: DIFF_REPORT_FORMAT,
    candidate: { flowId: String(candidate.id), version: String(candidate.version), flowHash },
    kernel: { version: wasm.kernelVersion(), format: wasm.recordFormat?.() ?? null },
    baselineVerified: options.baselineVerified === true,
    ok: totals.unexpected === 0,
    totals,
    groups: sorted,
    unusedExpectations: expectations.filter((_, i) => !used.has(i)),
  };
}

function describeOutcome(o: DiffOutcome): string {
  if ("refusal" in o) return `refused ${o.refusal}`;
  const extra = [o.guardFailed ? "conditions failed" : "", o.terminal ? "ended" : ""].filter(Boolean).join(", ");
  return `${o.toState}${extra ? ` (${extra})` : ""}${o.effects.length ? ` +${o.effects.map((e) => e.kind).join(",")}` : ""}`;
}

/** Human-readable lines for a diff report. */
export function formatDiffReport(r: DiffReport): string[] {
  const t = r.totals;
  const lines = [
    `${r.ok ? "PASS" : "FAIL"}: ${t.unexpected} unexpected, ${t.expected} expected difference(s) under ${r.candidate.flowId}@${r.candidate.version} (${r.candidate.flowHash.slice(0, 12)}…)`,
    `${t.cases} case(s): ${t.unchanged} unchanged, ${t.changed} changed, ${t.needsFacts} need facts not recorded, ${t.refused} refused, ${t.notApplicable} not applicable`,
  ];
  if (!r.baselineVerified) lines.push("The bundles were not verified first: the baseline is only what the files claim.");
  for (const g of r.groups) {
    const from = g.fromState === null ? "start" : g.fromState;
    lines.push("");
    lines.push(`${g.expected ? "expected  " : "UNEXPECTED"} ${g.count} × ${g.result}: ${from} + ${g.eventType}: ${describeOutcome(g.was)} → ${describeOutcome(g.now)}`);
    for (const c of g.cases.slice(0, 5)) lines.push(`    ${c.caseId} (session ${c.sessionId}, step ${c.version})`);
    if (g.cases.length > 5) lines.push(`    … and ${g.cases.length - 5} more`);
  }
  for (const e of r.unusedExpectations) lines.push(`unused expectation: ${JSON.stringify(e)}`);
  lines.push("");
  lines.push("Covers changes to the flow only: not attempts that were refused (they are not recorded), nor how the host computes facts.");
  return lines;
}
