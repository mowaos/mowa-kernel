// Reserved context references, fact signatures and trusted keys (since 0.13):
// docs/vectors/context-refs.json and docs/vectors/record-format.json, then whole bundles.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import {
  canon,
  checkSignature,
  contextRefProblem,
  factSignatureMessage,
  keyIdOf,
  parsePeopleSpec,
  personKey,
  sha256Hex,
  systemKey,
  verifyBundle,
} from "../dist/index.js";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const wasmPkg = require(resolve(pkgRoot, "wasm", "mowa_wasm.js"));
const vector = (name) => JSON.parse(readFileSync(resolve(pkgRoot, "..", "..", "docs", "vectors", name), "utf8"));
const refsVector = vector("context-refs.json");
const formatVector = vector("record-format.json");
const cli = resolve(pkgRoot, "dist", "cli.js");

const fs = refsVector.factSignature;
const systemPrivateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(fs.seed, "hex")]),
  format: "der",
  type: "pkcs8",
});
const signFact = (m) => sign(null, factSignatureMessage(m), systemPrivateKey).toString("base64");

describe("context-refs.json", () => {
  for (const c of refsVector.grammar) {
    it(`${c.valid ? "accepts" : "refuses"} ${c.name} = ${JSON.stringify(c.value)}${c.note ? ` (${c.note})` : ""}`, () => {
      assert.equal(contextRefProblem(c.name, c.value) === null, c.valid);
    });
  }

  it("the fact signature: exact bytes, keyId and signature", async () => {
    const [source, value] = parsePeopleSpec(fs.systemsEntry);
    const key = await systemKey(source, value);
    assert.equal(key.keyId, fs.keyId);
    const bytes = factSignatureMessage(fs.message);
    assert.equal(new TextDecoder().decode(bytes), fs.signedBytes);
    assert.equal(canon(fs.message), fs.signedBytes);
    assert.equal(await checkSignature(key, bytes, fs.signature), "VALID");
    assert.equal(signFact(fs.message), fs.signature, "Ed25519 is deterministic");
    assert.equal(contextRefProblem(fs.contextRef.name, fs.contextRef.value), null);
    // Another status is another message.
    assert.equal(await checkSignature(key, factSignatureMessage({ ...fs.message, status: "MISSING" }), fs.signature), "INVALID");
    assert.equal(await checkSignature(key, bytes, fs.signature.slice(4)), "WRONG_LENGTH");
  });
});

describe("record-format.json", () => {
  it("names this verifier's record format", () => {
    assert.equal(formatVector.format, wasmPkg.recordFormat());
  });

  for (const e of formatVector.keyEntries) {
    it(`key entry ${e.entry.slice(0, 40)}… is ${e.valid ? "read" : "refused"}`, async () => {
      const [name, value] = parsePeopleSpec(e.entry);
      if (!e.valid) {
        await assert.rejects(personKey(name, value));
        return;
      }
      const key = await personKey(name, value);
      assert.equal(key.algorithm, e.algorithm);
      assert.equal(key.keyId, e.keyId);
    });
  }

  it("the keyId of a key other than Ed25519", async () => {
    const k = formatVector.keyIdFormula;
    assert.equal(sha256Hex(k.hashed), k.keyId);
    assert.equal(await keyIdOf(k.alg, new Uint8Array(), k.publicKey), k.keyId);
  });
});

// ---- whole bundles ------------------------------------------------------------------

const FLOW = {
  id: "REFS_FLOW",
  version: "1",
  status: "ACTIVE",
  startNode: "OPEN",
  startActors: ["SYSTEM"],
  effectiveFrom: 0,
  declaredFacts: { "doc:invoice": ["MISSING", "VERIFIED"] },
  nodes: {
    OPEN: {
      id: "OPEN",
      type: "t",
      tier: "T1",
      transitions: { CHECK: { to: "DONE", allowedActors: ["SYSTEM"] } },
    },
    DONE: { id: "DONE", type: "t", tier: "T1", terminal: true },
  },
};
const POLICY = { rules: { "docs-ready": true } };
const POLICY_HASH = sha256Hex(POLICY);

