// Person signatures in @mowaos/verify: docs/vectors/person-signature.json, real bundles
// signed with the vectors' test key, and the CLI flags (docs/person-signatures.md).
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MowaBrowserHost, WasmKernelBridge, MemoryStorage, OutboxDispatcher } from "../../host-browser/dist/index.js";
import {
  checkPersonSignature,
  effectDecisionMessage,
  evaluatePeople,
  parsePeopleFile,
  personKey,
  personSignatureMessage,
  verifyBundle,
} from "../dist/index.js";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "dist", "cli.js");
const wasmPkg = require(resolve(here, "..", "wasm", "mowa_wasm.js"));
const V = JSON.parse(readFileSync(resolve(here, "../../../docs/vectors/person-signature.json"), "utf8"));
const utf8 = (b) => new TextDecoder().decode(b);
const pkcs8 = (seed) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const ALICE = pkcs8(Buffer.from(V.testKey.seed, "hex"));
const MALLORY = pkcs8(createHash("sha256").update("not alice, test only").digest());
const keyIdOf = (priv) => createHash("sha256").update(rawPub(priv)).digest("hex");
const rawPub = (priv) => Buffer.from(priv.export({ format: "jwk" }).x, "base64url");
const sig = (priv, message) => sign(null, message, priv).toString("base64");

describe("person signature vectors (docs/vectors/person-signature.json)", () => {
  it("rebuilds the signed bytes, the keyId, and checks both signatures", async () => {
    const state = { sessionId: V.step.sessionId, prevResultHash: V.step.prevResultHash };
    assert.equal(utf8(personSignatureMessage(V.step.event, state)), V.step.message);
    const key = await personKey(V.testKey.actorId, V.testKey.publicKey);
    assert.equal(key.keyId, V.testKey.keyId);
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event, state), V.step.signature), true);
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event, { ...state, prevResultHash: null }), V.step.signature), false, "the signature covers the state it was given in");
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event, { ...state, sessionId: "case-2" }), V.step.signature), false, "and the session");
    // The 0.10.1 form, over the event alone, still checks.
    assert.equal(utf8(personSignatureMessage(V.step.event)), V.stepEventOnly.message);
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event), V.stepEventOnly.signature), true);
    const e = V.effectDecision;
    assert.equal(utf8(effectDecisionMessage(e.effectId, e.decision, e.transitionId)), e.message);
    assert.equal(await checkPersonSignature(key, effectDecisionMessage(e.effectId, e.decision, e.transitionId), e.signature), true);
    assert.equal(await checkPersonSignature(key, effectDecisionMessage(e.effectId, "REJECT", e.transitionId), e.signature), false, "a confirm's signature is not a reject's");

    const changed = { ...V.step.event, payload: { ticket: "T-2" } };
    assert.equal(await checkPersonSignature(key, personSignatureMessage(changed, state), V.step.signature), false, "the signature covers the payload");
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event, state), "AAAA"), false);
    assert.equal(await checkPersonSignature(key, personSignatureMessage(V.step.event, state), "not base64!"), false);
    assert.deepEqual(parsePeopleFile(`# people\n${V.testKey.peopleLine}\n\n`), [[V.testKey.actorId, V.testKey.publicKey]]);
  });

  it("trusts keys only for a person's actor id, and refuses keys that must never be trusted", async () => {
    await assert.rejects(personKey("ai:agent", V.testKey.publicKey), /person:<name>/);
    await assert.rejects(personKey("person:", V.testKey.publicKey), /person:<name>/);
    await assert.rejects(personKey("person:bob", "AAAA"), /32-byte/);
    await assert.rejects(personKey("person:bob", Buffer.alloc(32).toString("base64")), /small-order|not a canonical/);
  });
});

function flow() {
  return {
    id: "PERSON_FLOW", version: "1", status: "ACTIVE", startNode: "OPEN", startActors: ["AI"], effectiveFrom: 0, declaredFacts: {},
    nodes: {
      OPEN: { id: "OPEN", type: "t", tier: "T1", transitions: { REVIEW: { to: "REVIEWED", allowedActors: ["HUMAN"] } } },
      REVIEWED: { id: "REVIEWED", type: "t", tier: "T1", transitions: { APPROVE: { to: "DONE", allowedActors: ["HUMAN"] } } },
      DONE: { id: "DONE", type: "t", tier: "T1", terminal: true, onEnter: [{ kind: "notify", payload: {} }] },
    },
  };
}

/**
 * A real bundle: an agent starts, two people act. `signers` gives, per person step, the
 * key that signs it (null: unsigned), and optionally `wrong` to sign another event.
 */
