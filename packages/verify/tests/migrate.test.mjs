// Migration preview (docs/migration.md, draft): each result, decision D9's rules (clock kept,
// no entry effects, no terminal target, same workflow), bad mappings, and the CLI's exit
// codes. The corpus is recorded here, through the real browser host, on the made-up agent
// tool-call flow the diff tests use.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import { DiffInputError, flowHashOf, formatMigrationPreview, loadWasmModule, previewMigration } from "../dist/index.js";
import { ai, baseFlow, facts, human } from "./cost-flow.fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/cli.js");
const wasm = loadWasmModule();
const clone = (x) => JSON.parse(JSON.stringify(x));

/** Open cases in waiting (two), proposed and auto_approved; one closed. */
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
  // m1: expensive, approved, back in waiting. Last facts: 700.
  await step("m1", 0, "CASE_STARTED", ai);
  await step("m1", 1, "PROPOSE_TOOL_CALL", ai, facts(700));
  await step("m1", 2, "APPROVE_CALL", human);
  await step("m1", 3, "REPORT_RESULT", ai);
  // m2: 450 ran at once, back in waiting. Last facts: 450.
  await step("m2", 0, "CASE_STARTED", ai);
  await step("m2", 1, "PROPOSE_TOOL_CALL", ai, facts(450));
  await step("m2", 2, "REPORT_RESULT", ai);
  // m3: expensive, waiting for a person in proposed.
  await step("m3", 0, "CASE_STARTED", ai);
  await step("m3", 1, "PROPOSE_TOOL_CALL", ai, facts(900));
  // m4: cheap, in auto_approved.
  await step("m4", 0, "CASE_STARTED", ai);
  await step("m4", 1, "PROPOSE_TOOL_CALL", ai, facts(100));
  // m5: closed.
  await step("m5", 0, "CASE_STARTED", human);
  await step("m5", 1, "CLOSE", human);
  return host.exportVerificationBundle(["m1", "m2", "m3", "m4", "m5"]);
}

const withLimit = (limit) => {
  const f = clone(baseFlow);
  f.version = `limit-${limit}`;
  f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards[1].value = limit;
  return f;
};

/** proposed renamed to awaiting_review, which flags on entry and expires after a time. */
const renamed = () => {
  const f = clone(baseFlow);
  f.version = "renamed";
  const node = f.nodes.proposed;
  delete f.nodes.proposed;
  f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.onGuardFail = "awaiting_review";
  f.nodes.awaiting_review = {
    ...node,
    id: "awaiting_review",
    onEnter: [{ kind: "flag_for_review" }],
    transitions: { ...node.transitions, EXPIRE: { to: "waiting", allowedActors: ["SYSTEM"], guard: { op: "state_age", cmp: "ge", ms: 60_000 } } },
  };
  return f;
};

const mapping = (bundle, flow, states) => ({
  type: "mowa.migration-mapping/1-draft",
  from: { flowHash: flowHashOf(baseFlow) },
  to: { flowHash: flowHashOf(flow) },
  states,
});
const identity = { waiting: "waiting", proposed: "proposed", auto_approved: "auto_approved", executed: "executed" };
const byCase = (r) => Object.fromEntries(r.cases.map((c) => [c.caseId, c]));

let bundle;
before(async () => {
  bundle = await recordCorpus();
});

