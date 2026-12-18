import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MowaBrowserHost,
  WasmKernelBridge,
  MemoryStorage,
  OutboxDispatcher,
} from "../../host-browser/dist/index.js";

import { flowHashOf, verifyBundle } from "../dist/index.js";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const wasmPkg = require(resolve(pkgRoot, "wasm", "mowa_wasm.js"));

function sampleFlow() {
  return {
    id: "VERIFY_FLOW",
    version: "1.0.0",
    status: "ACTIVE",
    startNode: "INTAKE",
    startActors: ["SYSTEM", "OPERATOR"],
    effectiveFrom: 0,
    declaredFacts: {
      "doc:invoice": ["MISSING", "VERIFIED", "CONFLICTED"],
    },
    nodes: {
      INTAKE: {
        id: "INTAKE",
        type: "t",
        tier: "T1",
        onEnter: [{ kind: "EMIT_INTAKE" }],
        transitions: {
          CHECK_DOCS: {
            to: "APPROVED",
            allowedActors: ["SYSTEM", "OPERATOR"],
            guard: {
              op: "status_is",
              target: "doc:invoice",
              status: "VERIFIED",
            },
            onGuardFail: "REVIEW",
          },
        },
      },
      REVIEW: {
        id: "REVIEW",
        type: "t",
        tier: "T2",
        onEnter: [{ kind: "REQUEST_REVIEW" }],
        transitions: {
          APPROVE: {
            to: "APPROVED",
            allowedActors: ["OPERATOR"],
          },
        },
      },
      APPROVED: {
        id: "APPROVED",
        type: "t",
        tier: "T1",
        terminal: true,
        onEnter: [{ kind: "NOTIFY_APPROVED" }],
      },
    },
  };
}

async function buildSampleBundle({ deprecateBeforeExport = false } = {}) {
  const storage = new MemoryStorage();
  const kernel = new WasmKernelBridge(wasmPkg);
  const host = new MowaBrowserHost(kernel, {
    requireSystemReferences: false, // these tests check replay, not references
    storage,
    outboxDispatcher: new OutboxDispatcher(storage),
  });

  const { flowHash } = await host.installFlow(sampleFlow());

  await host.startSession({
    sessionId: "S_VER_1",
    event: {
      id: "E0",
      type: "INIT",
      source: "test",
      caseId: "CASE_1",
      timestamp: 1000,
      idempotencyKey: "k0",
      actor: { type: "SYSTEM", id: "sys" },
      payload: {},
    },
    flowHash,
    ctx: { asOf: 1000, contextRefs: { policy: "v1" } },
  });

  // Trigger onGuardFail -> REVIEW, with an undeclared fact that must be kept in step inputs
  await host.advanceSession({
    sessionId: "S_VER_1",
    event: {
      id: "E1",
      type: "CHECK_DOCS",
      source: "test",
      caseId: "CASE_1",
      timestamp: 2000,
      idempotencyKey: "k1",
      actor: { type: "OPERATOR", id: "op1" },
      payload: {},
    },
    facts: {
      facts: {
        "doc:invoice": "MISSING",
        "extra:ignored": "RAW",
      },
    },
    ctx: { asOf: 2000, contextRefs: { policy: "v1" } },
  });

  // Duplicate delivery (must not create a duplicate step)
  await host.advanceSession({
    sessionId: "S_VER_1",
    event: {
      id: "E1",
      type: "CHECK_DOCS",
      source: "test",
      caseId: "CASE_1",
      timestamp: 2000,
      idempotencyKey: "k1",
      actor: { type: "OPERATOR", id: "op1" },
      payload: {},
    },
    facts: { facts: { "doc:invoice": "MISSING" } },
    ctx: { asOf: 2000, contextRefs: { policy: "v1" } },
  });

  // Resolve to terminal APPROVED
  await host.advanceSession({
    sessionId: "S_VER_1",
    event: {
      id: "E2",
      type: "APPROVE",
      source: "test",
      caseId: "CASE_1",
      timestamp: 3000,
      idempotencyKey: "k2",
      actor: { type: "OPERATOR", id: "op1" },
      payload: { note: "ok" },
    },
    facts: { facts: { "doc:invoice": "VERIFIED" } },
    ctx: { asOf: 3000, contextRefs: { policy: "v1" } },
  });

  if (deprecateBeforeExport) {
    // Same flowHash (lifecycle fields are not hashed), so this replaces the stored flow.
    await host.installFlow({ ...sampleFlow(), status: "DEPRECATED" });
  }

  return await host.exportVerificationBundle(["S_VER_1"]);
}