async function bundleOf(signers) {
  const storage = new MemoryStorage();
  const host = new MowaBrowserHost(new WasmKernelBridge(wasmPkg), { storage, outboxDispatcher: new OutboxDispatcher(storage), requireSystemReferences: false });
  const { flowHash } = await host.installFlow(flow());
  const ev = (id, type, ts, actor) => ({ id, type, source: "test", caseId: "C", timestamp: ts, idempotencyKey: id, actor, payload: {} });
  await host.startSession({ sessionId: "S", event: ev("e0", "INIT", 1, { type: "AI", id: "ai:agent" }), flowHash, ctx: { asOf: 1 } });
  const steps = [["e1", "REVIEW", 2], ["e2", "APPROVE", 3]];
  for (const [i, [id, type, ts]] of steps.entries()) {
    const s = signers[i];
    const event = ev(id, type, ts, { type: "HUMAN", id: s?.actorId ?? "person:alice" });
    const contextRefs = {};
    if (s?.priv) {
      const signed = s.wrong ? { ...event, payload: { other: true } } : event;
      // The state the person saw: this session and its latest result hash (or another, to test).
      const prevResultHash = s.prevFrom !== undefined ? s.prevFrom : ((await storage.getSession("S")).lastResultHash ?? null);
      contextRefs.personKey = keyIdOf(s.priv);
      contextRefs.personSig = sig(s.priv, s.v1 ? personSignatureMessage(signed) : personSignatureMessage(signed, { sessionId: "S", prevResultHash }));
    }
    if (s?.refs) Object.assign(contextRefs, s.refs);
    await host.advanceSession({ sessionId: "S", event, ctx: { asOf: ts, contextRefs } });
  }
  return host.exportVerificationBundle(["S"]);
}

const people = async () => [await personKey(V.testKey.actorId, V.testKey.publicKey)];
const alice = { actorId: "person:alice", priv: ALICE };

