// The corpus scenario (docs/vectors/corpus): a fixed set of cases recorded with a given
// kernel build and exported as a verification bundle. Recorded once by each release, it
// is replayed under the record format's reference kernel, which proves that the release
// decides as the reference does (hashing-spec.md, section 9.2).
//
//   node packages/verify/tests/corpus-scenario.mjs <kernel pkg dir> <out.json>
//
// <kernel pkg dir> holds mowa_wasm.js, as pkg/ or target/reference/<release>/ does.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import { sha256Hex } from "../dist/index.js";

const require = createRequire(import.meta.url);

export const corpusFlow = {
  id: "CORPUS_APPROVAL",
  version: "1.0.0",
  status: "ACTIVE",
  startNode: "INTAKE",
  startActors: ["SYSTEM", "OPERATOR"],
  effectiveFrom: 0,
  declaredFacts: { "doc:invoice": ["MISSING", "VERIFIED", "CONFLICTED"] },
  nodes: {
    INTAKE: {
      id: "INTAKE",
      type: "t",
      tier: "T1",
      onEnter: [{ kind: "EMIT_INTAKE_NOTIFICATION" }],
      transitions: {
        SUBMIT_DOCS: {
          to: "APPROVED",
          allowedActors: ["SYSTEM", "OPERATOR"],
          guard: { op: "status_is", target: "doc:invoice", status: "VERIFIED" },
          onGuardFail: "REVIEW",
        },
      },
    },
    REVIEW: {
      id: "REVIEW",
      type: "t",
      tier: "T2",
      onEnter: [{ kind: "REQUEST_REVIEW", payload: { reason: "invoice not verified" } }],
      transitions: { RESOLVE: { to: "APPROVED", allowedActors: ["OPERATOR"] } },
    },
    APPROVED: { id: "APPROVED", type: "t", tier: "T1", terminal: true, onEnter: [{ kind: "EMIT_APPROVED" }] },
  },
};

/**
 * Draft.2 and later (since 0.14): a flow that decides on time and integer facts, with all
 * three comparison guards and a self-loop that must not reset the time in state.
 */
export const corpusTimedFlow = {
  id: "CORPUS_TIMED",
  version: "1.0.0",
  status: "ACTIVE",
  startNode: "OPEN",
  startActors: ["SYSTEM"],
  effectiveFrom: 0,
  declaredFacts: {
    "case:due_at": { type: "int", min: 0, max: 9007199254740991 },
    "order:quantity": { type: "int", min: 0, max: 1000 },
  },
  nodes: {
    OPEN: {
      id: "OPEN",
      type: "t",
      tier: "T1",
      transitions: {
        REMIND: { to: "OPEN", allowedActors: ["SYSTEM"] },
        EXPIRE: {
          to: "ESCALATED",
          allowedActors: ["SYSTEM"],
          guard: { op: "asof_compare", target: "case:due_at", cmp: "ge", offsetMs: 1000 },
          onGuardFail: "OPEN",
        },
        CHECK: {
          to: "READY",
          allowedActors: ["SYSTEM"],
          guard: {
            op: "all_of",
            guards: [
              { op: "fact_compare", target: "order:quantity", cmp: "le", value: 500 },
              { op: "state_age", cmp: "le", ms: 10000 },
            ],
          },
          onGuardFail: "ESCALATED",
        },
      },
    },
    ESCALATED: { id: "ESCALATED", type: "t", tier: "T2", transitions: { RESOLVE: { to: "READY", allowedActors: ["OPERATOR"] } } },
    READY: { id: "READY", type: "t", tier: "T1", terminal: true, onEnter: [{ kind: "EMIT_READY" }] },
  },
};

/** A host policy document, as `mowa.policy` names it; its content is the host's. */
export const corpusPolicy = {
  name: "corpus-policy",
  systems: ["intake-feed"],
  timers: { "submit-check": { state: "INTAKE" }, remind: { state: "OPEN" }, expire: { state: "OPEN" } },
  auto: { check: { state: "OPEN" } },
};

