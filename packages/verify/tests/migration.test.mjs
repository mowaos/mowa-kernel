// Recorded migrations in @mowaos/verify (docs/migration.md, sections 4.3–4.5; since 0.15):
// replay of migration steps, and the two approvals, a person's signature for one case and
// an operator's signed batch of cases, with each way an approval can fail, the draft.2
// bridge, and the CLI's flags and exit codes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import {
  buildMigrationBatch,
  canon,
  evaluateMigrations,
  loadReferenceKernels,
  loadWasmModule,
  mappingHashOf,
  migrationBatchMessage,
  operatorKey,
  parseMigrationRef,
  personKey,
  personSignatureMessage,
  verifyBundle,
} from "../dist/index.js";
import {
  ALICE,
  baseFlowHash,
  buildBatch,
  casesOf,
  clone,
  mappingFor,
  migrate,
  newFlow,
  OPERATOR_ID,
  OPS,
  personApproval,
  recordCorpus,
  testKey,
} from "./migration.fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/cli.js");
const wasm = loadWasmModule();
const D3 = wasm.recordFormat();
const D2 = "mowa.record/1-draft.2";
const operator = { type: "HUMAN", id: OPERATOR_ID };
const alice = { type: "HUMAN", id: "person:alice" };

let corpus;
let keys;
before(async () => {
  corpus = await recordCorpus(wasm);
  keys = {
    operators: [await operatorKey(OPERATOR_ID, OPS.publicKey)],
    people: [await personKey("person:alice", ALICE.publicKey)],
  };
});

/** m1 and m3 moved by an operator batch (with its options), m4 by alice's signature. */
async function migrated(batchOptions = {}, { batchCases = ["m1", "m3"], migrateCases = ["m1", "m3"], actor = operator, refsFor } = {}) {
  const mapping = mappingFor(D3, D3);
  const b = await buildBatch(casesOf(corpus, batchCases), { mappingHash: mappingHashOf(mapping), fromFormat: D3, toFormat: D3, ...batchOptions });
  let out = migrate(corpus, wasm, migrateCases, {
    actor,
    mapping,
    approve: (m) => (refsFor ? refsFor(m, b) : { "mowa.migration": b.refs[m.sessionId] }),
  });
  out.migrationBatches = { [b.hash]: b.entry };
  out = migrate(out, wasm, ["m4"], { actor: alice, mapping, approve: personApproval() });
  return { bundle: out, batch: b, mapping };
}

const stepOf = (bundle, sessionId) => bundle.sessions.find((s) => s.sessionId === sessionId).steps.at(-1);
const resultOf = (report, sessionId) => report.migrations.steps.find((s) => s.sessionId === sessionId);