describe("person signatures in a bundle", () => {
  it("SIGNED when every person step is signed by their key; the agent's steps are not counted", async () => {
    const r = await verifyBundle(await bundleOf([alice, alice]), { people: await people(), requirePersonSignatures: true });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.people.verdict, "SIGNED");
    assert.deepEqual(r.people.steps.map((s) => [s.version, s.actorId, s.result]), [[1, "person:alice", "OK"], [2, "person:alice", "OK"]]);
  });

  it("NOT_CHECKED without keys: the bundle still passes, unless signatures are required", async () => {
    const bundle = await bundleOf([alice, alice]);
    let r = await verifyBundle(bundle);
    assert.equal(r.ok, true);
    assert.equal(r.people.verdict, "NOT_CHECKED");
    assert.match(r.people.reason, /who acted is as the host recorded it/);
    r = await verifyBundle(bundle, { requirePersonSignatures: true });
    assert.equal(r.ok, false);
    assert.equal(r.integrityOk, true);
  });

  it("UNSIGNED for a missing or untrusted signature; SIGNATURE_FAIL when required", async () => {
    const bundle = await bundleOf([alice, { actorId: "person:alice", priv: MALLORY }]);
    let r = await verifyBundle(bundle, { people: await people() });
    assert.equal(r.ok, true);
    assert.equal(r.people.verdict, "UNSIGNED");
    assert.deepEqual(r.people.steps.map((s) => s.result), ["OK", "UNTRUSTED"]);
    r = await verifyBundle(bundle, { people: await people(), requirePersonSignatures: true });
    assert.equal(r.ok, false);
    assert.equal(r.people.verdict, "SIGNATURE_FAIL");

    const unsigned = await bundleOf([alice, null]);
    r = await verifyBundle(unsigned, { people: await people(), requirePersonSignatures: true });
    assert.deepEqual(r.people.steps.map((s) => s.result), ["OK", "MISSING"]);
    assert.equal(r.ok, false);
  });

  it("a key trusted for one person does not vouch for another", async () => {
    const bundle = await bundleOf([alice, { actorId: "person:bob", priv: ALICE }]);
    const r = await verifyBundle(bundle, { people: await people(), requirePersonSignatures: true });
    assert.deepEqual(r.people.steps.map((s) => [s.actorId, s.result]), [["person:alice", "OK"], ["person:bob", "UNTRUSTED"]]);
    assert.equal(r.ok, false);
  });

  it("fails a signature over another event, and malformed refs, even when not required", async () => {
    let r = await verifyBundle(await bundleOf([alice, { ...alice, wrong: true }]), { people: await people() });
    assert.equal(r.integrityOk, true, "the record itself is consistent");
    assert.equal(r.people.verdict, "SIGNATURE_FAIL");
    assert.equal(r.people.steps[1].result, "SIGNATURE_INVALID");
    assert.equal(r.ok, false);

    r = await verifyBundle(await bundleOf([alice, { refs: { personSig: "AAAA" } }]), { people: await people() });
    assert.equal(r.people.steps[1].result, "MALFORMED");
    assert.equal(r.ok, false);
  });

  it("a signature cannot be moved or edited without breaking the record", async () => {
    const bundle = await bundleOf([alice, alice]);
    const moved = JSON.parse(JSON.stringify(bundle));
    const refs = (i) => moved.sessions[0].steps[i].ctx.contextRefs;
    refs(2).personSig = refs(1).personSig;
    const r = await verifyBundle(moved, { people: await people() });
    assert.equal(r.integrityOk, false, "contextRefs are inside decisionHash");
    assert.equal(r.people.steps[1].result, "SIGNATURE_INVALID");
  });

  it("EVENT_ONLY for a 0.10.1 signature over the event alone: not refused, but not enough when required", async () => {
    const bundle = await bundleOf([alice, { ...alice, v1: true }]);
    let r = await verifyBundle(bundle, { people: await people() });
    assert.deepEqual(r.people.steps.map((s) => s.result), ["OK", "EVENT_ONLY"]);
    assert.equal(r.people.verdict, "UNSIGNED");
    assert.match(r.people.reason, /0\.10\.1 form, over the event alone/);
    r = await verifyBundle(bundle, { people: await people(), requirePersonSignatures: true });
    assert.equal(r.ok, false);
  });

  it("a signature given in one case state does not fit another, so a host cannot record it later", async () => {
    // Alice signs APPROVE as if the case were still at its start: recorded after REVIEW, it does not fit.
    const r = await verifyBundle(await bundleOf([alice, { ...alice, prevFrom: null }]), { people: await people() });
    assert.equal(r.integrityOk, true);
    assert.equal(r.people.steps[1].result, "SIGNATURE_INVALID");
    assert.equal(r.people.verdict, "SIGNATURE_FAIL");
  });

  it("confirm and reject decisions in the bundle are checked like steps", async () => {
    const base = await bundleOf([alice, alice]);
    const last = base.sessions[0].steps.at(-1).commit;
    const effectId = last.outbox[0].id;
    const transitionId = last.audit.transitionId;
    const decision = (over = {}, signer = ALICE, signedDecision = "CONFIRM") => ({
      sessionId: "S", effectId, transitionId, decision: "CONFIRM", by: "person:alice", at: 4,
      personKey: keyIdOf(signer), personSig: sig(signer, effectDecisionMessage(effectId, signedDecision, transitionId)), ...over,
    });
    const check = async (decisions, required = false) => {
      const status = decisions[0]?.decision === "REJECT" ? "REJECTED" : "DISPATCHED";
      const effectStatuses = [{ sessionId: "S", effectId, transitionId, status, awaitedConfirmation: true }];
      return verifyBundle({ ...base, effectStatuses, effectDecisions: decisions }, { people: await people(), requirePersonSignatures: required });
    };

    let r = await check([decision()], true);
    assert.equal(r.ok, true, JSON.stringify(r.people));
    assert.deepEqual(r.people.decisions.map((d) => d.result), ["OK"]);

    const { personKey: _k, personSig: _s, ...unsigned } = decision();
    r = await check([unsigned]);
    assert.deepEqual([r.people.decisions[0].result, r.people.verdict, r.ok], ["MISSING", "UNSIGNED", true]);
    assert.equal((await check([unsigned], true)).ok, false, "required: an unsigned confirm fails");

    assert.equal((await check([decision({}, MALLORY)])).people.decisions[0].result, "UNTRUSTED");
    assert.equal((await check([decision({}, ALICE, "REJECT")])).people.decisions[0].result, "SIGNATURE_INVALID", "a reject's signature is not a confirm's");
    assert.equal((await check([decision({ effectId: "f".repeat(32) })])).people.decisions[0].result, "NOT_IN_RECORD");
    r = await check([decision(), decision({ decision: "REJECT" }, ALICE, "REJECT")]);
    assert.deepEqual(r.people.decisions.map((d) => d.result), ["DUPLICATE", "DUPLICATE"], "one decision per effect");
    assert.equal(r.people.verdict, "SIGNATURE_FAIL");
  });

  it("catches a confirmed or rejected effect whose decision was omitted, and notes effects still waiting", async () => {
    const base = await bundleOf([alice, alice]);
    const last = base.sessions[0].steps.at(-1).commit;
    const effectId = last.outbox[0].id;
    const transitionId = last.audit.transitionId;

    // 1. Waiting for a person: allowed under --require-person-signatures, and noted as host-asserted.
    const waiting = { ...base, effectStatuses: [{ sessionId: "S", effectId, transitionId, status: "AWAIT_CONFIRMATION", awaitedConfirmation: true }] };
    let r = await verifyBundle(waiting, { people: await people(), requirePersonSignatures: true });
    assert.equal(r.ok, true);
    assert.equal(r.people.verdict, "SIGNED");
    assert.equal(r.people.hostEffects?.awaitingConfirmation, 1);

    // 2. Confirmed after waiting, with its decision left out of effectDecisions: UNDECIDED, fails when required.
    const omittedConfirm = { ...base, effectStatuses: [{ sessionId: "S", effectId, transitionId, status: "DISPATCHED", awaitedConfirmation: true }] };
    r = await verifyBundle(omittedConfirm, { people: await people() });
    assert.deepEqual([r.ok, r.people.verdict, r.people.decisions[0].result, r.people.decisions[0].decision], [true, "UNSIGNED", "UNDECIDED", "CONFIRM"]);
    r = await verifyBundle(omittedConfirm, { people: await people(), requirePersonSignatures: true });
    assert.deepEqual([r.ok, r.people.verdict, r.people.decisions[0].result], [false, "SIGNATURE_FAIL", "UNDECIDED"]);
    assert.match(r.people.reason, /without a recorded decision in the bundle/);

    // 3. Rejected with its decision left out: UNDECIDED, fails when required.
    const omittedReject = { ...base, effectStatuses: [{ sessionId: "S", effectId, transitionId, status: "REJECTED" }] };
    r = await verifyBundle(omittedReject, { people: await people(), requirePersonSignatures: true });
    assert.deepEqual([r.ok, r.people.verdict, r.people.decisions[0].decision, r.people.decisions[0].result], [false, "SIGNATURE_FAIL", "REJECT", "UNDECIDED"]);

    // 4. Host omits effectStatuses completely when an effect was produced: cannot stay silent when signatures are required.
    const { effectStatuses: _es, ...silent } = base;
    r = await verifyBundle(silent, { people: await people(), requirePersonSignatures: true });
    assert.deepEqual([r.ok, r.people.verdict, r.people.decisions[0].result], [false, "SIGNATURE_FAIL", "UNDECIDED"]);

    // 5. Contradictory status (CONFIRM decision, yet status claims AWAIT_CONFIRMATION) fails as MALFORMED.
    const contradicted = {
      ...waiting,
      effectDecisions: [{
        sessionId: "S", effectId, transitionId, decision: "CONFIRM", by: "person:alice", at: 4,
        personKey: keyIdOf(ALICE), personSig: sig(ALICE, effectDecisionMessage(effectId, "CONFIRM", transitionId)),
      }],
    };
    r = await verifyBundle(contradicted, { people: await people() });
    assert.deepEqual([r.ok, r.people.verdict, r.people.decisions[0].result], [false, "SIGNATURE_FAIL", "MALFORMED"]);
  });

  it("evaluatePeople needs no kernel and ignores malformed shapes", async () => {
    const r = await evaluatePeople({ sessions: [null, { sessionId: "x", steps: [null, { event: "no" }] }] }, { people: await people() });
    assert.equal(r.verdict, "SIGNED");
    assert.deepEqual(r.steps, []);
  });
});

