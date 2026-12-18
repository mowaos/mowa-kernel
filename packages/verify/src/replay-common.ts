// Shared by the replay diff and the migration preview. Not part of the public API.
import type { BundleStep, WasmBindings } from "./types.js";
import { DiffInputError, type DiffOutcome } from "./diff.js";

/** Simulation may override the lifecycle fields: none is in flowHash (flow-spec.md, section 2). */
export function asSimulated(flow: Record<string, unknown>): Record<string, unknown> {
  return { ...flow, status: "ACTIVE", effectiveFrom: Number.MIN_SAFE_INTEGER, effectiveTo: null };
}

export function isTerminal(flow: Record<string, unknown>, state: string): boolean {
  const nodes = (flow.nodes ?? {}) as Record<string, { terminal?: unknown }>;
  return nodes[state]?.terminal === true;
}

export function outcomeOf(commit: BundleStep["commit"], flow: Record<string, unknown>): DiffOutcome {
  const toState = String(commit.audit.toState);
  return {
    toState,
    guardFailed: commit.audit.guardFailed === true,
    terminal: isTerminal(flow, toState),
    effects: (commit.outbox ?? []).map((e) => ({ kind: e.kind, payload: e.payload ?? null })),
  };
}

export function bundleSessions(bundle: unknown, index: number): { flows: Record<string, Record<string, unknown>>; sessions: { sessionId: string; steps: BundleStep[] }[] } {
  const b = bundle as { format?: unknown; flows?: unknown; sessions?: unknown };
  if (!b || typeof b !== "object" || b.format !== "mowa.verification-bundle/1") {
    throw new DiffInputError(`Bundle ${index + 1} is not a mowa.verification-bundle/1.`);
  }
  if (!b.flows || typeof b.flows !== "object" || !Array.isArray(b.sessions)) {
    throw new DiffInputError(`Bundle ${index + 1} has no flows or sessions.`);
  }
  return b as { flows: Record<string, Record<string, unknown>>; sessions: { sessionId: string; steps: BundleStep[] }[] };
}

export function loadCandidate(candidateFlow: unknown, wasm: WasmBindings): { candidate: Record<string, unknown>; simulated: Record<string, unknown>; flowHash: string } {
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

export function describeOutcome(o: DiffOutcome): string {
  if ("refusal" in o) return `refused ${o.refusal}`;
  const extra = [o.guardFailed ? "conditions failed" : "", o.terminal ? "ended" : ""].filter(Boolean).join(", ");
  return `${o.toState}${extra ? ` (${extra})` : ""}${o.effects.length ? ` +${o.effects.map((e) => e.kind).join(",")}` : ""}`;
}

