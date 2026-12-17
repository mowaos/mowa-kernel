// Replay diff (docs/replay-diff.md, draft): one test per result category, expectations,
// and the CLI's exit codes. The corpus is recorded here, through the real browser host,
// on a made-up agent tool-call flow with a cost limit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import { DiffInputError, diffBundles, diffSession, flowHashOf, formatDiffReport, loadWasmModule, verifyBundle } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/cli.js");
const wasm = loadWasmModule();
const clone = (x) => JSON.parse(JSON.stringify(x));

const baseFlow = {
  id: "example.agent-cost-guardrail",
  version: "1",
  status: "ACTIVE",
  description: "An agent proposes a tool call; cheap calls run at once, others wait for a person.",
  startNode: "waiting",
  startActors: ["AI", "HUMAN"],
  declaredFacts: {
    "policy:allowlist": ["PASS", "FAIL"],
    "call:cost_cents": { type: "int", min: 0, max: 10_000_000 },
  },
  nodes: {
    waiting: {
      id: "waiting", type: "intake", tier: "T1",
      transitions: {
        PROPOSE_TOOL_CALL: {
          to: "auto_approved",
          allowedActors: ["AI"],
          guard: {
            op: "all_of",
            guards: [
              { op: "none_with_status", prefix: "policy:", status: "FAIL" },
              { op: "fact_compare", target: "call:cost_cents", cmp: "le", value: 500 },
            ],
          },
          onGuardFail: "proposed",
        },
        CLOSE: { to: "closed", allowedActors: ["HUMAN"] },
      },
    },
    proposed: {
      id: "proposed", type: "approval", tier: "T2",
      transitions: {
        APPROVE_CALL: { to: "executed", allowedActors: ["HUMAN"] },
        REJECT_CALL: { to: "waiting", allowedActors: ["HUMAN"] },
      },
    },
    auto_approved: {
      id: "auto_approved", type: "action", tier: "T0",
      onEnter: [{ kind: "call_tool", payload: { approved: "auto" } }],
      transitions: { REPORT_RESULT: { to: "waiting", allowedActors: ["AI"] } },
    },
    executed: {
      id: "executed", type: "action", tier: "T0",
      onEnter: [{ kind: "call_tool", payload: { approved: "person" } }],
      transitions: { REPORT_RESULT: { to: "waiting", allowedActors: ["AI"] } },
    },
    closed: { id: "closed", type: "outcome", tier: "T0", terminal: true },
  },
  effectiveFrom: 0,
};

const ai = { type: "AI", id: "agent:test" };
const human = { type: "HUMAN", id: "person:reviewer" };
const facts = (cost, extra = {}) => ({ facts: { "policy:allowlist": "PASS", "call:cost_cents": cost, ...extra } });

/** Record the baseline: five cases through the real host and kernel. */
async function recordCorpus() {
  const host = new MowaBrowserHost(new WasmKernelBridge(wasm), { storage: new MemoryStorage() });
  const { flowHash } = await host.installFlow(baseFlow);
  let t = 1_000;
  const step = async (sessionId, n, type, actor, f) => {
    t += 1_000;
    const event = { id: `${sessionId}-e${n}`, type, source: "test", caseId: `case-${sessionId}`, timestamp: t, idempotencyKey: `${sessionId}-k${n}`, actor, payload: {} };
    if (n === 0) await host.startSession({ sessionId, event, flowHash, ctx: { asOf: t } });
    else await host.advanceSession({ sessionId, event, facts: f ?? { facts: {} }, ctx: { asOf: t } });
  };
  // s1: cheap, runs at once, then closed.
  await step("s1", 0, "CASE_STARTED", ai);
  await step("s1", 1, "PROPOSE_TOOL_CALL", ai, facts(200));
  await step("s1", 2, "REPORT_RESULT", ai);
  await step("s1", 3, "CLOSE", human);
  // s2: expensive, waits for a person, who approves.
  await step("s2", 0, "CASE_STARTED", ai);
  await step("s2", 1, "PROPOSE_TOOL_CALL", ai, facts(700));
  await step("s2", 2, "APPROVE_CALL", human);
  await step("s2", 3, "REPORT_RESULT", ai);
  // s3: just under the limit.
  await step("s3", 0, "CASE_STARTED", ai);
  await step("s3", 1, "PROPOSE_TOOL_CALL", ai, facts(450));
  // s4: cheap, and the host also supplied a fact this flow doesn't declare.
  await step("s4", 0, "CASE_STARTED", ai);
  await step("s4", 1, "PROPOSE_TOOL_CALL", ai, facts(50, { "call:risk": "LOW" }));
  // s5: started, then closed without a proposal.
  await step("s5", 0, "CASE_STARTED", human);
  await step("s5", 1, "CLOSE", human);
  return host.exportVerificationBundle(["s1", "s2", "s3", "s4", "s5"]);
}

let bundle;
before(async () => {
  bundle = await recordCorpus();
  const report = await verifyBundle(bundle, { wasm });
  assert.ok(report.ok, "the recorded corpus verifies");
});