const clone = (x) => JSON.parse(JSON.stringify(x));

describe("@mowaos/verify", () => {
  it("1. verifies a real exported bundle from @mowaos/host-browser", async () => {
    const bundle = await buildSampleBundle();
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, true);
    assert.equal(report.flowsChecked, 1);
    assert.equal(report.sessionsChecked, 1);
    assert.equal(report.totalStepsVerified, 3);
    assert.equal(report.errors.length, 0);
    assert.equal(report.sessions[0].sessionId, "S_VER_1");
    assert.equal(report.sessions[0].finalVersion, 2);
  });

  it("2. rejects tampered facts", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps[1].facts.facts["doc:invoice"] = "VERIFIED";
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "commit" || e.field === "audit.factsHash"));
  });

  it("3. rejects tampered audit.decisionHash", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps[1].commit.audit.decisionHash = "0".repeat(64);
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "audit.decisionHash"));
  });

  it("4. rejects tampered audit.resultHash", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps[2].commit.audit.resultHash = "f".repeat(64);
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "audit.resultHash"));
  });

  it("5. rejects tampered outbox effect id", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps[0].commit.outbox[0].id = "bad_effect_id";
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "outbox[0].id"));
  });

  it("6. rejects skipped step / broken version continuity", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps.splice(1, 1);
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "newSession.version"));
  });

  it("7. rejects modified flow under original flowHash", async () => {
    const bundle = clone(await buildSampleBundle());
    const [hash] = Object.keys(bundle.flows);
    bundle.flows[hash].description = "tampered";
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.scope === "flow" && e.field === "flowHash"));
  });

  it("8. rejects malformed bundle", async () => {
    const report = await verifyBundle({ format: "unknown/0" });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.scope === "bundle"));
  });

  it("9. CLI exits 0 on valid bundle, 1 on tampered bundle, 2 on bad input", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "mowa-verify-"));
    const cli = resolve(pkgRoot, "dist", "cli.js");
    try {
      const validFile = resolve(dir, "valid.json");
      const badFile = resolve(dir, "tampered.json");
      const bundle = await buildSampleBundle();
      writeFileSync(validFile, JSON.stringify(bundle));

      const tampered = clone(bundle);
      tampered.sessions[0].steps[0].commit.audit.resultHash = "0".repeat(64);
      writeFileSync(badFile, JSON.stringify(tampered));

      const okOut = execFileSync(process.execPath, [cli, validFile, "--json"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(okOut);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.totalStepsVerified, 3);

      const failRes = spawnSync(process.execPath, [cli, badFile], {
        encoding: "utf8",
      });
      assert.equal(failRes.status, 1);
      assert.match(failRes.stderr, /FAIL:/);

      const errRes = spawnSync(
        process.execPath,
        [cli, resolve(dir, "missing.json")],
        { encoding: "utf8" }
      );
      assert.equal(errRes.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("10. verifies sessions whose flow was deprecated before export", async () => {
    const bundle = await buildSampleBundle({ deprecateBeforeExport: true });
    const [hash] = Object.keys(bundle.flows);
    assert.equal(bundle.flows[hash].status, "DEPRECATED");
    const report = await verifyBundle(bundle);
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    assert.equal(report.totalStepsVerified, 3);
  });

  it("11. drops an undeclared fact named like an Object.prototype key", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions[0].steps[1].facts.facts.constructor = "RAW";
    const report = await verifyBundle(bundle);
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
  });

  it("12. rejects a bundle with no sessions", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions = [];
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.scope === "bundle" && e.field === "sessions"));
  });

  it("13. accepts steps by record format: kernelVersion is information only (since 0.13)", async () => {
    const bundle = clone(await buildSampleBundle());
    const format = wasmPkg.recordFormat();
    // Another release of the same format: a later patch, say. Nothing in any hash changes.
    bundle.kernelVersion = "9.9.9";
    for (const step of bundle.sessions[0].steps) step.commit.kernelVersion = "9.9.9";
    let report = await verifyBundle(bundle);
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.deepEqual(report.recordFormats, [format]);
    assert.deepEqual(report.verifierRecordFormats, [format, "mowa.record/1-draft.1", "mowa.record/1-draft.2"], "its own format, then each bundled reference kernel's");

    // A format this verifier has no reference kernel for is refused, step by step.
    const other = clone(bundle);
    other.sessions[0].steps[0].commit.audit.format = "mowa.record/9";
    report = await verifyBundle(other);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "audit.format" && /not one this verifier supports/.test(e.message)));

    // A step from before formats (0.12.0 or earlier) points to the release that recorded it.
    const legacy = clone(bundle);
    delete legacy.sessions[0].steps[0].commit.audit.format;
    report = await verifyBundle(legacy);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.field === "audit.format" && /0\.12\.0 or earlier/.test(e.message)));

    // Session and audit record must name the same format.
    const split = clone(bundle);
    split.sessions[0].steps[0].commit.newSession.format = "mowa.record/1-draft.0";
    report = await verifyBundle(split);
    assert.equal(report.ok, false);

    // A kernel from before formats (passed with --wasm) keeps the exact-version rule.
    const { recordFormat: _, ...preFormat } = wasmPkg;
    report = await verifyBundle(bundle, { wasm: preFormat });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.scope === "bundle" && e.field === "kernelVersion"));
  });

  it("13b. replays each format with its own reference kernel", async () => {
    const bundle = clone(await buildSampleBundle());
    let calls = 0;
    const reference = {
      ...wasmPkg,
      recordFormat: () => "mowa.record/1-draft.0",
      startJson: (r) => ((calls += 1), wasmPkg.startJson(r)),
      advanceJson: (r) => ((calls += 1), wasmPkg.advanceJson(r)),
      loadFlowJson: (r) => wasmPkg.loadFlowJson(r),
      kernelVersion: () => "0.0.0-ref",
    };
    // The bundle's own format replays on the main kernel: the reference is not called.
    const report = await verifyBundle(bundle, { wasm: wasmPkg, referenceKernels: [reference] });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(calls, 0);
    assert.deepEqual(report.verifierRecordFormats, [wasmPkg.recordFormat(), "mowa.record/1-draft.0"]);
  });

  it("14. rejects a session listed twice", async () => {
    const bundle = clone(await buildSampleBundle());
    bundle.sessions.push(clone(bundle.sessions[0]));
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.scope === "session" && /more than once/.test(e.message)));
  });
});