/** A start and one SYSTEM step; `checkRefs(prevResultHash)` gives the second step's refs. */
async function bundleWith(checkRefs, contextData = { [POLICY_HASH]: POLICY }) {
  const host = new MowaBrowserHost(new WasmKernelBridge(wasmPkg), { storage: new MemoryStorage(), requireSystemReferences: false }); // builds SYSTEM steps without references on purpose
  const { flowHash } = await host.installFlow(FLOW);
  const ev = (type, n) => ({ id: `E${n}`, type, source: "t", caseId: "C1", timestamp: n, idempotencyKey: `k${n}`, actor: { type: "SYSTEM", id: "sys" }, payload: {} });
  const start = await host.startSession({
    sessionId: "S1",
    event: ev("OPEN", 1),
    flowHash,
    ctx: { asOf: 1, contextRefs: { "mowa.policy": POLICY_HASH, "mowa.trigger": "system:intake" } },
  });
  await host.advanceSession({
    sessionId: "S1",
    event: ev("CHECK", 2),
    facts: { facts: { "doc:invoice": "VERIFIED" } },
    ctx: { asOf: 2, contextRefs: checkRefs(start.audit.resultHash) },
  });
  return host.exportVerificationBundle(["S1"], contextData);
}

const signedRefs = (prev) => ({
  "mowa.policy": POLICY_HASH,
  "mowa.trigger": "auto:docs-ready",
  "mowa.fact.doc:invoice": `src=system:ocr;v=2.1;sig=${signFact({ fact: "doc:invoice", status: "VERIFIED", sessionId: "S1", prevResultHash: prev, src: "system:ocr", v: "2.1" })}`,
});