describe("migration preview (a dry run of the kernel's migrate)", () => {
  it("open cases move; closed ones are left out; next moves follow the new flow on the last recorded facts", () => {
    const flow = withLimit(300);
    const r = previewMigration([bundle], flow, mapping(bundle, flow, identity), wasm, { baselineVerified: true });
    assert.equal(r.format, "mowa.migration-preview/1-draft");
    assert.equal(r.simulated, false, "the kernel has migrate: a dry run, not a simulation");
    assert.equal(r.ok, true);
    assert.deepEqual(r.totals, { open: 4, moves: 3, movesChanged: 1, attention: 0, refusedUnmapped: 0, refusedTarget: 0, refusedKernel: 0, closed: 1, otherFlow: 0 });
    const c = byCase(r);
    assert.equal(c["case-m1"].result, "moves", "700 needed a person before and still does");
    assert.equal(c["case-m2"].result, "moves-changed", "450 ran at once; under a 300 limit it would wait for a person");
    const before = c["case-m2"].before.find((m) => m.eventType === "PROPOSE_TOOL_CALL");
    const after = c["case-m2"].after.find((m) => m.eventType === "PROPOSE_TOOL_CALL");
    assert.equal(before.outcome.toState, "auto_approved");
    assert.equal(after.outcome.toState, "proposed");
    assert.equal(c["case-m3"].result, "moves");
    assert.equal(c["case-m4"].result, "moves", "already in auto_approved: its entry effect fired when it arrived");
    assert.equal(c["case-m5"], undefined);
    const text = formatMigrationPreview(r).join("\n");
    assert.match(text, /^PASS \(dry run\): 4 open case\(s\)/);
    assert.match(text, /PROPOSE_TOOL_CALL {2}AI: auto_approved \+call_tool → AI: proposed \(conditions failed\)/);
    assert.match(text, /Dry run of the kernel.s migrate: nothing is recorded or signed, and approvals are not checked/);
  });

  it("a state moved into a new state with entry effects or a time guard needs attention; the clock is kept (D9)", () => {
    const flow = renamed();
    const states = { ...identity, proposed: "awaiting_review" };
    delete states.executed;
    const entered = bundle.sessions.find((s) => s.sessionId === "m3").steps.at(-1).commit.newSession.stateEnteredAt;
    const early = previewMigration([bundle], flow, mapping(bundle, flow, states), wasm, { asOf: entered + 30_000 });
    const m3 = byCase(early)["case-m3"];
    assert.equal(m3.result, "attention");
    assert.equal(early.ok, false);
    assert.equal(m3.toState, "awaiting_review");
    assert.equal(m3.reasons.length, 2);
    assert.match(m3.reasons[0], /entry effects that a migration does not send: flag_for_review/);
    assert.match(m3.reasons[1], /clock keeps counting from when the case entered 'proposed'/);
    assert.equal(m3.after.find((m) => m.eventType === "EXPIRE").outcome.refusal, "GUARD_NOT_SATISFIED", "30 s after entering proposed: not yet");
    assert.equal(byCase(early)["case-m1"].result, "moves-changed", "the renamed state now flags on entry");
    assert.match(formatMigrationPreview(early).join("\n"), /PROPOSE_TOOL_CALL {2}AI: awaiting_review \(conditions failed\) → AI: awaiting_review \(conditions failed\) \+flag_for_review/, "the rename itself is not a change; the new effect is");
    assert.equal(early.renamed.proposed, "awaiting_review");
    const late = previewMigration([bundle], flow, mapping(bundle, flow, states), wasm, { asOf: entered + 60_000 });
    assert.equal(byCase(late)["case-m3"].after.find((m) => m.eventType === "EXPIRE").outcome.toState, "waiting", "60 s after entering proposed, not after the migration");
  });

  it("moving a case past what it was waiting for needs attention, even with no entry effects", () => {
    const flow = withLimit(300);
    const states = { waiting: "waiting", proposed: "waiting", auto_approved: "auto_approved" };
    const r = previewMigration([bundle], flow, mapping(bundle, flow, states), wasm);
    const m3 = byCase(r)["case-m3"];
    assert.equal(r.ok, false);
    assert.equal(m3.result, "attention");
    assert.deepEqual(m3.reasons, ["moving 'proposed' to 'waiting' skips what the case was waiting for: APPROVE_CALL, REJECT_CALL no longer possible"]);
    assert.deepEqual(r.renamed, {}, "proposed still exists in the new flow: not a rename");
    assert.equal(byCase(r)["case-m1"].result, "moves", "a move into proposed stays a move into proposed");
    const text = formatMigrationPreview(r).join("\n");
    assert.match(text, /APPROVE_CALL {2}HUMAN: executed \+call_tool → gone/);
    assert.match(text, /PROPOSE_TOOL_CALL {2}new → AI: /);
  });

  it("a pure rename is no change; an event dropped from a state the case keeps is a change, not attention", () => {
    const plain = renamed();
    delete plain.nodes.awaiting_review.onEnter;
    plain.version = "renamed-plain";
    const states = { waiting: "waiting", proposed: "awaiting_review", auto_approved: "auto_approved" };
    assert.equal(byCase(previewMigration([bundle], plain, mapping(bundle, plain, states), wasm))["case-m1"].result, "moves");

    const noReject = withLimit(500);
    noReject.version = "no-reject";
    delete noReject.nodes.proposed.transitions.REJECT_CALL;
    const r = previewMigration([bundle], noReject, mapping(bundle, noReject, { waiting: "waiting", proposed: "proposed", auto_approved: "auto_approved" }), wasm);
    assert.equal(byCase(r)["case-m3"].result, "moves-changed");
    assert.deepEqual(byCase(r)["case-m3"].reasons, []);
  });

  it("a state left out of the mapping, or mapped to a missing or terminal state, is refused and stays", () => {
    const flow = withLimit(300);
    const states = { waiting: "waiting", proposed: "nowhere", auto_approved: "closed" };
    const r = previewMigration([bundle], flow, mapping(bundle, flow, states), wasm);
    const c = byCase(r);
    assert.equal(r.ok, false);
    assert.equal(c["case-m3"].result, "refused-target");
    assert.match(c["case-m3"].reasons[0], /no state 'nowhere'/);
    assert.equal(c["case-m4"].result, "refused-target");
    assert.match(c["case-m4"].reasons[0], /'closed' is terminal/);
    const r2 = previewMigration([bundle], flow, mapping(bundle, flow, { waiting: "waiting" }), wasm);
    assert.equal(byCase(r2)["case-m3"].result, "refused-unmapped");
    assert.equal(r2.totals.refusedUnmapped, 2);
    assert.equal(r2.groups[0].result, "refused-unmapped", "refusals are listed first");
  });

  it("rejects bad mappings and a change of workflow id", () => {
    const flow = withLimit(300);
    const good = mapping(bundle, flow, identity);
    const bad = [
      [{ ...good, type: "x" }, /"type": "mowa.migration-mapping\/1-draft"/],
      [{ ...good, extra: 1 }, /unknown field 'extra'/],
      [{ ...good, states: {} }, /non-empty object/],
      [{ ...good, to: { flowHash: flowHashOf(baseFlow) } }, /not the new flow's hash/],
      [{ ...good, from: { flowHash: "0".repeat(64) } }, /No bundle holds the mapping's "from" flow/],
      [{ ...good, states: { waitng: "waiting" } }, /old flow doesn't have/],
      [{ ...good, states: { closed: "waiting" } }, /terminal in the old flow/],
    ];
    for (const [m, re] of bad) assert.throws(() => previewMigration([bundle], flow, m, wasm), (e) => e instanceof DiffInputError && re.test(e.message));
    const other = { ...flow, id: "example.other" };
    assert.throws(() => previewMigration([bundle], other, mapping(bundle, other, identity), wasm), /can't change the workflow id/);
  });

  it("the kernel refuses a mapping to another format; cases on another flow are skipped; it is deterministic", () => {
    const flow = withLimit(300);
    const m = { ...mapping(bundle, flow, identity), to: { flowHash: flowHashOf(flow), format: "mowa.record/9" } };
    const a = previewMigration([bundle], flow, m, wasm);
    assert.equal(a.totals.refusedKernel, 4);
    assert.equal(a.cases[0].result, "refused-kernel");
    assert.match(a.cases[0].reasons[0], /MAPPING_MISMATCH/);
    assert.equal(a.ok, false);
    assert.deepEqual(previewMigration([bundle], flow, m, wasm), a);
    const fromOther = { ...m, from: { flowHash: flowHashOf(baseFlow), format: "mowa.record/1-draft.1" } };
    assert.equal(previewMigration([bundle], flow, fromOther, wasm).totals.otherFlow, 5);
  });
});

describe("mowa-verify migrate-preview", () => {
  const dir = mkdtempSync(join(tmpdir(), "mowa-migrate-"));
  const write = (name, value) => {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(value));
    return p;
  };
  const run = (args) => spawnSync(process.execPath, [cli, "migrate-preview", ...args], { encoding: "utf8" });

  it("exits 0 when every open case moves, 1 when one needs attention, 2 on bad input or a tampered bundle", () => {
    const b = write("bundle.json", bundle);
    const f300 = withLimit(300);
    const ok = run(["--flow", write("f300.json", f300), "--map", write("m300.json", mapping(bundle, f300, identity)), b]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /PASS \(dry run\)/);

    const fr = renamed();
    const states = { ...identity, proposed: "awaiting_review" };
    delete states.executed;
    const review = run(["--flow", write("fr.json", fr), "--map", write("mr.json", mapping(bundle, fr, states)), "--as-of", "1970-01-01T00:01:00Z", "--json", b]);
    assert.equal(review.status, 1, review.stderr);
    const report = JSON.parse(review.stdout);
    assert.equal(report.asOf, 60_000);
    assert.equal(report.totals.attention, 1);

    assert.equal(run(["--flow", write("f300b.json", f300), b]).status, 2);
    const tampered = clone(bundle);
    tampered.sessions[0].steps[1].facts.facts["call:cost_cents"] = 1;
    const t = run(["--flow", write("f300c.json", f300), "--map", write("m300c.json", mapping(bundle, f300, identity)), write("tampered.json", tampered)]);
    assert.equal(t.status, 2);
    assert.match(t.stderr, /failed verification/);
  });
});

describe("migration preview with a kernel before migrate (simulated)", () => {
  // A kernel without migrateJson (0.14 and earlier): the move is simulated, with the same results.
  const older = { ...wasm, migrateJson: undefined };
  it("gives the same cases as the dry run, marked simulated, and notes a format change it can't simulate", () => {
    const flow = withLimit(300);
    const m = mapping(bundle, flow, identity);
    const sim = previewMigration([bundle], flow, m, older);
    const dry = previewMigration([bundle], flow, m, wasm);
    assert.equal(sim.simulated, true);
    assert.deepEqual(sim.totals, dry.totals);
    assert.deepEqual(sim.cases.map((c) => [c.sessionId, c.result, c.toState]), dry.cases.map((c) => [c.sessionId, c.result, c.toState]));
    assert.match(formatMigrationPreview(sim)[0], /^PASS \(simulated\)/);
    const other = { ...m, to: { flowHash: flowHashOf(flow), format: "mowa.record/9" } };
    assert.match(previewMigration([bundle], flow, other, older).notes[0], /format change is not simulated/);
  });
});