// asof_compare is hashed with offsetMs present, 0 when absent (hashing-spec.md,
// section 4.1), at any depth. Before 0.14.1 the JS hasher copied guards as written.
function asofFlow() {
  const asof = (cmp) => ({ op: "asof_compare", target: "case:due_at", cmp });
  return {
    id: "ASOF_FLOW",
    version: "1",
    status: "ACTIVE",
    startNode: "OPEN",
    startActors: ["SYSTEM"],
    effectiveFrom: 0,
    declaredFacts: { "case:due_at": { type: "int", min: 0, max: 1000000 } },
    nodes: {
      OPEN: {
        id: "OPEN",
        type: "t",
        tier: "T1",
        transitions: {
          CHECK: { to: "DUE", allowedActors: ["SYSTEM"], guard: asof("ge"), onGuardFail: "OPEN" },
          RECHECK: {
            to: "DUE",
            allowedActors: ["SYSTEM"],
            guard: { op: "all_of", guards: [{ op: "any_of", guards: [{ op: "not", guard: asof("lt") }] }] },
          },
        },
      },
      DUE: { id: "DUE", type: "t", tier: "T1", terminal: true },
    },
  };
}

describe("@mowaos/verify: asof_compare without offsetMs", () => {
  it("18. the JS flowHash matches the kernel on every valid flow-validation vector", () => {
    const v = JSON.parse(readFileSync(resolve(pkgRoot, "..", "..", "docs", "vectors", "flow-validation.json"), "utf8"));
    const mergePatch = (t, p) => {
      if (p === null || typeof p !== "object" || Array.isArray(p)) return clone(p);
      const out = t !== null && typeof t === "object" && !Array.isArray(t) ? clone(t) : {};
      for (const [k, x] of Object.entries(p)) {
        if (x === null) delete out[k];
        else out[k] = mergePatch(out[k], x);
      }
      return out;
    };
    let checked = 0;
    for (const c of [{ name: "base", patch: {} }, ...v.cases]) {
      const flow = mergePatch(v.flow, c.patch);
      const out = JSON.parse(wasmPkg.loadFlowJson(JSON.stringify(flow)));
      if (out.status !== "OK") continue;
      assert.equal(flowHashOf(flow), out.flowHash, `${c.name}: JS flowHash`);
      if (c.expect?.flowHash) assert.equal(out.flowHash, c.expect.flowHash, `${c.name}: vector flowHash`);
      checked += 1;
    }
    assert.ok(checked > 10, `checked ${checked} valid flows`);
  });

  it("19. verifies a bundle whose asof_compare guards omit offsetMs, top-level and nested", async () => {
    const storage = new MemoryStorage();
    const host = new MowaBrowserHost(new WasmKernelBridge(wasmPkg), {
      requireSystemReferences: false,
      storage,
      outboxDispatcher: new OutboxDispatcher(storage),
    });
    const { flowHash } = await host.installFlow(asofFlow());
    const ev = (id, type, t) => ({
      id, type, source: "test", caseId: "CASE_A", timestamp: t, idempotencyKey: id,
      actor: { type: "SYSTEM", id: "sys" }, payload: {},
    });
    await host.startSession({ sessionId: "S_ASOF", event: ev("e0", "INIT", 1000), flowHash, ctx: { asOf: 1000 } });
    await host.advanceSession({ sessionId: "S_ASOF", event: ev("e1", "CHECK", 1500), facts: { facts: { "case:due_at": 2000 } }, ctx: { asOf: 1500 } });
    await host.advanceSession({ sessionId: "S_ASOF", event: ev("e2", "RECHECK", 2500), facts: { facts: { "case:due_at": 2000 } }, ctx: { asOf: 2500 } });
    const bundle = await host.exportVerificationBundle(["S_ASOF"]);
    assert.equal(bundle.sessions[0].steps.at(-1).commit.newSession.state, "DUE");
    const report = await verifyBundle(bundle);
    assert.equal(report.ok, true, JSON.stringify(report.errors));
  });
});