describe("replay of migration steps", () => {
  it("1. a bundle with migration steps verifies: both flows, the mapping, the kernel's migrate", async () => {
    const { bundle } = await migrated();
    const r = await verifyBundle(bundle, keys);
    assert.deepEqual(r.errors, []);
    assert.equal(r.integrityOk, true);
    assert.equal(r.ok, true);
    assert.equal(r.totalStepsVerified, 4 + 1 + 2 + 2 + 3);
    const m1 = stepOf(bundle, "m1");
    assert.equal(m1.commit.audit.mappingHash, mappingHashOf(bundle.mappings[m1.commit.audit.mappingHash]));
    assert.notEqual(m1.commit.audit.fromFlowHash, m1.commit.newSession.flowHash);
  });

  it("2. a changed mapping, a missing mapping, a missing old flow or a wrong call fail integrity", async () => {
    const { bundle } = await migrated();
    const hash = stepOf(bundle, "m1").commit.audit.mappingHash;

    const edited = clone(bundle);
    edited.mappings[hash].states.proposed = "waiting";
    let r = await verifyBundle(edited, keys);
    assert.equal(r.integrityOk, false);
    assert.ok(r.errors.some((e) => e.field === `mappings.${hash}`), "the mapping no longer hashes to its key");

    const noMapping = clone(bundle);
    delete noMapping.mappings;
    r = await verifyBundle(noMapping, keys);
    assert.ok(r.errors.some((e) => e.field === "audit.mappingHash" && /missing from bundle.mappings/.test(e.message)));

    const noOldFlow = clone(bundle);
    delete noOldFlow.flows[stepOf(bundle, "m1").commit.audit.fromFlowHash];
    r = await verifyBundle(noOldFlow, keys);
    assert.equal(r.integrityOk, false);

    const asAdvance = clone(bundle);
    stepOf(asAdvance, "m1").call = "advance";
    r = await verifyBundle(asAdvance, keys);
    assert.ok(r.errors.some((e) => e.field === "call" && /records a migration/.test(e.message)));
  });

  it("3. a rewritten migration commit fails replay, and the kernel's refusal is named", async () => {
    const { bundle } = await migrated();
    const moved = clone(bundle);
    stepOf(moved, "m3").commit.newSession.currentNode = "waiting";
    let r = await verifyBundle(moved, keys);
    assert.ok(r.errors.some((e) => e.field === "commit" && e.sessionId === "m3"));

    // A migration the kernel refuses: by an agent (rule 7, MIGRATION_ACTOR).
    const byAgent = clone(bundle);
    stepOf(byAgent, "m4").event.actor = { type: "AI", id: "agent" };
    r = await verifyBundle(byAgent, keys);
    assert.ok(r.errors.some((e) => /MIGRATION_ACTOR/.test(e.message)), JSON.stringify(r.errors));
  });

  it("4. a draft.2 case moves to draft.3 in one step, and the mixed bundle verifies", async () => {
    const draft2 = loadReferenceKernels().find((k) => k.recordFormat() === D2);
    assert.ok(draft2, "the verifier ships the draft.2 reference kernel");
    const old = await recordCorpus(draft2);
    const mapping = mappingFor(D2, D3);
    const b = await buildBatch(casesOf(old, ["m1", "m2"]), { mappingHash: mappingHashOf(mapping), fromFormat: D2, toFormat: D3 });
    const bundle = migrate(old, wasm, ["m1", "m2"], { actor: operator, mapping, approve: (m) => ({ "mowa.migration": b.refs[m.sessionId] }) });
    bundle.migrationBatches = { [b.hash]: b.entry };
    const r = await verifyBundle(bundle, keys);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.recordFormats, [D2, D3]);
    assert.equal(r.migrations.verdict, "APPROVED");
    assert.equal(stepOf(bundle, "m1").commit.newSession.format, D3);

    // The batch must name the formats: one that says draft.3 → draft.3 does not cover it.
    const wrong = await buildBatch(casesOf(old, ["m1", "m2"]), { mappingHash: mappingHashOf(mapping), fromFormat: D3, toFormat: D3 });
    const bad = migrate(old, wasm, ["m1"], { actor: operator, mapping, approve: (m) => ({ "mowa.migration": wrong.refs[m.sessionId] }) });
    bad.migrationBatches = { [wrong.hash]: wrong.entry };
    const r2 = await verifyBundle(bad, keys);
    assert.equal(resultOf(r2, "m1").result, "NOT_COVERED");
    assert.equal(r2.ok, false);
  });
});