describe("reserved references in bundles", async () => {
  const [source, value] = parsePeopleSpec(fs.systemsEntry);
  const systems = [await systemKey(source, value)];

  it("a signed fact from a trusted source, a supplied policy and named triggers: OK", async () => {
    const report = await verifyBundle(await bundleWith(signedRefs), { systems, requireFactSignatures: true });
    assert.equal(report.ok, true, JSON.stringify(report.references));
    assert.equal(report.references.verdict, "OK");
    assert.deepEqual(report.references.facts.map((f) => f.result), ["OK"]);
    assert.deepEqual(report.references.policies, [{ hash: POLICY_HASH, supplied: true, steps: 2 }]);
    assert.deepEqual(report.references.systemSteps.map((t) => t.trigger).sort(), ["auto:docs-ready", "system:intake"]);
  });

  it("without the source's key the signature is UNTRUSTED: not a failure, not evidence", async () => {
    const report = await verifyBundle(await bundleWith(signedRefs));
    assert.equal(report.ok, true);
    assert.deepEqual(report.references.facts.map((f) => f.result), ["UNTRUSTED"]);
  });

  it("a signature over another state is SIGNATURE_INVALID", async () => {
    const bundle = await bundleWith((prev) => signedRefs("0".repeat(64)));
    const report = await verifyBundle(bundle, { systems });
    assert.equal(report.ok, false);
    assert.equal(report.integrityOk, true, "the record itself is intact");
    assert.equal(report.references.verdict, "FAIL");
    assert.deepEqual(report.references.facts.map((f) => f.result), ["SIGNATURE_INVALID"]);
  });

  it("an unsigned fact from a source with a key fails only when signatures are required", async () => {
    const unsigned = await bundleWith(() => ({ "mowa.policy": POLICY_HASH, "mowa.trigger": "auto:docs-ready", "mowa.fact.doc:invoice": "src=system:ocr;v=2.1" }));
    assert.equal((await verifyBundle(unsigned, { systems })).ok, true);
    const required = await verifyBundle(unsigned, { systems, requireFactSignatures: true });
    assert.equal(required.ok, false);
    assert.equal(required.references.problems[0].result, "UNSIGNED");
  });

  it("a policy document that does not hash to its name is MALFORMED; a missing one is listed", async () => {
    const wrong = await verifyBundle(await bundleWith(signedRefs, { [POLICY_HASH]: { rules: {} } }), { systems });
    assert.equal(wrong.ok, false);
    assert.ok(wrong.references.problems.some((p) => p.name === "mowa.policy" && p.result === "MALFORMED"));
    const missing = await verifyBundle(await bundleWith(signedRefs, {}), { systems });
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.references.policies, [{ hash: POLICY_HASH, supplied: false, steps: 2 }]);
  });

  it("a SYSTEM step without mowa.policy or mowa.trigger is flagged, not failed", async () => {
    const report = await verifyBundle(await bundleWith(() => ({})));
    assert.equal(report.ok, true);
    assert.equal(report.references.verdict, "FLAGGED");
    assert.deepEqual(report.references.flagged, [{ sessionId: "S1", version: 1, missing: ["mowa.policy", "mowa.trigger"] }]);
  });

  it("with requireReferences the same step fails; a step that names both still passes", async () => {
    const report = await verifyBundle(await bundleWith(() => ({ "mowa.policy": POLICY_HASH })), { requireReferences: true });
    assert.equal(report.ok, false);
    assert.equal(report.integrityOk, true, "the record itself is intact");
    assert.equal(report.references.verdict, "FAIL");
    assert.match(report.references.reason, /1 SYSTEM step\(s\) without mowa.policy or mowa.trigger, where they are required/);
    assert.deepEqual(report.references.flagged, [{ sessionId: "S1", version: 1, missing: ["mowa.trigger"] }]);
    const named = await verifyBundle(await bundleWith(() => ({ "mowa.policy": POLICY_HASH, "mowa.trigger": "auto:docs-ready" })), { requireReferences: true });
    assert.equal(named.references.verdict, "OK", JSON.stringify(named.references));
  });

  it("CLI: --require-references exits 1 on a SYSTEM step without them, 0 without the flag", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-refs-"));
    try {
      const file = resolve(dir, "bundle.json");
      writeFileSync(file, JSON.stringify(await bundleWith(() => ({}))));
      const run = (...args) => spawnSync(process.execPath, [cli, file, ...args], { encoding: "utf8" });
      let r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /REFERENCES FLAGGED/);
      r = run("--require-references");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /REFERENCES FAIL \(references required\)/);
      assert.match(r.stderr, /S1 step 1: no mowa\.policy or mowa\.trigger/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a malformed reserved name in a stored record fails, and names a fact the step was not given", async () => {
    const bundle = await bundleWith(signedRefs);
    // Edit the stored inputs after the fact: integrity fails too, but the references report says why.
    bundle.sessions[0].steps[1].ctx.contextRefs["mowa.trigger"] = "cron:nightly";
    bundle.sessions[0].steps[1].ctx.contextRefs["mowa.fact.doc:packing"] = "src=system:ocr;v=1";
    const report = await verifyBundle(bundle, { systems });
    assert.equal(report.references.verdict, "FAIL");
    assert.deepEqual(report.references.problems.map((p) => p.name).sort(), ["mowa.fact.doc:packing", "mowa.trigger"]);
  });

  it("CLI: --systems and --require-fact-signatures, and usage errors for keys", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-refs-"));
    try {
      const file = resolve(dir, "bundle.json");
      writeFileSync(file, JSON.stringify(await bundleWith(signedRefs)));
      const run = (...args) => spawnSync(process.execPath, [cli, file, ...args], { encoding: "utf8" });
      let r = run("--systems", fs.systemsEntry, "--require-fact-signatures");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Facts: 1 signed by a trusted source/);
      assert.match(r.stdout, /record format mowa\.record\//);
      const sysFile = resolve(dir, "systems");
      writeFileSync(sysFile, `# fact sources\n${fs.systemsEntry.replace("=", "=ed25519:")}\n`);
      r = run("--systems", sysFile, "--require-fact-signatures");
      assert.equal(r.status, 0, r.stderr);
      r = run("--require-fact-signatures");
      assert.equal(r.status, 2);
      r = run("--people", `person:alice=mldsa65-ed25519:${fs.systemsEntry.split("=")[1]}`);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /does not know/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
