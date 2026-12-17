// "What if the rules changed?": the seeded history is the same everywhere and verifies,
// each control gives the outcome counts the page shows, and what-if links round-trip
// and reject anything malformed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import * as verify from "../../packages/verify/dist/index.js";
import { decodeWhatIf, encodeWhatIf, LinkError } from "../link.js";
import { APPROVERS, WHATIF_FLOW, candidateFlow, describeOutcome, generateHistory } from "../whatif.js";

const require = createRequire(import.meta.url);
const kernel = require("../../pkg/mowa_wasm.js");
const history = generateHistory(kernel);
const totals = (candidate) => verify.diffBundles([history], candidate, kernel).totals;

describe("what-if history", () => {
  it("is a valid, domain-neutral flow", () => {
    assert.equal(JSON.parse(kernel.loadFlowJson(JSON.stringify(WHATIF_FLOW))).status, "OK");
    assert.match(WHATIF_FLOW.id, /^example\./);
  });

  it("is 200 cases, the same on every run, and verifies", async () => {
    assert.equal(history.sessions.length, 200);
    assert.equal(JSON.stringify(generateHistory(kernel)), JSON.stringify(history));
    const report = await verify.verifyBundleWith(history, kernel);
    assert.ok(report.ok, JSON.stringify(report.errors?.slice(0, 2)));
    assert.equal(report.totalStepsVerified, 643);
  });

  it("the unchanged controls change nothing; the candidate keeps its id", () => {
    const t = totals(candidateFlow());
    assert.equal(t.unchanged, 200);
    assert.equal(candidateFlow().id, WHATIF_FLOW.id);
  });

  it("a lower limit sends 23 cases to review; a higher one sends 31 to a person; another approver refuses 43", () => {
    assert.deepEqual({ ...totals(candidateFlow({ limit: 300 })) }, { cases: 200, unchanged: 177, changed: 23, needsFacts: 0, refused: 0, notApplicable: 0, expected: 0, unexpected: 23 });
    assert.equal(totals(candidateFlow({ limit: 800 })).changed, 31);
    const t = totals(candidateFlow({ approver: "SUPERVISOR" }));
    assert.equal(t.refused, 43);
    assert.equal(t.changed, 0);
  });

  it("describes outcomes in plain words", () => {
    assert.equal(describeOutcome({ refusal: "UNAUTHORIZED" }), "refused: UNAUTHORIZED");
    assert.equal(describeOutcome({ toState: "blocked", guardFailed: true, terminal: false, effects: [{ kind: "flag_for_review", payload: {} }] }), "blocked (a check failed) + flag_for_review");
    assert.equal(describeOutcome(null), "—");
  });
});

describe("what-if links", () => {
  it("round-trip the controls, a whole flow, and the case shown", async () => {
    const a = await decodeWhatIf(await encodeWhatIf({ limit: 300, approver: "SUPERVISOR", sessionId: "past-002" }), APPROVERS);
    assert.deepEqual(a, { limit: 300, approver: "SUPERVISOR", flow: null, sessionId: "past-002" });
    const flow = candidateFlow({ limit: 120 });
    const b = await decodeWhatIf(await encodeWhatIf({ flow }), APPROVERS);
    assert.deepEqual(b.flow, flow);
    assert.equal(b.limit, null);
  });

  it("reject anything malformed", async () => {
    const bad = async (data) => {
      const json = new TextEncoder().encode(JSON.stringify(data));
      const z = new Uint8Array(await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
      return btoa(String.fromCharCode(...z)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    for (const data of [
      { v: 2, l: 1, a: "HUMAN" },
      { v: 1, l: -1, a: "HUMAN" },
      { v: 1, l: 1.5, a: "HUMAN" },
      { v: 1, l: 1, a: "AI" },
      { v: 1, f: [] },
      { v: 1, l: 1, a: "HUMAN", c: "bad case id!" },
    ]) {
      await assert.rejects(decodeWhatIf(await bad(data), APPROVERS), LinkError, JSON.stringify(data));
    }
    await assert.rejects(decodeWhatIf("not*base64", APPROVERS), LinkError);
  });
});