describe("migration approvals", () => {
  it("5. approved by a trusted batch and a trusted person; each batch is reported once", async () => {
    const { bundle, batch } = await migrated();
    const r = await verifyBundle(bundle, keys);
    assert.equal(r.migrations.verdict, "APPROVED");
    assert.deepEqual(r.migrations.steps.map((s) => [s.sessionId, s.approval, s.result]), [
      ["m1", "batch", "OK"],
      ["m3", "batch", "OK"],
      ["m4", "person", "OK"],
    ]);
    assert.equal(r.migrations.batches.length, 1);
    assert.deepEqual(r.migrations.batches[0], {
      hash: batch.hash,
      operatorId: OPERATOR_ID,
      keyId: OPS.keyId,
      size: 2,
      mappingHash: batch.entry.batch.mappingHash,
      notAfter: null,
      result: "OK",
      cases: ["m1", "m3"],
    });
    // The person report leaves migration steps to the migration report.
    assert.ok(r.people.steps.every((s) => !(s.sessionId === "m4" && s.version === 2)));
  });

  it("6. without keys, approvals are UNTRUSTED: reported, not evidence, and fail only when required", async () => {
    const { bundle } = await migrated();
    let r = await verifyBundle(bundle);
    assert.equal(r.migrations.verdict, "UNAPPROVED");
    assert.equal(r.ok, true);
    assert.ok(r.migrations.steps.every((s) => s.result === "UNTRUSTED"));
    r = await verifyBundle(bundle, { requireMigrationApproval: true });
    assert.equal(r.migrations.verdict, "FAIL");
    assert.equal(r.ok, false);
  });

  it("7. a step without an approval is MISSING; with both kinds it is MALFORMED", async () => {
    const none = await migrated({}, { refsFor: () => ({}) });
    let r = await verifyBundle(none.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "MISSING");
    assert.equal(r.migrations.verdict, "UNAPPROVED");
    r = await verifyBundle(none.bundle, { ...keys, requireMigrationApproval: true });
    assert.equal(r.ok, false);

    const both = await migrated({}, { refsFor: (m, b) => ({ "mowa.migration": b.refs[m.sessionId], ...personApproval()(m) }) });
    r = await verifyBundle(both.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "MALFORMED");
    assert.equal(r.migrations.verdict, "FAIL");
  });

  it("8. a batch signed by another key, or altered after signing, fails", async () => {
    const forged = await migrated({ key: testKey("not ops") });
    forged.bundle.migrationBatches[forged.batch.hash].keyId = OPS.keyId;
    let r = await verifyBundle(forged.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "SIGNATURE_INVALID");
    assert.equal(r.migrations.batches[0].result, "SIGNATURE_INVALID");
    assert.equal(r.ok, false);

    const altered = await migrated();
    altered.bundle.migrationBatches[altered.batch.hash].batch.size = 3;
    r = await verifyBundle(altered.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "MALFORMED", "the batch no longer hashes to its key");
  });

  it("9. a batch that does not cover the step: another actor, another mapping, a case not in it, a stale case", async () => {
    // The step's actor is not the batch's operator.
    const otherActor = await migrated({}, { actor: { type: "HUMAN", id: "operator:other" } });
    let r = await verifyBundle(otherActor.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "NOT_COVERED");
    assert.match(resultOf(r, "m1").reason, /not the batch's operator/);

    // The batch approves another mapping.
    const otherMapping = await migrated({ mappingHash: "f".repeat(64) });
    r = await verifyBundle(otherMapping.bundle, keys);
    assert.match(resultOf(r, "m1").reason, /another mapping/);

    // m3 is migrated with m1's leaf: the case at that leaf is m1.
    const wrongLeaf = await migrated({}, { refsFor: (m, b) => ({ "mowa.migration": b.refs.m1 }) });
    r = await verifyBundle(wrongLeaf.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "OK");
    assert.equal(resultOf(r, "m3").result, "NOT_COVERED");

    // The batch was built when m2 was at another step: the case moved on since (rule 8).
    const stale = clone(casesOf(corpus, ["m1", "m2"]));
    stale[1].prevResultHash = "0".repeat(64);
    const mapping = mappingFor(D3, D3);
    const b = await buildBatch(stale, { mappingHash: mappingHashOf(mapping), fromFormat: D3, toFormat: D3 });
    const bundle = migrate(corpus, wasm, ["m2"], { actor: operator, mapping, approve: (m) => ({ "mowa.migration": b.refs[m.sessionId] }) });
    bundle.migrationBatches = { [b.hash]: b.entry };
    r = await verifyBundle(bundle, keys);
    assert.equal(resultOf(r, "m2").result, "NOT_COVERED");
    assert.equal(r.migrations.verdict, "FAIL");
  });

  it("10. a batch of one has an empty path; a batch past its notAfter is EXPIRED", async () => {
    const one = await migrated({}, { batchCases: ["m3"], migrateCases: ["m3"] });
    assert.match(one.batch.refs.m3, /;path=$/);
    let r = await verifyBundle(one.bundle, keys);
    assert.equal(resultOf(r, "m3").result, "OK");
    assert.deepEqual(parseMigrationRef(one.batch.refs.m3).path, []);

    // The steps are decided at 100000; a batch that ends at 99999 no longer approves them.
    const expired = await migrated({ notAfter: 99_999 });
    r = await verifyBundle(expired.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "EXPIRED");
    assert.equal(r.migrations.verdict, "UNAPPROVED");
    r = await verifyBundle(expired.bundle, { ...keys, requireMigrationApproval: true });
    assert.equal(r.ok, false);
    const onTime = await migrated({ notAfter: 100_000 });
    r = await verifyBundle(onTime.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "OK");
  });

  it("11. a person's migration signature binds the mapping; a person-signature/2 over the event does not count", async () => {
    // Alice signed for another mapping: a host cannot apply her signature with this one.
    const other = await migrated({}, {});
    const step = stepOf(other.bundle, "m4");
    const prev = other.bundle.sessions.find((s) => s.sessionId === "m4").steps.at(-2).commit.audit.resultHash;
    step.ctx.contextRefs["mowa.personSig"] = personApproval()({
      sessionId: "m4",
      event: step.event,
      mappingHash: "e".repeat(64),
      prevResultHash: prev,
    })["mowa.personSig"];
    // ctx is covered by decisionHash, so rebuild the step with the kernel to keep integrity.
    const rebuilt = migrate(corpus, wasm, ["m4"], {
      actor: alice,
      mapping: other.mapping,
      approve: () => clone(step.ctx.contextRefs),
    });
    let r = await verifyBundle(rebuilt, keys);
    assert.deepEqual(r.errors, []);
    assert.equal(resultOf(r, "m4").result, "SIGNATURE_INVALID");

    const asPersonSig = migrate(corpus, wasm, ["m4"], {
      actor: alice,
      mapping: other.mapping,
      approve: (m) => ({
        "mowa.personKey": ALICE.keyId,
        "mowa.personSig": ALICE.sign(personSignatureMessage(m.event, { sessionId: m.sessionId, prevResultHash: m.prevResultHash })),
      }),
    });
    r = await verifyBundle(asPersonSig, keys);
    assert.equal(resultOf(r, "m4").result, "SIGNATURE_INVALID");

    // A person's signature on a step by an operator id is not a person's approval.
    const notPerson = migrate(corpus, wasm, ["m4"], { actor: operator, mapping: other.mapping, approve: personApproval() });
    r = await verifyBundle(notPerson, keys);
    assert.equal(resultOf(r, "m4").result, "NOT_COVERED");
  });

  it("12. mowa.migration on a step that is not a migration fails; its grammar is checked", async () => {
    const bundle = clone(corpus);
    const report = await evaluateMigrations({
      sessions: [{ sessionId: "x", steps: [{ event: { actor: operator }, ctx: { contextRefs: { "mowa.migration": `batch=${"a".repeat(64)};leaf=0;path=` } }, commit: { audit: { fromFlowHash: null }, newSession: { version: 1 } } }] }],
    });
    assert.equal(report.verdict, "FAIL");
    assert.match(report.steps[0].reason, /not a migration/);
    const r = await verifyBundle(bundle, keys);
    assert.equal(r.migrations.verdict, "NONE", "a bundle without migrations has nothing to report");
    assert.equal(parseMigrationRef(`batch=${"a".repeat(64)};leaf=01;path=`), null);
  });

  it("13. the batch message is the batch's canonical JSON, and an unknown batch field is refused", async () => {
    const { batch } = await migrated();
    assert.equal(new TextDecoder().decode(migrationBatchMessage(batch.entry.batch)), canon(batch.entry.batch));
    const extra = await migrated({ extra: { note: "x" } });
    const r = await verifyBundle(extra.bundle, keys);
    assert.equal(resultOf(r, "m1").result, "MALFORMED");
    assert.match(resultOf(r, "m1").reason, /unknown batch field/);
  });
});

describe("mowa-verify flags for migrations", () => {
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input });

  it("14. --operators and --people approve; --require-migration-approval fails without them; --json reports", async () => {
    const { bundle } = await migrated();
    const dir = mkdtempSync(join(tmpdir(), "mowa-migration-"));
    const file = join(dir, "bundle.json");
    writeFileSync(file, JSON.stringify(bundle));
    const opsFile = join(dir, "operators.txt");
    writeFileSync(opsFile, `# operators\n${OPERATOR_ID}=${OPS.publicKey}\n`);
    const alicePeople = `person:alice=${ALICE.publicKey}`;

    let out = run([file, "--operators", opsFile, "--people", alicePeople]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /MIGRATIONS APPROVED: 3 migration step\(s\)/);
    assert.match(out.stdout, /batch [0-9a-f]{12}… by operator:ops: OK, 2 case\(s\) approved, 2 in this bundle/);

    out = run([file]);
    assert.equal(out.status, 0);
    assert.match(out.stdout, /MIGRATIONS NOT APPROVED/);

    out = run([file, "--require-migration-approval", "--operators", `${OPERATOR_ID}=${OPS.publicKey}`]);
    assert.equal(out.status, 1, "m4's signer has no key");
    assert.match(out.stderr, /MIGRATIONS FAIL \(required\)/);

    out = run([file, "--require-migration-approval"]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /needs --operators or --people/);

    out = run([file, "--json", "--operators", opsFile, "--people", alicePeople]);
    const json = JSON.parse(out.stdout);
    assert.equal(json.migrations.verdict, "APPROVED");
    assert.equal(json.migrations.batches[0].size, 2);

    out = run([file, "--operators", "not-an-id!=abc"]);
    assert.equal(out.status, 2);
  });
});

