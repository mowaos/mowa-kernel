// Anchors in @mowaos/verify: docs/vectors/anchor.json, the Ed25519 rules, real bundles
// anchored with the vectors' test key, and the CLI flags (docs/anchoring.md, section 6).
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MowaBrowserHost, WasmKernelBridge, MemoryStorage, OutboxDispatcher } from "../../host-browser/dist/index.js";
import {
  canon,
  checkAnchor,
  inclusionPath,
  verifyInclusion,
  leafBytes,
  leafHash,
  parseAnchor,
  publicKeyProblem,
  toHex,
  treeRoot,
  trustedKey,
  verifyBundle,
} from "../dist/index.js";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const cli = resolve(pkgRoot, "dist", "cli.js");
const wasmPkg = require(resolve(pkgRoot, "wasm", "mowa_wasm.js"));
const V = JSON.parse(readFileSync(resolve(here, "../../../docs/vectors/anchor.json"), "utf8"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const unhex = (h) => Uint8Array.from(Buffer.from(h, "hex"));
const ORIGIN = V.testKey.trust.origin;
const KEY = V.testKey.trust.publicKey;

// ---- a test issuer, written here so the module under test checks someone else's code ----
const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();
const lh = (d) => sha([0], d);
const nh = (l, r) => sha([1], l, r);
const split = (n) => { let k = 1; while (k * 2 < n) k *= 2; return k; };
const mth = (ls) => (ls.length === 0 ? sha([]) : ls.length === 1 ? lh(ls[0]) : nh(mth(ls.slice(0, split(ls.length))), mth(ls.slice(split(ls.length)))));
const pathOf = (m, ls) => {
  if (ls.length <= 1) return [];
  const k = split(ls.length);
  return m < k ? [...pathOf(m, ls.slice(0, k)), mth(ls.slice(k))] : [...pathOf(m - k, ls.slice(k)), mth(ls.slice(0, k))];
};
const pkcs8 = (seed) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const TEST_PRIV = pkcs8(Buffer.from(V.testKey.seed, "hex"));
const OTHER_PRIV = pkcs8(sha("another issuer, also test only"));
const rawPub = (priv) => createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12);

/** Anchors for the given (sessionId, version) pairs of a bundle, plus filler leaves from other sessions. */
function issue(bundle, picks, { time = 1796292000000, priv = TEST_PRIV, origin = ORIGIN, fillers = 3 } = {}) {
  const entries = picks.map(({ sessionId, version }) => {
    const step = bundle.sessions.find((s) => s.sessionId === sessionId).steps.find((s) => s.commit.newSession.version === version);
    return { type: "mowa.anchor-leaf/1", sessionId, version, resultHash: step.commit.audit.resultHash };
  });
  for (let i = 0; i < fillers; i++) entries.push({ type: "mowa.anchor-leaf/1", sessionId: `other-${i}`, version: i, resultHash: sha(`filler ${i}`).toString("hex") });
  const leaves = entries.map((e) => Buffer.from(canon(e)));
  const checkpoint = { type: "mowa.anchor-checkpoint/1", origin, treeSize: leaves.length, rootHash: mth(leaves).toString("hex"), time };
  const signature = sign(null, Buffer.from(canon(checkpoint)), priv).toString("base64");
  const keyId = sha(rawPub(priv)).toString("hex");
  return picks.map((_, i) => ({
    type: "mowa.anchor/1",
    ...entries[i],
    leafIndex: i,
    inclusionPath: pathOf(i, leaves).map((b) => b.toString("hex")),
    checkpoint,
    signatures: [{ keyId, signature }],
  })).map(({ type, ...rest }) => ({ ...rest, type: "mowa.anchor/1" }));
}

function flow() {
  return {
    id: "ANCHOR_FLOW", version: "1", status: "ACTIVE", startNode: "OPEN", startActors: ["SYSTEM"], effectiveFrom: 0, declaredFacts: {},
    nodes: {
      OPEN: { id: "OPEN", type: "t", tier: "T1", transitions: { NEXT: { to: "MIDDLE", allowedActors: ["SYSTEM"] } } },
      MIDDLE: { id: "MIDDLE", type: "t", tier: "T1", transitions: { NEXT: { to: "DONE", allowedActors: ["SYSTEM"] } } },
      DONE: { id: "DONE", type: "t", tier: "T1", terminal: true },
    },
  };
}

/** A real three-step bundle from the host; `note` changes the last step's payload. */
async function bundleOf(sessionId = "S_ANCHOR", note = "first") {
  const storage = new MemoryStorage();
  const host = new MowaBrowserHost(new WasmKernelBridge(wasmPkg), { storage, outboxDispatcher: new OutboxDispatcher(storage), requireSystemReferences: false });
  const { flowHash } = await host.installFlow(flow());
  const ev = (id, type, ts, payload = {}) => ({ id, type, source: "test", caseId: "C", timestamp: ts, idempotencyKey: id, actor: { type: "SYSTEM", id: "s" }, payload });
  await host.startSession({ sessionId, event: ev("e0", "INIT", 1), flowHash, ctx: { asOf: 1 } });
  await host.advanceSession({ sessionId, event: ev("e1", "NEXT", 2), ctx: { asOf: 2 } });
  await host.advanceSession({ sessionId, event: ev("e2", "NEXT", 3, { note }), ctx: { asOf: 3 } });
  return host.exportVerificationBundle([sessionId]);
}

const trust = async () => [await trustedKey(ORIGIN, KEY)];

describe("anchor vectors (docs/vectors/anchor.json)", () => {
  it("reproduces the RFC 6962 reference roots", async () => {
    const leaves = V.rfc6962CrossCheck.leaves.map(unhex);
    for (let n = 1; n <= leaves.length; n++) {
      assert.equal(toHex(await treeRoot(leaves.slice(0, n))), V.rfc6962CrossCheck.roots[n - 1], `size ${n}`);
    }
  });

  it("inclusionPath generates the vectors' paths, and every RFC 6962 path verifies", async () => {
    const leaves = V.entries.map((e) => leafBytes(e.sessionId, e.version, e.resultHash));
    for (const [i, a] of V.anchors.entries()) {
      assert.deepEqual((await inclusionPath(i, leaves)).map(toHex), a.inclusionPath, `anchor ${i}`);
    }
    const ct = V.rfc6962CrossCheck.leaves.map(unhex);
    for (let n = 1; n <= ct.length; n++) {
      const root = await treeRoot(ct.slice(0, n));
      for (let m = 0; m < n; m++) {
        const path = await inclusionPath(m, ct.slice(0, n));
        assert.equal(await verifyInclusion(m, n, await leafHash(ct[m]), path, root), true, `leaf ${m} of ${n}`);
      }
    }
    await assert.rejects(inclusionPath(5, leaves), RangeError);
    await assert.rejects(inclusionPath(-1, leaves), RangeError);
  });

  it("rebuilds the leaves, the root and the checkpoint's signed bytes", async () => {
    for (const [i, e] of V.entries.entries()) {
      assert.equal(toHex(await leafHash(leafBytes(e.sessionId, e.version, e.resultHash))), V.leafHashes[i]);
    }
    const root = await treeRoot(V.entries.map((e) => leafBytes(e.sessionId, e.version, e.resultHash)));
    assert.equal(toHex(root), V.checkpoint.rootHash);
    assert.equal(canon(V.checkpoint), V.checkpointSignedBytes);
    assert.equal((await trustedKey(ORIGIN, KEY)).keyId, V.testKey.keyId);
  });

  it("accepts every anchor and gives every negative case its code", async () => {
    const t = await trust();
    for (const a of V.anchors) assert.deepEqual(await checkAnchor(parseAnchor(a), t), [V.testKey.keyId]);
    assert.equal(V.negative.length, 11);
    for (const c of V.negative) {
      await assert.rejects(checkAnchor(parseAnchor(c.anchor), t), (err) => err.code === c.expect, c.name);
    }
  });

  it("rejects both Ed25519 edge cases, whatever WebCrypto would say", async () => {
    const [nonCanonical, smallOrder] = V.ed25519Edge.cases;
    const anchor = clone(V.anchors[0]);
    anchor.signatures[0].signature = nonCanonical.signature;
    await assert.rejects(checkAnchor(parseAnchor(anchor), await trust()), (err) => err.code === "SIGNATURE_INVALID");
    await assert.rejects(trustedKey(ORIGIN, smallOrder.publicKey), /small-order/);
    // The reason the check exists: the runtime alone accepts the small-order case.
    const k = await crypto.subtle.importKey("raw", Buffer.from(smallOrder.publicKey, "base64"), { name: "Ed25519" }, false, ["verify"]);
    const runtime = await crypto.subtle.verify({ name: "Ed25519" }, k, Buffer.from(smallOrder.signature, "base64"), Buffer.from(smallOrder.message));
    assert.equal(typeof runtime, "boolean");
  });
});

describe("Ed25519 public keys", () => {
  it("refuses all eight small-order points and non-canonical encodings", () => {
    const smallOrder = [
      "0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "0000000000000000000000000000000000000000000000000000000000000080",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    ];
    for (const h of smallOrder) assert.equal(publicKeyProblem(unhex(h)), "small-order public key", h);
    // y = p and y = p + 1 (the identity, encoded non-canonically).
    for (const h of ["edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"]) {
      assert.equal(publicKeyProblem(unhex(h)), "not a canonical Ed25519 public key", h);
    }
  });

  it("accepts real keys", () => {
    for (let i = 0; i < 20; i++) {
      const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(12);
      assert.equal(publicKeyProblem(raw), null);
    }
  });
});

describe("anchored bundles", () => {
  it("a bundle anchored at its final step is ANCHORED, and meets --require-anchor=final", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]);
    const r = await verifyBundle(bundle, { trust: await trust(), requireAnchor: "final" });
    assert.equal(r.integrityOk, true);
    assert.equal(r.anchors.verdict, "ANCHORED");
    assert.equal(r.ok, true);
    assert.deepEqual(r.anchors.sessions, [{ sessionId: "S_ANCHOR", finalVersion: 2, anchoredVersion: 2, anchoredAt: 1796292000000, origin: ORIGIN }]);
  });

  it("an older anchor covers its steps only: fine for 'any', not for 'final'", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 1 }]);
    const t = await trust();
    assert.equal((await verifyBundle(bundle, { trust: t, requireAnchor: "any" })).ok, true);
    const r = await verifyBundle(bundle, { trust: t, requireAnchor: "final" });
    assert.equal(r.ok, false);
    assert.equal(r.integrityOk, true);
    assert.match(r.anchors.sessions[0].problem, /up to step 1 of 2/);
  });

  it("without anchors: NOT_ANCHORED, which fails only when an anchor is required", async () => {
    const bundle = await bundleOf();
    const plain = await verifyBundle(bundle);
    assert.equal(plain.anchors.verdict, "NOT_ANCHORED");
    assert.equal(plain.ok, true);
    assert.equal(plain.ok, plain.integrityOk, "with no options, ok means what it did before");
    const stripped = await verifyBundle(bundle, { trust: await trust(), requireAnchor: "any" });
    assert.equal(stripped.ok, false, "a stripped anchor is caught by --require-anchor");
  });

  it("with no trusted key, or keys that signed nothing here: NOT_CHECKED", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]);
    const none = await verifyBundle(bundle);
    assert.equal(none.anchors.verdict, "NOT_CHECKED");
    assert.equal(none.ok, true);
    const other = await verifyBundle(bundle, { trust: [await trustedKey(ORIGIN, rawPub(OTHER_PRIV).toString("base64"))] });
    assert.equal(other.anchors.verdict, "NOT_CHECKED");
    assert.equal(other.anchors.anchors[0].result, "UNTRUSTED");
    assert.equal((await verifyBundle(bundle, { requireAnchor: "any" })).ok, false);
  });

  it("untrusted anchors are ignored, not counted, next to a trusted one", async () => {
    const bundle = await bundleOf();
    bundle.anchors = [
      ...issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }], { priv: OTHER_PRIV }),
      ...issue(bundle, [{ sessionId: "S_ANCHOR", version: 1 }]),
    ];
    const r = await verifyBundle(bundle, { trust: await trust() });
    assert.equal(r.anchors.verdict, "ANCHORED");
    assert.deepEqual(r.anchors.anchors.map((a) => a.result), ["UNTRUSTED", "OK"]);
    assert.equal(r.anchors.sessions[0].anchoredVersion, 1);
  });

  it("a bundle cut short below its anchor: ANCHOR_MISMATCH, while integrity still passes", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]);
    bundle.sessions[0].steps.pop();
    const r = await verifyBundle(bundle, { trust: await trust() });
    assert.equal(r.integrityOk, true);
    assert.equal(r.anchors.verdict, "ANCHOR_FAIL");
    assert.equal(r.anchors.anchors[0].result, "ANCHOR_MISMATCH");
    assert.match(r.anchors.anchors[0].message, /cut short/);
    assert.equal(r.ok, false);
  });

  it("a rebuilt history under the same session id: ANCHOR_MISMATCH", async () => {
    const real = await bundleOf("S_ANCHOR", "first");
    const rebuilt = await bundleOf("S_ANCHOR", "rewritten");
    rebuilt.anchors = issue(real, [{ sessionId: "S_ANCHOR", version: 2 }]);
    const r = await verifyBundle(rebuilt, { trust: await trust() });
    assert.equal(r.integrityOk, true, "the rebuilt bundle is self-consistent");
    assert.equal(r.anchors.anchors[0].result, "ANCHOR_MISMATCH");
    assert.match(r.anchors.anchors[0].message, /differs from the anchored history/);
  });

  it("an anchor for a session not in the bundle is an error", async () => {
    const bundle = await bundleOf();
    const elsewhere = await bundleOf("S_ELSEWHERE");
    bundle.anchors = issue(elsewhere, [{ sessionId: "S_ELSEWHERE", version: 2 }]);
    const r = await verifyBundle(bundle, { trust: await trust() });
    assert.equal(r.anchors.anchors[0].result, "ANCHOR_MISMATCH");
    assert.match(r.anchors.anchors[0].message, /no session 'S_ELSEWHERE'/);
  });

  it("a changed signature, or a malformed block: ANCHOR_FAIL", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]);
    const sig = Buffer.from(bundle.anchors[0].signatures[0].signature, "base64");
    sig[10] ^= 1;
    bundle.anchors[0].signatures[0].signature = sig.toString("base64");
    const r = await verifyBundle(bundle, { trust: await trust() });
    assert.equal(r.anchors.anchors[0].result, "SIGNATURE_INVALID");
    assert.equal(r.ok, false);
    const malformed = await verifyBundle({ ...(await bundleOf()), anchors: { not: "an array" } }, { trust: await trust() });
    assert.equal(malformed.anchors.verdict, "ANCHOR_FAIL");
    assert.equal(malformed.ok, false);
  });

  it("--max-anchor-age compares the newest anchor's time with the verifier's clock", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }], { time: 1_000_000 });
    const t = await trust();
    const day = 86_400_000;
    const fresh = await verifyBundle(bundle, { trust: t, requireAnchor: "any", maxAnchorAgeMs: day, now: () => 1_000_000 + 3_600_000 });
    assert.equal(fresh.ok, true);
    const stale = await verifyBundle(bundle, { trust: t, requireAnchor: "any", maxAnchorAgeMs: day, now: () => 1_000_000 + 2 * day });
    assert.equal(stale.ok, false);
    assert.match(stale.anchors.sessions[0].problem, /older than the allowed age/);
    const early = await verifyBundle(bundle, { trust: t, requireAnchor: "any", maxAnchorAgeMs: day, now: () => 1_000_000 - 10 * 60_000 });
    assert.match(early.anchors.sessions[0].problem, /dated in the future/);
    const drift = await verifyBundle(bundle, { trust: t, requireAnchor: "any", maxAnchorAgeMs: day, now: () => 1_000_000 - 60_000 });
    assert.equal(drift.ok, true, "a minute of clock drift is allowed");
  });

  it("integrity and anchoring stay separate: a tampered bundle with a valid anchor", async () => {
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 1 }]);
    bundle.sessions[0].steps[2].commit.audit.decisionHash = "0".repeat(64);
    const r = await verifyBundle(bundle, { trust: await trust() });
    assert.equal(r.integrityOk, false);
    assert.equal(r.anchors.verdict, "ANCHORED");
    assert.equal(r.ok, false);
  });

  it("the browser entry checks anchors the same way", async () => {
    const browser = await import("../dist/browser.js");
    const bundle = await bundleOf();
    bundle.anchors = issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]);
    const r = await browser.verifyBundle(bundle, { wasm: wasmPkg, trust: await trust(), requireAnchor: "final" });
    assert.equal(r.ok, true);
    assert.equal(r.anchors.verdict, "ANCHORED");
  });
});