describe("@mowaos/verify in browsers (no Node APIs)", () => {
  it("15. plain-TypeScript SHA-256 matches node:crypto", async () => {
    const { createHash } = await import("node:crypto");
    const { sha256HexUtf8 } = await import("../dist/sha256.js");
    const ref = (s) => createHash("sha256").update(s, "utf8").digest("hex");
    assert.equal(sha256HexUtf8(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(sha256HexUtf8("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    // Every length across the padding boundaries (55/56/64 bytes and multiples).
    for (let n = 0; n < 300; n += 1) assert.equal(sha256HexUtf8("a".repeat(n)), ref("a".repeat(n)), `length ${n}`);
    for (const s of ["é", "日本語", "😀 emoji", "\u0000\u001f\"\\", "x".repeat(10_000) + "ß"]) {
      assert.equal(sha256HexUtf8(s), ref(s), JSON.stringify(s.slice(0, 20)));
    }
  });

  it("16. jsonEqual ignores key order and spots any difference", async () => {
    const { jsonEqual } = await import("../dist/index.js");
    assert.equal(jsonEqual({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 }), true);
    assert.equal(jsonEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(jsonEqual([1, 2], [2, 1]), false);
    assert.equal(jsonEqual({ a: [] }, { a: {} }), false);
    assert.equal(jsonEqual({ a: "1" }, { a: 1 }), false);
    assert.equal(jsonEqual(null, {}), false);
  });

  it("17. browser entry verifies with a kernel passed in, and asks for one if missing", async () => {
    const browser = await import("../dist/browser.js");
    const bundle = await buildSampleBundle();
    const ok = await browser.verifyBundle(bundle, { wasm: wasmPkg });
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.ok, true);

    const tampered = clone(bundle);
    tampered.sessions[0].steps[1].commit.audit.decisionHash = "0".repeat(64);
    assert.equal((await browser.verifyBundle(tampered, { wasm: wasmPkg })).ok, false);

    await assert.rejects(() => browser.verifyBundle(bundle), /pass the kernel/);
  });
});