describe("mowa-verify --people", () => {
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  it("prints a PEOPLE line, and fails when required and unsigned", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-person-cli-"));
    try {
      const signed = resolve(dir, "signed.json");
      writeFileSync(signed, JSON.stringify(await bundleOf([alice, alice])));
      const half = resolve(dir, "half.json");
      writeFileSync(half, JSON.stringify(await bundleOf([alice, null])));
      const file = resolve(dir, "people.keys");
      writeFileSync(file, `# who may sign\n${V.testKey.peopleLine}\n`);

      let r = run(signed);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^PEOPLE NOT CHECKED: no person keys given \(--people\)/m);

      r = run(signed, "--people", file, "--require-person-signatures");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^PEOPLE SIGNED \(required\): 2 step\(s\) by people, each signed by a key trusted for them over the event and the case state\.$/m);

      r = run(half, "--people", V.testKey.peopleLine);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^PEOPLE UNSIGNED: 1 step\(s\) by people not signed by a key trusted for them\.\n  - S step 2 by person:alice: MISSING$/m);

      r = run(half, "--people", file, "--require-person-signatures");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^PEOPLE FAIL \(required\): /m);

      r = run(half, "--require-person-signatures");
      assert.equal(r.status, 2);
      assert.match(r.stderr, /needs --people/);
      r = run(half, "--people", "ai:x=AAAA");
      assert.equal(r.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