function withLimit(limit) {
  const f = clone(baseFlow);
  f.version = "2";
  f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards[1].value = limit;
  return f;
}

describe("diffBundles", () => {
  it("unchanged: the same flow, even as a DRAFT with a later effective date, changes nothing and keeps its hash", () => {
    const f = { ...clone(baseFlow), status: "DRAFT", effectiveFrom: 9_000_000_000_000 };
    const r = diffBundles([bundle], f, wasm, { baselineVerified: true });
    assert.equal(r.format, "mowa.diff-report/1-draft");
    assert.equal(r.candidate.flowHash, flowHashOf(baseFlow), "lifecycle fields are not in flowHash");
    assert.deepEqual(r.totals, { cases: 5, unchanged: 5, changed: 0, needsFacts: 0, refused: 0, notApplicable: 0, expected: 0, unexpected: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.baselineVerified, true);
    assert.deepEqual(r.groups, []);
  });

  it("changed: a lower limit sends the 450 case to a person, at its first divergent step", () => {
    const r = diffBundles([bundle], withLimit(300), wasm);
    assert.equal(r.totals.changed, 1);
    assert.equal(r.totals.unchanged, 4);
    assert.equal(r.ok, false);
    const [g] = r.groups;
    assert.equal(g.result, "changed");
    assert.equal(g.fromState, "waiting");
    assert.equal(g.eventType, "PROPOSE_TOOL_CALL");
    assert.deepEqual(g.was, { toState: "auto_approved", guardFailed: false, terminal: false, effects: [{ kind: "call_tool", payload: { approved: "auto" } }] });
    assert.deepEqual(g.now, { toState: "proposed", guardFailed: true, terminal: false, effects: [] });
    assert.deepEqual(g.cases, [{ sessionId: "s3", caseId: "case-s3", version: 1 }]);
    assert.equal(g.expected, false);
  });

  it("changed: an effect payload alone counts as a change", () => {
    const f = clone(baseFlow);
    f.nodes.auto_approved.onEnter[0].payload = { approved: "auto", limit: 500 };
    const r = diffBundles([bundle], f, wasm);
    assert.equal(r.totals.changed, 3, "s1, s3 and s4 entered auto_approved");
    assert.equal(r.groups[0].was.toState, r.groups[0].now.toState);
  });

  it("refused: an approval reserved for another actor type is refused where a person approved", () => {
    const f = clone(baseFlow);
    f.nodes.proposed.transitions.APPROVE_CALL.allowedActors = ["SUPERVISOR"];
    const r = diffBundles([bundle], f, wasm);
    assert.equal(r.totals.refused, 1);
    const [g] = r.groups;
    assert.equal(g.result, "refused");
    assert.deepEqual(g.now, { refusal: "UNAUTHORIZED" });
    assert.equal(g.fromState, "proposed");
    assert.deepEqual(g.cases, [{ sessionId: "s2", caseId: "case-s2", version: 2 }]);
  });

  it("needs-facts: a newly read fact is missing where it was never supplied, and used where the host did supply it", () => {
    const f = clone(baseFlow);
    f.declaredFacts["call:risk"] = ["LOW", "HIGH"];
    f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards.push({ op: "status_is", target: "call:risk", status: "LOW" });
    const r = diffBundles([bundle], f, wasm);
    // s4 supplied call:risk (undeclared then, recorded as supplied), so it still runs.
    assert.equal(r.totals.unchanged, 2, "s4 and s5");
    assert.equal(r.totals.needsFacts, 3, "s1, s2, s3 never supplied call:risk");
    for (const g of r.groups) {
      assert.equal(g.result, "needs-facts");
      assert.deepEqual(g.now, { refusal: "MISSING_REQUIRED_FACT" });
    }
  });

  it("not-applicable: a flow with another id leaves every case out", () => {
    const f = { ...clone(baseFlow), id: "example.other" };
    const r = diffBundles([bundle], f, wasm);
    assert.equal(r.totals.notApplicable, 5);
    assert.equal(r.ok, true);
  });

  it("expectations: a matching entry marks the change expected; an entry that matches nothing is reported unused", () => {
    const expectations = {
      format: "mowa.diff-expectations/1-draft",
      expect: [
        { fromState: "waiting", eventType: "PROPOSE_TOOL_CALL", was: "auto_approved", now: "proposed" },
        { eventType: "APPROVE_CALL", refusal: "UNAUTHORIZED" },
      ],
    };
    const r = diffBundles([bundle], withLimit(300), wasm, { expectations });
    assert.equal(r.ok, true);
    assert.equal(r.totals.expected, 1);
    assert.equal(r.totals.unexpected, 0);
    assert.equal(r.groups[0].expected, true);
    assert.deepEqual(r.unusedExpectations, [{ eventType: "APPROVE_CALL", refusal: "UNAUTHORIZED" }]);
    const text = formatDiffReport(r).join("\n");
    assert.match(text, /^PASS: 0 unexpected, 1 expected/);
    assert.match(text, /unused expectation/);
    assert.match(text, /not attempts that were refused/);
  });

  it("rejects bad input: an invalid flow, a malformed expectations file, something that is not a bundle", () => {
    const bad = clone(baseFlow);
    bad.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards[1] = { op: "fact_compare", target: "policy:allowlist", cmp: "le", value: 1 };
    assert.throws(() => diffBundles([bundle], bad, wasm), (e) => e instanceof DiffInputError && /not valid/.test(e.message));
    assert.throws(() => diffBundles([bundle], baseFlow, wasm, { expectations: { format: "x", expect: [] } }), DiffInputError);
    assert.throws(
      () => diffBundles([bundle], baseFlow, wasm, { expectations: { format: "mowa.diff-expectations/1-draft", expect: [{ to: "x" }] } }),
      /unknown field 'to'/
    );
    assert.throws(
      () => diffBundles([bundle], baseFlow, wasm, { expectations: { format: "mowa.diff-expectations/1-draft", expect: [{}] } }),
      /empty/
    );
    assert.throws(() => diffBundles([{ format: "other" }], baseFlow, wasm), /not a mowa.verification-bundle\/1/);
  });

  it("diffSession: one case side by side, the same up to the first divergence, then not comparable", () => {
    const f = clone(baseFlow);
    f.nodes.proposed.transitions.APPROVE_CALL.allowedActors = ["SUPERVISOR"];
    const s2 = bundle.sessions.find((s) => s.sessionId === "s2");
    const d = diffSession(s2, bundle.flows, f, wasm);
    assert.equal(d.result, "refused");
    assert.equal(d.caseId, "case-s2");
    assert.deepEqual(d.steps.map((x) => x.status), ["same", "same", "diverged", "not-comparable"]);
    assert.deepEqual(d.steps.map((x) => x.actorType), ["AI", "AI", "HUMAN", "AI"]);
    assert.deepEqual(d.steps[2].now, { refusal: "UNAUTHORIZED" });
    assert.equal(d.steps[3].now, null);
    const same = diffSession(s2, bundle.flows, baseFlow, wasm);
    assert.equal(same.result, "unchanged");
    assert.ok(same.steps.every((x) => x.status === "same"));
  });

  it("is deterministic: the same inputs give the same report", () => {
    const a = diffBundles([bundle, bundle], withLimit(100), wasm);
    const b = diffBundles([bundle, bundle], withLimit(100), wasm);
    assert.deepEqual(a, b);
    assert.equal(a.totals.cases, 10);
  });
});

describe("mowa-verify diff (CLI)", () => {
  let dir;
  const run = (...args) => spawnSync(process.execPath, [cli, "diff", ...args], { encoding: "utf8" });
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "mowa-diff-"));
    mkdirSync(join(dir, "corpus"));
    writeFileSync(join(dir, "corpus", "a.json"), JSON.stringify(bundle));
    writeFileSync(join(dir, "same.flow.json"), JSON.stringify(baseFlow));
    writeFileSync(join(dir, "lower.flow.json"), JSON.stringify(withLimit(300)));
    writeFileSync(
      join(dir, "expect.json"),
      JSON.stringify({ format: "mowa.diff-expectations/1-draft", expect: [{ was: "auto_approved", now: "proposed" }] })
    );
    const tampered = clone(bundle);
    tampered.sessions[0].steps[1].facts.facts["call:cost_cents"] = 900;
    writeFileSync(join(dir, "tampered.json"), JSON.stringify(tampered));
  });

  it("exit 0 when nothing changed, reading a folder", () => {
    const r = run("--flow", join(dir, "same.flow.json"), join(dir, "corpus"));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^PASS: 0 unexpected/);
  });

  it("exit 1 on an unexpected change, exit 0 once it is expected; --json is the report", () => {
    let r = run("--flow", join(dir, "lower.flow.json"), join(dir, "corpus", "a.json"));
    assert.equal(r.status, 1);
    assert.match(r.stdout, /UNEXPECTED 1 × changed: waiting \+ PROPOSE_TOOL_CALL: auto_approved \+call_tool → proposed \(conditions failed\)/);
    r = run("--flow", join(dir, "lower.flow.json"), "--expect", join(dir, "expect.json"), "--json", join(dir, "corpus"));
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.totals.expected, 1);
    assert.equal(report.baselineVerified, true);
  });

  it("exit 2 when a bundle fails verification, unless --no-verify; exit 2 without --flow", () => {
    let r = run("--flow", join(dir, "same.flow.json"), join(dir, "tampered.json"));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /failed verification/);
    r = run("--flow", join(dir, "same.flow.json"), "--no-verify", "--json", join(dir, "tampered.json"));
    assert.equal(r.status, 1, "the edited fact now reads as a change");
    assert.equal(JSON.parse(r.stdout).baselineVerified, false);
    r = run(join(dir, "corpus"));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs --flow/);
  });
});