describe("integrity of migration fields", () => {
  it("15. a migration hash in the audit must match the mapping, by the pure-JS hasher too", async () => {
    const { bundle } = await migrated();
    const step = stepOf(bundle, "m1");
    assert.equal(createHash("sha256").update(canon(bundle.mappings[step.commit.audit.mappingHash])).digest("hex"), step.commit.audit.mappingHash);
  });
});

describe("the browser host's migrateSession (since 0.15)", () => {
  it("16. migrates by batch and by a person, keeps the batch with the step, and the export verifies", async () => {
    const host = new MowaBrowserHost(new WasmKernelBridge(wasm), { storage: new MemoryStorage() });
    const { flowHash } = await host.installFlow(clone(corpus.flows[baseFlowHash]));
    assert.equal(flowHash, baseFlowHash);
    // Replay the corpus's starts into this host, then migrate.
    for (const s of corpus.sessions) {
      for (const st of s.steps) {
        if (st.call === "start") await host.startSession({ sessionId: s.sessionId, event: st.event, flowHash, ctx: st.ctx });
        else await host.advanceSession({ sessionId: s.sessionId, event: st.event, facts: st.facts, ctx: st.ctx });
      }
    }
    const { flowHash: newHash } = await host.installFlow(newFlow);
    const mapping = mappingFor(D3, D3);
    const mappingHash = mappingHashOf(mapping);
    const cases = casesOf(corpus, ["m1", "m3"]);
    const built = await buildMigrationBatch(cases, { operatorId: OPERATOR_ID, mappingHash, fromFormat: D3, toFormat: D3 });
    const signed = { batch: built.batch, keyId: OPS.keyId, sig: OPS.sign(built.message) };
    const event = (id) => ({ id: `${id}-mig`, type: "mowa.migrate", source: "test", caseId: `case-${id}`, timestamp: 200_000, idempotencyKey: `${id}-mig`, actor: operator, payload: {} });

    // The batch must come with a step that names it, and only then.
    await assert.rejects(
      host.migrateSession({ sessionId: "m1", event: event("m1"), newFlowHash: newHash, mapping, ctx: { asOf: 200_000, contextRefs: { "mowa.migration": built.refs.m1 } } }),
      /migrationBatch/
    );
    for (const id of ["m1", "m3"]) {
      await host.migrateSession({ sessionId: id, event: event(id), newFlowHash: newHash, mapping, ctx: { asOf: 200_000, contextRefs: { "mowa.migration": built.refs[id] } }, migrationBatch: signed });
    }
    // The same migration again is the same commit (idempotent), not a second step.
    const again = await host.migrateSession({ sessionId: "m1", event: event("m1"), newFlowHash: newHash, mapping, ctx: { asOf: 200_000, contextRefs: { "mowa.migration": built.refs.m1 } }, migrationBatch: signed });
    assert.equal(again.newSession.version, 4);

    const prev = (await host.getStorage().getSession("m4")).lastResultHash;
    const ev4 = { ...event("m4"), actor: alice };
    // An approval for another state is refused under the lock, and nothing changes.
    await assert.rejects(
      host.migrateSession({ sessionId: "m4", event: ev4, newFlowHash: newHash, mapping, ctx: { asOf: 200_000, contextRefs: {} }, expectedResultHash: "0".repeat(64) }),
      { name: "StaleSessionError", actualResultHash: prev }
    );
    assert.equal((await host.getStorage().getSession("m4")).lastResultHash, prev);
    await host.migrateSession({
      sessionId: "m4",
      event: ev4,
      newFlowHash: newHash,
      mapping,
      ctx: { asOf: 200_000, contextRefs: personApproval()({ sessionId: "m4", event: ev4, mappingHash, prevResultHash: prev }) },
      expectedResultHash: prev,
    });

    const bundle = await host.exportVerificationBundle(["m1", "m2", "m3", "m4"]);
    assert.deepEqual(Object.keys(bundle.mappings), [mappingHash]);
    assert.deepEqual(Object.keys(bundle.migrationBatches), [built.hash]);
    assert.equal(bundle.sessions[0].steps.at(-1).call, "migrate");
    assert.equal("facts" in bundle.sessions[0].steps.at(-1), false);
    const r = await verifyBundle(bundle, { ...keys, requireMigrationApproval: true });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
    assert.equal(r.migrations.verdict, "APPROVED");
    assert.deepEqual(r.migrations.batches[0].cases, ["m1", "m3"]);
  });
});