/** Records the scenario with `wasmPkg` (startJson, advanceJson, ...) and returns the bundle. */
export async function recordScenario(wasmPkg) {
  const host = new MowaBrowserHost(new WasmKernelBridge(wasmPkg), { storage: new MemoryStorage() });
  const { flowHash } = await host.installFlow(corpusFlow);
  const policy = sha256Hex(corpusPolicy);
  const facts = (status) => ({ facts: { "doc:invoice": status } });
  const factsRef = (status) => `file:${sha256Hex(facts(status))}`;
  const ev = (caseId, n, type, t, actor, payload = {}) => ({ id: `${caseId}-e${n}`, type, source: "corpus", caseId, timestamp: t, idempotencyKey: `${caseId}-k${n}`, actor, payload });
  const system = (id) => ({ type: "SYSTEM", id });
  const operator = { type: "OPERATOR", id: "person:0123456789abcdef" };

  // Case A: an integration starts it; the guard fails and routes to review; a person resolves it.
  await host.startSession({
    sessionId: "corpus-a",
    event: ev("corpus-a", 0, "CASE_STARTED", 1_000, system("system:intake-feed")),
    flowHash,
    ctx: { asOf: 1_000, contextRefs: { "mowa.policy": policy, "mowa.trigger": "system:intake-feed" } },
  });
  await host.advanceSession({
    sessionId: "corpus-a",
    event: ev("corpus-a", 1, "SUBMIT_DOCS", 2_000, operator),
    facts: facts("MISSING"),
    ctx: { asOf: 2_000, contextRefs: { "mowa.policy": policy, "mowa.auth": "token", "mowa.facts": factsRef("MISSING") } },
  });
  await host.advanceSession({
    sessionId: "corpus-a",
    event: ev("corpus-a", 2, "RESOLVE", 3_000, operator, { note: "checked by hand" }),
    facts: facts("MISSING"),
    ctx: { asOf: 3_000, contextRefs: { "mowa.policy": policy, "mowa.auth": "link=0a1b2c3d4e5f;by=admin" } },
  });

  // Case B: a person starts it; a timer submits it once the fact is verified, and the guard passes.
  await host.startSession({
    sessionId: "corpus-b",
    event: ev("corpus-b", 0, "CASE_STARTED", 1_500, operator, { ref: "B-1" }),
    flowHash,
    ctx: { asOf: 1_500, contextRefs: { "mowa.policy": policy, "mowa.auth": "token" } },
  });
  await host.advanceSession({
    sessionId: "corpus-b",
    event: ev("corpus-b", 1, "SUBMIT_DOCS", 4_000, system("timer:submit-check")),
    facts: facts("VERIFIED"),
    ctx: {
      asOf: 4_000,
      contextRefs: {
        "mowa.policy": policy,
        "mowa.trigger": "timer:submit-check",
        "mowa.facts": factsRef("VERIFIED"),
        "mowa.fact.doc:invoice": "src=intake-feed;v=1",
      },
    },
  });

  const sessions = ["corpus-a", "corpus-b"];
  if (wasmPkg.recordFormat() !== "mowa.record/1-draft.1") {
    // Case C (draft.2): reminders loop on OPEN, an expiry check that is not yet due loops
    // back too, and the final check still measures from when the case opened.
    const timed = (await host.installFlow(corpusTimedFlow)).flowHash;
    const sys = (trigger, asOf, extra = {}) => ({ asOf, contextRefs: { "mowa.policy": policy, "mowa.trigger": trigger, ...extra } });
    const timedFacts = { facts: { "case:due_at": 6_000, "order:quantity": 400 } };
    const timedRef = { "mowa.facts": `file:${sha256Hex(timedFacts)}` };
    await host.startSession({ sessionId: "corpus-c", event: ev("corpus-c", 0, "CASE_STARTED", 1_000, system("system:intake-feed")), flowHash: timed, ctx: sys("system:intake-feed", 1_000) });
    await host.advanceSession({ sessionId: "corpus-c", event: ev("corpus-c", 1, "REMIND", 3_000, system("timer:remind")), ctx: sys("timer:remind", 3_000) });
    await host.advanceSession({ sessionId: "corpus-c", event: ev("corpus-c", 2, "EXPIRE", 5_000, system("timer:expire")), facts: timedFacts, ctx: sys("timer:expire", 5_000, timedRef) });
    await host.advanceSession({ sessionId: "corpus-c", event: ev("corpus-c", 3, "CHECK", 9_000, system("auto:check")), facts: timedFacts, ctx: sys("auto:check", 9_000, timedRef) });
    sessions.push("corpus-c");
  }
  return host.exportVerificationBundle(sessions, { [policy]: corpusPolicy });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, out] = process.argv.slice(2);
  if (!dir || !out) {
    console.error("usage: node corpus-scenario.mjs <kernel pkg dir> <out.json>");
    process.exit(2);
  }
  const bundle = await recordScenario(require(resolve(dir, "mowa_wasm.js")));
  writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(`${out}: ${bundle.sessions.reduce((n, s) => n + s.steps.length, 0)} steps, kernel ${bundle.kernelVersion}`);
}