describe("mowa-verify CLI and anchors", () => {
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  it("prints integrity and anchoring separately, with the exit codes of the spec", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-anchor-cli-"));
    try {
      const bundle = await bundleOf();
      const plain = resolve(dir, "plain.json");
      writeFileSync(plain, JSON.stringify(bundle));
      const anchored = resolve(dir, "anchored.json");
      writeFileSync(anchored, JSON.stringify({ ...bundle, anchors: issue(bundle, [{ sessionId: "S_ANCHOR", version: 1 }]) }));
      const trustFile = resolve(dir, "trust.txt");
      writeFileSync(trustFile, `# test issuer\n${ORIGIN}=${KEY}\n`);

      let r = run(plain);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^PASS \(internal consistency only\): 1 session\(s\)/, "unanchored: the top line says what a PASS shows");
      assert.match(r.stdout, /No trusted anchor: this shows the record is consistent, not when it was made or that it was not rewritten\./);
      assert.match(r.stdout, /NOT ANCHORED: The bundle has no anchors\./);

      r = run(plain, "--require-anchor");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /NOT ANCHORED \(required\)/);

      r = run(anchored);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /NOT CHECKED: Anchors are present, but no trusted key was given/);

      r = run(anchored, "--trust", `${ORIGIN}=${KEY}`);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^ANCHORED$/m);
      assert.match(r.stdout, /^PASS \(anchored in part\): /, "step 2 is not anchored");
      assert.match(r.stdout, /S_ANCHOR: complete up to step 1, as of 2026-12-03T10:00:00Z \(anchor-test\.mowa\.invalid\/log-1\); steps 2–2 not anchored yet/);

      const full = resolve(dir, "full.json");
      writeFileSync(full, JSON.stringify({ ...bundle, anchors: issue(bundle, [{ sessionId: "S_ANCHOR", version: 2 }]) }));
      r = run(full, "--trust", trustFile, "--require-anchor=final");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^PASS: 1 session\(s\)/, "every step anchored by a trusted key: a plain PASS");
      r = run(full);
      assert.match(r.stdout, /^PASS \(internal consistency only\): /, "anchors with no trusted key prove nothing more");

      r = run(anchored, "--trust", trustFile, "--require-anchor=final");
      assert.equal(r.status, 1);
      assert.match(r.stderr, /up to step 1 of 2/);

      const future = resolve(dir, "future.json");
      writeFileSync(future, JSON.stringify({ ...bundle, anchors: issue(bundle, [{ sessionId: "S_ANCHOR", version: 1 }], { time: Date.now() + 86_400_000 }) }));
      r = run(future, "--trust", trustFile, "--require-anchor", "--max-anchor-age", "1d");
      assert.equal(r.status, 1, "an anchor ahead of today's clock is rejected");
      assert.match(r.stderr, /dated in the future/);

      r = run(anchored, "--trust", trustFile, "--json");
      const json = JSON.parse(r.stdout);
      assert.equal(json.integrityOk, true);
      assert.equal(json.anchors.verdict, "ANCHORED");

      const cut = clone(JSON.parse(readFileSync(anchored, "utf8")));
      cut.sessions[0].steps.splice(1);
      const cutFile = resolve(dir, "cut.json");
      writeFileSync(cutFile, JSON.stringify(cut));
      r = run(cutFile, "--trust", trustFile);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /^PASS \(internal consistency only\): /, "integrity of what is left still passes");
      assert.match(r.stderr, /ANCHOR FAIL: 1 anchor\(s\) rejected\.\n  \[anchor 0 session=S_ANCHOR step=1\] ANCHOR_MISMATCH/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses bad flags with exit code 2", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-anchor-cli-"));
    try {
      const plain = resolve(dir, "plain.json");
      writeFileSync(plain, JSON.stringify(await bundleOf()));
      const smallOrder = V.ed25519Edge.cases[1].publicKey;
      for (const [args, message] of [
        [["--max-anchor-age", "1d"], /needs --require-anchor/],
        [["--require-anchor", "--max-anchor-age", "soon"], /whole number and a unit/],
        [["--trust", "no-equals-sign"], /expects <origin>=<base64 key>/],
        [["--trust", `${ORIGIN}=${smallOrder}`], /Refusing to trust.*small-order/],
        [["--trust", `${ORIGIN}=AAAA`], /not a base64 32-byte/],
      ]) {
        const r = run(plain, ...args);
        assert.equal(r.status, 2, args.join(" "));
        assert.match(r.stderr, message, args.join(" "));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
