/**
 * Host conformance suite: the behaviour every MO·WA host built on MowaBrowserHost must
 * keep, whatever its storage (docs/host-contract.md, section 9). Published as
 * `@mowaos/host-browser/conformance`, so a storage adapter outside this repository runs
 * exactly the suite that MemoryStorage and SqliteStorage pass. It uses node:test, so it
 * runs under Node's test runner (`node --test`).
 *
 *   import * as lib from "@mowaos/host-browser";
 *   import { hostSuite } from "@mowaos/host-browser/conformance";
 *   import { loadKernel } from "@mowaos/kernel";
 *
 *   hostSuite("MyStorage", {
 *     lib,                                  // the module your storage was built against
 *     wasmPkg: await loadKernel(),          // startJson, advanceJson, loadFlowJson, kernelVersion, recordFormat
 *     makeStorage: () => new MyStorage(),   // a new, empty MowaStorage (may be async)
 *     clearSteps: (storage) => …,           // delete every step record, to imitate an older host
 *   });
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

/** Wraps a storage so every commit waits first, as IndexedDB does while it opens. */
function slowCommits(storage) {
  return new Proxy(storage, {
    get(target, key) {
      const value = target[key];
      if (key === "atomicCommit") {
        return async (...args) => {
          await new Promise((r) => setTimeout(r, 5));
          return value.apply(target, args);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function sampleFlow() {
  return {
    id: "APPROVAL_FLOW",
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
        onEnter: [{ kind: "EMIT_INTAKE_NOTIFICATION" }],
        transitions: {
          SUBMIT_DOCS: {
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
        onEnter: [{ kind: "REQUEST_REVIEW", payload: { reason: "Missing invoice" } }],
        transitions: {
          RESOLVE: {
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
        onEnter: [{ kind: "EMIT_APPROVED" }],
      },
    },
  };
}

// The tests below check other rules of the contract with bare SYSTEM steps, so they opt
// out of requireSystemReferences (on by default since 0.14); test 23 checks it.
const OTHER_RULES = Object.freeze({ requireSystemReferences: false });

export function hostSuite(name, { lib, wasmPkg, makeStorage, clearSteps, tamperFlow }) {
  const {
    MowaBrowserHost,
    WasmKernelBridge,
    AnchorImportError,
    MemorySessionLock,
    OutboxDispatcher,
    IdempotencyConflictError,
    IncompleteStepHistoryError,
    CasConflictError,
    OutboxStatusConflictError,
    FlowHashMismatchError,
    UnsupportedFormatError,
    KernelExecutionError,
    ValidationError,
    StaleSessionError,
  } = lib;

  describe(`host conformance: ${name}`, () => {
    const kernel = new WasmKernelBridge(wasmPkg);

    it("1. installFlow validates, caches in WASM, and stores in storage", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });

      const flow = sampleFlow();
      const { flowHash, flowHandle } = await host.installFlow(flow);

      assert.equal(flowHash.length, 64);
      assert.ok(flowHandle.startsWith(flowHash));

      const stored = await storage.getFlow(flowHash);
      assert.ok(stored);
      assert.equal(stored.id, "APPROVAL_FLOW");
    });

    it("2. startSession creates session version 0 and writes atomic 4-store commit", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_101";
      const event = {
        id: "EVT_1",
        type: "INITIALIZE",
        source: "chrome_extension_action",
        caseId: "CASE_9921",
        timestamp: 1000,
        idempotencyKey: "idem_start_1",
        actor: { type: "OPERATOR", id: "OPERATOR_ALICE" },
        payload: {},
      };
      const ctx = { asOf: 1000, contextRefs: { manifestVersion: "2026.11" } };

      const commit = await host.startSession({
        sessionId,
        event,
        flowHash,
        ctx,
      });

      assert.equal(commit.newSession.id, sessionId);
      assert.equal(commit.newSession.state, "INTAKE");
      assert.equal(commit.newSession.version, 0);
      assert.equal(commit.newSession.flowHash, flowHash);
      assert.equal(commit.outbox.length, 1);
      assert.equal(commit.outbox[0].kind, "EMIT_INTAKE_NOTIFICATION");
      assert.equal(commit.audit.prevResultHash, null);
      assert.equal(commit.newSession.lastResultHash, commit.audit.resultHash);

      // Verify storage persistence
      const savedSession = await storage.getSession(sessionId);
      assert.ok(savedSession);
      assert.equal(savedSession.version, 0);

      const audit = await storage.getAudit(commit.audit.transitionId);
      assert.ok(audit);
      assert.equal(audit.toState, "INTAKE");
    });

    it("3. idempotent start: duplicate start event returns cached commit immediately", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());

      const startParams = {
        sessionId: "SESSION_IDEM_START",
        event: {
          id: "EVT_START_IDEM",
          type: "INITIALIZE",
          source: "action_card",
          caseId: "CASE_IDEM",
          timestamp: 1000,
          idempotencyKey: "idem_key_unique_1",
          actor: { type: "SYSTEM", id: "SYS_1" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      };

      const first = await host.startSession(startParams);
      const second = await host.startSession(startParams);

      assert.equal(first.dedupKey, second.dedupKey);
      assert.equal(first.audit.transitionId, second.audit.transitionId);
      assert.equal(JSON.stringify(first), JSON.stringify(second));
    });

    it("4. advanceSession transitions state, increments version, and chains audit hashes", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage);
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_ADV_1";
      const startCommit = await host.startSession({
        sessionId,
        event: {
          id: "EVT_INIT",
          type: "INITIALIZE",
          source: "action_card",
          caseId: "CASE_ADV",
          timestamp: 1000,
          idempotencyKey: "idem_init",
          actor: { type: "OPERATOR", id: "BOB" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      });

      // Advance with verified invoice fact
      const advanceCommit = await host.advanceSession({
        sessionId,
        event: {
          id: "EVT_DOCS",
          type: "SUBMIT_DOCS",
          source: "action_card",
          caseId: "CASE_ADV",
          timestamp: 2000,
          idempotencyKey: "idem_docs",
          actor: { type: "OPERATOR", id: "BOB" },
          payload: {},
        },
        facts: {
          facts: { "doc:invoice": "VERIFIED" },
        },
        ctx: { asOf: 2000, contextRefs: {} },
      });

      assert.equal(advanceCommit.newSession.state, "APPROVED");
      assert.equal(advanceCommit.newSession.version, 1);
      assert.equal(advanceCommit.audit.fromState, "INTAKE");
      assert.equal(advanceCommit.audit.toState, "APPROVED");
      assert.equal(advanceCommit.outbox[0].kind, "EMIT_APPROVED");
      assert.equal(advanceCommit.audit.prevResultHash, startCommit.audit.resultHash);
      assert.equal(advanceCommit.newSession.lastResultHash, advanceCommit.audit.resultHash);

      // Verify session updated in storage
      const updated = await storage.getSession(sessionId);
      assert.equal(updated?.version, 1);
      assert.equal(updated?.state, "APPROVED");
    });

    it("5. guard failure routes deterministically to REVIEW with Pre-fill outbox", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage);
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_REVIEW_1";
      await host.startSession({
        sessionId,
        event: {
          id: "EVT_0",
          type: "INIT",
          source: "action_card",
          caseId: "CASE_REV",
          timestamp: 1000,
          idempotencyKey: "idem_rev_0",
          actor: { type: "SYSTEM", id: "SYS" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      // Advance with MISSING invoice fact -> guard fails, routes to REVIEW
      const commit = await host.advanceSession({
        sessionId,
        event: {
          id: "EVT_SUBMIT_MISSING",
          type: "SUBMIT_DOCS",
          source: "action_card",
          caseId: "CASE_REV",
          timestamp: 2000,
          idempotencyKey: "idem_missing",
          actor: { type: "SYSTEM", id: "SYS" },
          payload: {},
        },
        facts: {
          facts: { "doc:invoice": "MISSING" },
        },
        ctx: { asOf: 2000, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      assert.equal(commit.newSession.state, "REVIEW");
      assert.equal(commit.audit.guardFailed, true);
      assert.equal(commit.outbox[0].kind, "REQUEST_REVIEW");
    });

    it("6. outbox dispatcher handles AWAIT_CONFIRMATION without attempt increment, reject, and confirm", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage, { maxAttempts: 3 });
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      let emailDrafted = false;
      outbox.registerHandler("REQUEST_REVIEW", async (record) => {
        emailDrafted = true;
        // Pre-filled action card awaiting human confirmation
        return "AWAIT_CONFIRMATION";
      });

      const sessionId = "SESSION_OUTBOX_TEST";
      await host.startSession({
        sessionId,
        event: {
          id: "E0",
          type: "INIT",
          source: "test",
          caseId: "CASE_OB",
          timestamp: 1,
          idempotencyKey: "k0",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      const commit = await host.advanceSession({
        sessionId,
        event: {
          id: "E1",
          type: "SUBMIT_DOCS",
          source: "test",
          caseId: "CASE_OB",
          timestamp: 2,
          idempotencyKey: "k1",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        facts: { facts: { "doc:invoice": "MISSING" } },
        ctx: { asOf: 2, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      const draftEffectId = commit.outbox[0].id;

      // Run outbox dispatch: should transition to AWAIT_CONFIRMATION
      await outbox.dispatchPending();
      assert.equal(emailDrafted, true);

      const record1 = await storage.getOutbox(draftEffectId);
      assert.ok(record1);
      assert.equal(record1.status, "AWAIT_CONFIRMATION");
      assert.equal(record1.attempts, 0); // Must NOT increment attempts!

      // Run 5 more unrelated dispatch passes: attempts MUST STAY 0 and NOT die in FAILED_DLQ!
      for (let i = 0; i < 5; i++) {
        await outbox.dispatchPending();
      }
      const recordAfterPasses = await storage.getOutbox(draftEffectId);
      assert.equal(recordAfterPasses?.status, "AWAIT_CONFIRMATION");
      assert.equal(recordAfterPasses?.attempts, 0);

      // Confirm effect
      await host.confirmEffect(draftEffectId);
      const confirmedRecord = await storage.getOutbox(draftEffectId);
      assert.equal(confirmedRecord?.status, "DISPATCHED");

      // Cannot confirm an already dispatched effect
      await assert.rejects(
        () => host.confirmEffect(draftEffectId),
        /expected 'AWAIT_CONFIRMATION'/
      );
    });

    it("7. unhandled effect kind pushes backoff without blocking other effects", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage, {
        maxAttempts: 3,
        unhandledGraceIntervalMs: 1000,
        maxUnhandledGraceMs: 5000,
      });
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      // Register handler for INTAKE effect but leave REQUEST_REVIEW unhandled
      let intakeHandled = false;
      outbox.registerHandler("EMIT_INTAKE_NOTIFICATION", async () => {
        intakeHandled = true;
        return "SUCCESS";
      });

      const sessionId = "SESSION_UNHANDLED_TEST";
      await host.startSession({
        sessionId,
        event: {
          id: "E0",
          type: "INIT",
          source: "test",
          caseId: "CASE_UNH",
          timestamp: 1,
          idempotencyKey: "k_unh_0",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      // Advance creates REQUEST_REVIEW which has NO handler registered
      await host.advanceSession({
        sessionId,
        event: {
          id: "E1",
          type: "SUBMIT_DOCS",
          source: "test",
          caseId: "CASE_UNH",
          timestamp: 2,
          idempotencyKey: "k_unh_1",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        facts: { facts: { "doc:invoice": "MISSING" } },
        ctx: { asOf: 2, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      // Intake effect was already handled during startSession
      assert.equal(intakeHandled, true);

      // REQUEST_REVIEW was unhandled: verify it was deferred with grace interval
      const pending = await storage.getPendingOutbox(10, Date.now() + 20000);
      const unhandledRecord = pending.find((p) => p.effect.kind === "REQUEST_REVIEW");
      assert.ok(unhandledRecord);
      assert.equal(unhandledRecord.status, "PENDING");
      assert.ok(unhandledRecord.nextAttemptAt > 0);

      // Register handler now (simulating late registration in service worker)
      let reviewHandled = false;
      outbox.registerHandler("REQUEST_REVIEW", async () => {
        reviewHandled = true;
        return "SUCCESS";
      });

      // Make it immediately due and dispatch
      await storage.updateOutboxStatus(unhandledRecord.outboxId, "PENDING", {
        nextAttemptAt: Date.now() - 100,
      });
      const res = await outbox.dispatchPending();
      assert.equal(res.processed, 1);
      assert.equal(reviewHandled, true);
    });

    it("7b. requeueEffect clears unhandledSince and lastError, giving fresh grace period", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage, {
        maxAttempts: 3,
        unhandledGraceIntervalMs: 500,
        maxUnhandledGraceMs: 1000,
      });
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_REQUEUE_GRACE";
      await host.startSession({
        sessionId,
        event: {
          id: "E0",
          type: "INIT",
          source: "test",
          caseId: "CASE_REQ",
          timestamp: 1,
          idempotencyKey: "k_req_0",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      await host.advanceSession({
        sessionId,
        event: {
          id: "E1",
          type: "SUBMIT_DOCS",
          source: "test",
          caseId: "CASE_REQ",
          timestamp: 2,
          idempotencyKey: "k_req_1",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        facts: { facts: { "doc:invoice": "MISSING" } },
        ctx: { asOf: 2, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      const pending = await storage.getPendingOutbox(10, Date.now() + 20000);
      const unhandled = pending.find((p) => p.effect.kind === "REQUEST_REVIEW");
      assert.ok(unhandled);

      // Simulate grace period expiry (past 1000ms)
      await storage.updateOutboxStatus(unhandled.outboxId, "PENDING", {
        unhandledSince: Date.now() - 2000,
        nextAttemptAt: Date.now() - 10,
      });
      await outbox.dispatchPending();

      // Effect should now be in FAILED_DLQ with UNHANDLED_EFFECT_KIND
      const dlqRecord = await storage.getOutbox(unhandled.outboxId);
      assert.equal(dlqRecord?.status, "FAILED_DLQ");
      assert.match(dlqRecord?.lastError ?? "", /UNHANDLED_EFFECT_KIND/);

      // Requeue effect
      await host.requeueEffect(unhandled.outboxId);

      // Verify unhandledSince and lastError are cleared
      const requeuedRecord = await storage.getOutbox(unhandled.outboxId);
      assert.equal(requeuedRecord?.status, "PENDING");
      assert.equal(requeuedRecord?.unhandledSince, undefined);
      assert.equal(requeuedRecord?.lastError, undefined);

      // Run dispatch again without registered handler: should be granted a FRESH grace period, NOT go straight back to DLQ!
      await outbox.dispatchPending();
      const freshRecord = await storage.getOutbox(unhandled.outboxId);
      assert.equal(freshRecord?.status, "PENDING"); // Must still be pending under its new grace period!
    });

    it("8. idempotency conflict: reusing dedupKey with altered event intent throws IdempotencyConflictError", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_IDEM_CONFLICT";
      const baseEvent = {
        id: "EVT_BASE",
        type: "INIT",
        source: "client_app",
        caseId: "CASE_IDEM_CONF",
        timestamp: 1000,
        idempotencyKey: "reused_idem_key",
        actor: { type: "SYSTEM", id: "S1" },
        payload: { value: 100 },
      };

      // First call succeeds
      await host.startSession({
        sessionId,
        event: baseEvent,
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      });

      // Replay with exact same intent (even with different ephemeral event id) succeeds idempotently
      const replayEvent = { ...baseEvent, id: "EVT_NEW_EPHEMERAL_ID", timestamp: 1050 };
      const replayCommit = await host.startSession({
        sessionId,
        event: replayEvent,
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      });
      assert.equal(replayCommit.newSession.id, sessionId);

      // Replay with CONFLICTING semantic intent (different payload value) throws IdempotencyConflictError!
      const conflictingEvent = { ...baseEvent, payload: { value: 999 } };
      await assert.rejects(
        () =>
          host.startSession({
            sessionId,
            event: conflictingEvent,
            flowHash,
            ctx: { asOf: 1000, contextRefs: {} },
          }),
        (err) => {
          assert.ok(err instanceof IdempotencyConflictError);
          assert.equal(err.dedupKey, replayCommit.dedupKey);
          return true;
        }
      );
    });

    it("9. wasm cache eviction auto-reload: evicted flow reloads seamlessly from storage", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });

      // Install 35 distinct flows to exceed the 32-capacity WASM cache
      const flows = [];
      for (let i = 0; i < 35; i++) {
        const f = {
          ...sampleFlow(),
          id: `FLOW_${i}`,
        };
        const { flowHash } = await host.installFlow(f);
        flows.push({ flowHash, id: `FLOW_${i}` });
      }

      // The first installed flow (FLOW_0) has been evicted from the WASM cache
      const oldest = flows[0];

      // Starting a session with the evicted flow must auto-reload from storage without error!
      const commit = await host.startSession({
        sessionId: "SESSION_RELOAD_TEST",
        event: {
          id: "E0",
          type: "INIT",
          source: "test",
          caseId: "CASE_RELOAD",
          timestamp: 1,
          idempotencyKey: "k_reload",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash: oldest.flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });

      assert.equal(commit.newSession.workflowId, oldest.id);
    });

    it("10. concurrent calls on same session serialize with zero CAS conflicts", async () => {
      const storage = await makeStorage();
      const lock = new MemorySessionLock();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, lock });
      const { flowHash } = await host.installFlow(sampleFlow());

      const sessionId = "SESSION_CONCURRENT";
      await host.startSession({
        sessionId,
        event: {
          id: "E_START",
          type: "INIT",
          source: "test",
          caseId: "CASE_CONCUR",
          timestamp: 1,
          idempotencyKey: "k_concur_start",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });

      // Fire 5 identical requests concurrently
      const promises = Array.from({ length: 5 }, (_, i) =>
        host.advanceSession({
          sessionId,
          event: {
            id: `EVT_CONCUR_${i}`,
            type: "SUBMIT_DOCS",
            source: "action_card",
            caseId: "CASE_CONCUR",
            timestamp: 10 + i,
            idempotencyKey: `idem_concur_identical`, // Same idempotency key!
            actor: { type: "SYSTEM", id: "S" },
            payload: {},
          },
          facts: { facts: { "doc:invoice": "VERIFIED" } },
          ctx: { asOf: 10 + i, contextRefs: {} },
        })
      );

      const results = await Promise.all(promises);

      // All 5 must succeed with the exact same commit and zero CAS errors!
      const firstCommit = results[0];
      for (const r of results) {
        assert.equal(r.newSession.version, 1);
        assert.equal(r.audit.transitionId, firstCommit.audit.transitionId);
      }
    });

    it("11. getOutboxByStatus queries outbox records by status", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage);
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());

      outbox.registerHandler("EMIT_INTAKE_NOTIFICATION", async () => "AWAIT_CONFIRMATION");

      const sessionId = "SESSION_STATUS_QUERY";
      const commit = await host.startSession({
        sessionId,
        event: {
          id: "E0_STATUS",
          type: "START",
          source: "test",
          caseId: "CASE_STATUS",
          timestamp: 1000,
          idempotencyKey: "k_status",
          actor: { type: "SYSTEM", id: "S" },
          payload: {},
        },
        flowHash,
        ctx: { asOf: 1000, contextRefs: {} },
      });
      await outbox.idle(); // the host's own pass after the commit

      // Run outbox dispatch to move effect to AWAIT_CONFIRMATION
      await outbox.dispatchPending();

      const pendingConfirmation = await host.getOutboxByStatus("AWAIT_CONFIRMATION");
      assert.equal(pendingConfirmation.length, 1);
      assert.equal(pendingConfirmation[0].outboxId, commit.outbox[0].id);
      assert.equal(pendingConfirmation[0].status, "AWAIT_CONFIRMATION");

      const dispatched = await host.getOutboxByStatus("DISPATCHED");
      assert.equal(dispatched.length, 0);
    });

    it("12. every step's inputs are kept, and an exported bundle replays to identical commits", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: new OutboxDispatcher(storage) });
      const { flowHash } = await host.installFlow(sampleFlow());
      const sessionId = "SESSION_REPLAY";
      const ev = (id, type, actor, ts) => ({
        id, type, source: "test", caseId: "CASE_REPLAY", timestamp: ts,
        idempotencyKey: `k_${id}`, actor: { type: actor, id: "u1" }, payload: {},
      });

      await host.startSession({ sessionId, event: ev("E0", "INIT", "SYSTEM", 1000), flowHash, ctx: { asOf: 1000 } });
      const facts = { facts: { "doc:invoice": "MISSING", "other:ignored": "X" } };
      const submit = { sessionId, event: ev("E1", "SUBMIT_DOCS", "OPERATOR", 2000), facts, ctx: { asOf: 2000, contextRefs: { feed: "v1" } } };
      await host.advanceSession(submit);
      await host.advanceSession(submit); // duplicate delivery: returns the stored commit, adds no step
      await host.advanceSession({ sessionId, event: ev("E2", "RESOLVE", "OPERATOR", 3000), ctx: { asOf: 3000 } });

      const steps = await storage.getSteps(sessionId);
      assert.deepEqual(steps.map((s) => [s.call, s.version]), [["start", 0], ["advance", 1], ["advance", 2]]);
      assert.deepEqual(steps[1].facts, facts, "facts are kept exactly as supplied");
      assert.deepEqual(steps[1].ctx, { asOf: 2000, contextRefs: { feed: "v1" } });
      assert.equal(steps[0].facts, undefined, "start takes no facts");

      const bundle = await host.exportVerificationBundle([sessionId], { feed: "reference data v1" });
      assert.equal(bundle.format, "mowa.verification-bundle/1");
      assert.equal(bundle.kernelVersion, wasmPkg.kernelVersion());
      assert.deepEqual(Object.keys(bundle.flows), [flowHash]);
      assert.deepEqual(bundle.contextData, { feed: "reference data v1" });

      // Replay: a verifier with only the bundle and the open kernel reproduces every commit.
      const replayed = JSON.parse(JSON.stringify(bundle)); // as if read from a file
      let session = null;
      for (const step of replayed.sessions[0].steps) {
        const flow = replayed.flows[step.commit.newSession.flowHash];
        const out = JSON.parse(
          step.call === "start"
            ? wasmPkg.startJson(JSON.stringify({ sessionId: replayed.sessions[0].sessionId, event: step.event, flow, ctx: step.ctx }))
            : wasmPkg.advanceJson(JSON.stringify({ session, event: step.event, flow, facts: step.facts, ctx: step.ctx }))
        );
        assert.equal(out.status, "OK");
        assert.deepEqual(out.commit, step.commit, `${step.call} v${step.commit.newSession.version} replays identically`);
        assert.equal(step.commit.audit.prevResultHash, session ? session.lastResultHash : null, "chain link");
        session = out.commit.newSession;
      }
    });

    it("13. export refuses a session without a complete step history", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: new OutboxDispatcher(storage) });
      const { flowHash } = await host.installFlow(sampleFlow());
      const commit = await host.startSession({
        sessionId: "S_OLD",
        event: { id: "E", type: "INIT", source: "t", caseId: "C", timestamp: 1, idempotencyKey: "k", actor: { type: "SYSTEM", id: "s" }, payload: {} },
        flowHash,
        ctx: { asOf: 1 },
      });
      // Simulate a session written by an older host: same session, no step records.
      const legacy = await makeStorage();
      await legacy.saveFlow(flowHash, sampleFlow());
      await legacy.atomicCommit("S_OLD", null, commit, { intentHash: "x", inputs: { call: "start", event: {}, ctx: {} } });
      await clearSteps(legacy);
      const legacyHost = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage: legacy, outboxDispatcher: new OutboxDispatcher(legacy) });
      await assert.rejects(legacyHost.exportVerificationBundle(["S_OLD"]), (err) => {
        assert.ok(err instanceof IncompleteStepHistoryError);
        assert.equal(err.name, "IncompleteStepHistoryError");
        assert.equal(err.sessionId, "S_OLD");
        assert.equal(err.stepCount, 0);
        assert.equal(err.sessionVersion, 0);
        assert.match(err.message, /incomplete step history/);
        return true;
      });
      await assert.rejects(host.exportVerificationBundle(["NOPE"]), /not found/);
    });

    it("14. the host decides and stores a snapshot of its inputs, not the caller's live objects", async () => {
      // Storage that waits before writing, as IndexedDB does while it opens the database.
      const storage = slowCommits(await makeStorage());
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const flow = sampleFlow();
      const { flowHash } = await host.installFlow(flow);
      flow.nodes.INTAKE.type = "changed after install";
      assert.equal((await storage.getFlow(flowHash)).nodes.INTAKE.type, "t", "installed flow is a snapshot");

      // 1. The caller changes its event while the commit is waiting on storage.
      const event = {
        id: "EVT_SNAP", type: "INITIALIZE", source: "test", caseId: "CASE_SNAP", timestamp: 1000,
        idempotencyKey: "idem_snap", actor: { type: "OPERATOR", id: "A" }, payload: { amount: 1 },
      };
      const ctx = { asOf: 1000, contextRefs: { ref: "r1" } };
      const pending = host.startSession({ sessionId: "S_SNAP", event, flowHash, ctx });
      setTimeout(() => { event.payload.amount = 999; ctx.contextRefs.ref = "r2"; }, 1);
      const commit = await pending;
      const [step] = await storage.getSteps("S_SNAP");
      assert.deepEqual(step.event.payload, { amount: 1 });
      assert.deepEqual(step.ctx.contextRefs, { ref: "r1" });
      const replay = kernel.start("S_SNAP", step.event, sampleFlow(), step.ctx);
      assert.equal(replay.audit.resultHash, commit.audit.resultHash, "stored inputs replay to the same commit");

      // 2. A getter is read once, so the dedup key, the decision and the stored step agree.
      let reads = 0;
      const tricky = {
        id: "EVT_GET", type: "INITIALIZE", source: "test", caseId: "CASE_GET", timestamp: 1000,
        actor: { type: "OPERATOR", id: "A" }, payload: {},
      };
      Object.defineProperty(tricky, "idempotencyKey", { enumerable: true, get: () => `k${reads++}` });
      const c2 = await host.startSession({ sessionId: "S_GET", event: tricky, flowHash, ctx: { asOf: 1000, contextRefs: {} } });
      assert.equal(reads, 1);
      const [step2] = await storage.getSteps("S_GET");
      assert.equal(step2.event.idempotencyKey, "k0");
      assert.equal(kernel.start("S_GET", step2.event, sampleFlow(), step2.ctx).audit.resultHash, c2.audit.resultHash);

      // 3. Values JSON cannot carry are rejected at the boundary, not passed on.
      const looped = { ...event, idempotencyKey: "idem_loop" };
      looped.payload = { self: null };
      looped.payload.self = looped.payload;
      await assert.rejects(host.startSession({ sessionId: "S_LOOP", event: looped, flowHash, ctx }), /Validation failed at 'event': not JSON-serialisable/);
    });

    it("15. a commit decided on a stale session version is refused and writes nothing", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());
      const ev = (id, type, ts) => ({
        id, type, source: "test", caseId: "CASE_CAS", timestamp: ts,
        idempotencyKey: `k_${id}`, actor: { type: "SYSTEM", id: "S" }, payload: {},
      });
      const ctx = (asOf) => ({ asOf, contextRefs: {} });
      const start = await host.startSession({ sessionId: "S_CAS", event: ev("E0", "INIT", 1), flowHash, ctx: ctx(1) });
      await host.advanceSession({
        sessionId: "S_CAS", event: ev("E1", "SUBMIT_DOCS", 2), facts: { facts: { "doc:invoice": "VERIFIED" } }, ctx: ctx(2),
      });

      // A second writer decided from version 0 and tries to commit after version 1 landed.
      const event = ev("E2", "SUBMIT_DOCS", 3);
      const facts = { facts: { "doc:invoice": "MISSING" } };
      const stale = kernel.advance(start.newSession, event, sampleFlow(), facts, ctx(3));
      assert.equal(stale.expectedSessionVersion, 0);
      await assert.rejects(
        storage.atomicCommit("S_CAS", 0, stale, { intentHash: "stale", inputs: { call: "advance", event, facts, ctx: ctx(3) } }),
        (err) => err instanceof CasConflictError
      );

      assert.equal((await storage.getSession("S_CAS")).version, 1, "session unchanged");
      assert.equal((await storage.getSession("S_CAS")).state, "APPROVED");
      assert.equal(await storage.getAudit(stale.audit.transitionId), null, "no audit record");
      assert.equal(await storage.getIdempotency(stale.dedupKey), null, "no duplicate record");
      assert.equal((await storage.getSteps("S_CAS")).length, 2, "no step record");
      for (const effect of stale.outbox) assert.equal(await storage.getOutbox(effect.id), null, "no outbox record");
    });

    it("16. anchors: imported only when they fit the records, exported only when present", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());
      const ev = (id, type, ts) => ({
        id, type, source: "test", caseId: "CASE_ANCHOR", timestamp: ts,
        idempotencyKey: `k_${id}`, actor: { type: "SYSTEM", id: "S" }, payload: {},
      });
      const start = await host.startSession({ sessionId: "S_ANC", event: ev("E0", "INIT", 1), flowHash, ctx: { asOf: 1, contextRefs: {} } });
      const step1 = await host.advanceSession({
        sessionId: "S_ANC", event: ev("E1", "SUBMIT_DOCS", 2), facts: { facts: { "doc:invoice": "VERIFIED" } }, ctx: { asOf: 2, contextRefs: {} },
      });

      // No anchors yet: the export has no anchors field at all.
      const plain = await host.exportVerificationBundle(["S_ANC"]);
      assert.equal("anchors" in plain, false);

      // The host checks shape and the match with its own steps; hashing is the verifier's job.
      const h = (c) => c.repeat(64);
      const anchor = (version, resultHash, over = {}) => ({
        type: "mowa.anchor/1", sessionId: "S_ANC", version, resultHash, leafIndex: 0, inclusionPath: [h("a")],
        checkpoint: { type: "mowa.anchor-checkpoint/1", origin: "test/log", treeSize: 2, rootHash: h("b"), time: 1000 + version },
        signatures: [{ keyId: h("c"), signature: "AAAA" }],
        ...over,
      });
      const a0 = anchor(0, start.audit.resultHash);
      const a1 = anchor(1, step1.audit.resultHash);

      const refuse = async (list, pattern) =>
        assert.rejects(host.importAnchors(list), (err) => err instanceof AnchorImportError && pattern.test(err.message));
      await refuse([a0, anchor(1, h("d"))], /different resultHash/);
      await refuse([anchor(5, h("d"))], /has no step 5/);
      await refuse([{ ...a0, sessionId: "S_NOPE" }], /no session 'S_NOPE'/);
      await refuse([{ ...a0, type: "mowa.anchor/2" }], /type must be/);
      await refuse([{ ...a0, inclusionPath: ["XYZ"] }], /inclusionPath/);
      await refuse([{ ...a0, signatures: [] }], /signatures/);
      assert.deepEqual(await storage.getAnchors("S_ANC"), [], "a refused batch stores nothing, not even its valid anchors");

      assert.deepEqual(await host.importAnchors([a1, a0, a0]), { imported: 2, unchanged: 1 });
      assert.deepEqual(await host.importAnchors([a0]), { imported: 0, unchanged: 1 }, "importing again is a no-op");
      await refuse([{ ...a0, leafIndex: 1 }], /different anchor for the same session, step, log and tree/);

      const bundle = await host.exportVerificationBundle(["S_ANC"]);
      assert.deepEqual(bundle.anchors, [a0, a1], "exported in version order");

      // Storage without anchor support exports none and refuses imports.
      const bare = new Proxy(storage, {
        get: (t, k) => (k === "saveAnchor" || k === "getAnchors" ? undefined : typeof t[k] === "function" ? t[k].bind(t) : t[k]),
      });
      const bareHost = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage: bare });
      assert.equal("anchors" in (await bareHost.exportVerificationBundle(["S_ANC"])), false);
      await assert.rejects(bareHost.importAnchors([a0]), /does not support anchors/);
    });

    it("17. dispatchPending during a running pass waits for it and drains; idle() waits for quiet", async () => {
      // Slow storage, as a networked database is: the host's own pass after a commit is
      // still running when the caller asks to dispatch. Before 0.8.1 that call returned
      // at once, having done nothing.
      const base = await makeStorage();
      const storage = new Proxy(base, {
        get(target, key) {
          const value = target[key];
          if (key === "getPendingOutbox") {
            return async (...args) => {
              await new Promise((r) => setTimeout(r, 20));
              return value.apply(target, args);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const outbox = new OutboxDispatcher(storage);
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());
      let calls = 0;
      outbox.registerHandler("EMIT_INTAKE_NOTIFICATION", async () => {
        calls += 1;
        return "SUCCESS";
      });
      const ev = (id) => ({
        id, type: "INIT", source: "test", caseId: `CASE_${id}`, timestamp: 1, idempotencyKey: `k_${id}`,
        actor: { type: "SYSTEM", id: "S" }, payload: {},
      });

      const first = await host.startSession({ sessionId: "S_DISPATCH", event: ev("A"), flowHash, ctx: { asOf: 1, contextRefs: {} } });
      await outbox.dispatchPending();
      assert.equal((await storage.getOutbox(first.outbox[0].id)).status, "DISPATCHED", "dispatched when dispatchPending returns");
      assert.equal(calls, 1, "and only once");

      const second = await host.startSession({ sessionId: "S_IDLE", event: ev("B"), flowHash, ctx: { asOf: 1, contextRefs: {} } });
      await outbox.idle();
      assert.equal((await storage.getOutbox(second.outbox[0].id)).status, "DISPATCHED", "the host's own pass is done when idle() returns");
      assert.equal(calls, 2);
    });

    /** A case whose REQUEST_REVIEW effect waits for a person (as in test 6). */
    async function awaitingEffect(storage, outbox, sessionId) {
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, outboxDispatcher: outbox });
      const { flowHash } = await host.installFlow(sampleFlow());
      outbox.registerHandler("EMIT_INTAKE_NOTIFICATION", async () => "SUCCESS");
      outbox.registerHandler("REQUEST_REVIEW", async () => "AWAIT_CONFIRMATION");
      const ev = (id, type) => ({
        id, type, source: "test", caseId: `CASE_${sessionId}`, timestamp: 1, idempotencyKey: `k_${sessionId}_${id}`,
        actor: { type: "SYSTEM", id: "S" }, payload: {},
      });
      await host.startSession({ sessionId, event: ev("E0", "INIT"), flowHash, ctx: { asOf: 1, contextRefs: {} } });
      const commit = await host.advanceSession({
        sessionId, event: ev("E1", "SUBMIT_DOCS"), facts: { facts: { "doc:invoice": "MISSING" } }, ctx: { asOf: 2, contextRefs: {} },
      });
      await outbox.idle();
      await outbox.dispatchPending();
      const effectId = commit.outbox[0].id;
      assert.equal((await storage.getOutbox(effectId)).status, "AWAIT_CONFIRMATION");
      return { host, effectId };
    }

    it("18. a status change applies only from the status expected: of a confirm and a reject at once, exactly one wins", async () => {
      // Storage level: a compare-and-set that does not match writes nothing and says so.
      const storage = await makeStorage();
      const { effectId } = await awaitingEffect(storage, new OutboxDispatcher(storage), "S_CAS_STATUS");
      assert.equal(await storage.updateOutboxStatus(effectId, "REJECTED", { lastError: "x" }, "PENDING"), false);
      const unchanged = await storage.getOutbox(effectId);
      assert.equal(unchanged.status, "AWAIT_CONFIRMATION");
      assert.equal(unchanged.lastError, undefined);
      assert.equal(await storage.updateOutboxStatus("no-such-effect", "REJECTED", {}, "AWAIT_CONFIRMATION"), false);

      // Host level: both decisions read the effect as waiting (slow reads, as over a
      // network), then both write. Exactly one applies; the other is refused.
      const base = await makeStorage();
      let held = 0;
      const slow = new Proxy(base, {
        get(target, key) {
          const value = target[key];
          if (key === "getOutbox") {
            return async (...args) => {
              const record = await value.apply(target, args);
              if (held > 0) {
                held -= 1;
                await new Promise((r) => setTimeout(r, 30));
              }
              return record;
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const outbox = new OutboxDispatcher(slow);
      const raced = await awaitingEffect(slow, outbox, "S_CAS_RACE");
      held = 2;
      const results = await Promise.allSettled([outbox.confirmEffect(raced.effectId), outbox.rejectEffect(raced.effectId, "no")]);
      const won = results.filter((r) => r.status === "fulfilled");
      const lost = results.filter((r) => r.status === "rejected");
      assert.equal(won.length, 1, "exactly one decision applies");
      assert.ok(lost[0].reason instanceof OutboxStatusConflictError, String(lost[0].reason));
      const final = (await slow.getOutbox(raced.effectId)).status;
      assert.equal(final, results[0].status === "fulfilled" ? "DISPATCHED" : "REJECTED", "the stored status is the winner's");

      // Requeue too applies only from FAILED_DLQ.
      await assert.rejects(outbox.requeueEffect(raced.effectId), /expected 'FAILED_DLQ'/);
    });

    it("19. a flow changed in storage behind the host's back is refused, not run", async () => {
      const storage = await makeStorage();
      const { flowHash } = await new MowaBrowserHost(kernel, { ...OTHER_RULES, storage }).installFlow(sampleFlow());
      const swapped = sampleFlow();
      swapped.startActors = ["SYSTEM", "OPERATOR", "AI"];
      // Written straight to storage, under the old hash, as someone with database access could.
      if (tamperFlow) await tamperFlow(storage, flowHash, swapped);
      else await storage.saveFlow(flowHash, swapped);
      if (JSON.stringify(await storage.getFlow(flowHash)) !== JSON.stringify(swapped)) {
        // This storage keeps a flow's first content and ignored the change: safe as well.
        assert.deepEqual(await storage.getFlow(flowHash), sampleFlow());
        return;
      }
      const fresh = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage }); // nothing cached: it reads storage
      const event = {
        id: "E_SWAP", type: "INIT", source: "test", caseId: "CASE_SWAP", timestamp: 1, idempotencyKey: "k_swap",
        actor: { type: "AI", id: "agent" }, payload: {},
      };
      await assert.rejects(fresh.startSession({ sessionId: "S_SWAP", event, flowHash, ctx: { asOf: 1, contextRefs: {} } }), (err) => err instanceof FlowHashMismatchError);
      assert.equal(await storage.getSession("S_SWAP"), null, "nothing was started");
    });

    it("20. exported bundles carry effectStatuses, and record when an effect waited for a person", async () => {
      const storage = await makeStorage();
      const outbox = new OutboxDispatcher(storage);
      const { host, effectId } = await awaitingEffect(storage, outbox, "S_EFF_STATUS");

      let bundle = await host.exportVerificationBundle(["S_EFF_STATUS"]);
      assert.equal(bundle.effectStatuses?.length, 2, "one auto-dispatched start effect, one review effect");
      assert.deepEqual(
        bundle.effectStatuses.map((e) => [e.effectId === effectId ? "review" : "intake", e.status, Boolean(e.awaitedConfirmation)]),
        [
          ["intake", "DISPATCHED", false],
          ["review", "AWAIT_CONFIRMATION", true],
        ]
      );

      await host.confirmEffect(effectId);
      bundle = await host.exportVerificationBundle(["S_EFF_STATUS"]);
      const confirmed = bundle.effectStatuses.find((e) => e.effectId === effectId);
      assert.deepEqual([confirmed?.status, confirmed?.awaitedConfirmation], ["DISPATCHED", true], "awaitedConfirmation stays set after confirm");

      const r2 = await awaitingEffect(storage, outbox, "S_EFF_REJECT");
      await r2.host.rejectEffect(r2.effectId, "declined");
      const rejectedBundle = await r2.host.exportVerificationBundle(["S_EFF_REJECT"]);
      const rejected = rejectedBundle.effectStatuses.find((e) => e.effectId === r2.effectId);
      assert.deepEqual([rejected?.status, rejected?.awaitedConfirmation], ["REJECTED", true]);
    });
    it("21. sessions are pinned to their record format; advance runs the kernel of that format", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());
      const format = wasmPkg.recordFormat();
      const start = await host.startSession({
        sessionId: "S_FMT",
        event: { id: "E0", type: "INITIALIZE", source: "t", caseId: "C_FMT", timestamp: 1, idempotencyKey: "fmt-0", actor: { type: "SYSTEM", id: "sys" }, payload: {} },
        flowHash,
        ctx: { asOf: 1, contextRefs: {} },
      });
      assert.equal(start.newSession.format, format);
      assert.equal(start.audit.format, format);
      assert.equal(start.kernelVersion, wasmPkg.kernelVersion());
      assert.equal("kernelVersion" in start.audit, false, "kernelVersion is outside the audit record");
      assert.deepEqual(host.recordFormats(), [format]);

      const step = (n) => ({
        sessionId: "S_FMT",
        event: { id: `E${n}`, type: "SUBMIT_DOCS", source: "t", caseId: "C_FMT", timestamp: 2, idempotencyKey: `fmt-${n}`, actor: { type: "SYSTEM", id: "sys" }, payload: {} },
        facts: { facts: { "doc:invoice": "VERIFIED" } },
        ctx: { asOf: 2, contextRefs: {} },
      });

      // A session stored under another format, or none: the host refuses it before any kernel runs.
      const withFormat = (f) =>
        new Proxy(storage, {
          get(target, key) {
            const value = target[key];
            if (key === "getSession") {
              return async (id) => {
                const s = await target.getSession(id);
                if (!s) return s;
                const copy = { ...s };
                if (f === undefined) delete copy.format;
                else copy.format = f;
                return copy;
              };
            }
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      for (const [f, want] of [["mowa.record/0-test", "mowa.record/0-test"], [undefined, null]]) {
        const other = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage: withFormat(f) });
        await assert.rejects(other.advanceSession(step(1)), (err) => err instanceof UnsupportedFormatError && err.sessionFormat === want);
      }

      // A host with a kernel for that format routes the session to it. (The stand-in wraps
      // this kernel, which then refuses the session itself: check 0, UNSUPPORTED_FORMAT.)
      let calls = 0;
      const olderPkg = {
        ...wasmPkg,
        recordFormat: () => "mowa.record/0-test",
        advanceJson: (req) => ((calls += 1), wasmPkg.advanceJson(req)),
        dedupKeyJson: (req) => wasmPkg.dedupKeyJson(req),
        loadFlowJson: (req) => wasmPkg.loadFlowJson(req),
        startJson: (req) => wasmPkg.startJson(req),
        kernelVersion: () => "0.0.0-test",
      };
      const both = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage: withFormat("mowa.record/0-test"), olderKernels: [new WasmKernelBridge(olderPkg)] });
      assert.deepEqual(both.recordFormats(), [format, "mowa.record/0-test"]);
      await assert.rejects(both.advanceSession(step(1)), (err) => err instanceof KernelExecutionError && err.details.error.code === "UNSUPPORTED_FORMAT");
      assert.equal(calls, 1, "the older kernel ran, not the main one");

      // Two kernels of one format are refused: a host runs the latest release of each.
      assert.throws(() => new MowaBrowserHost(kernel, { ...OTHER_RULES, storage, olderKernels: [kernel] }), /Two kernels/);

      // The session's own format advances as before.
      const next = await host.advanceSession(step(1));
      assert.equal(next.newSession.format, format);
      assert.equal(next.newSession.state, "APPROVED");
    });

    it("22. identifiers and reserved context references are checked before the kernel runs", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      const { flowHash } = await host.installFlow(sampleFlow());
      const event = (actor, n) => ({ id: `E${n}`, type: "INITIALIZE", source: "t", caseId: "C_REF", timestamp: 1, idempotencyKey: `ref-${n}`, actor, payload: {} });
      const startWith = (refs, n, actor = { type: "SYSTEM", id: "sys" }) =>
        host.startSession({ sessionId: `S_REF_${n}`, event: event(actor, n), flowHash, ctx: { asOf: 1, contextRefs: refs } });

      await assert.rejects(startWith({}, 1, { type: "OPERATOR", id: "anna müller" }), (e) => e instanceof ValidationError && e.path === "event.actor.id");
      await assert.rejects(startWith({}, 2, { type: "OPERATOR", id: "x".repeat(129) }), (e) => e instanceof ValidationError && e.path === "event.actor.id");

      const h = "a".repeat(64);
      const sig = "A".repeat(86) + "==";
      const good = {
        "mowa.policy": h,
        "mowa.facts": `log:42:${h}`,
        "mowa.fact.doc:invoice": `src=system:ocr;v=2.1;sig=${sig}`,
        "mowa.trigger": "auto:docs-ready",
        "mowa.auth": "link=ab12;by=person:alice",
        "mowa.personKey": h,
        "mowa.personSig": sig,
        "feed:sanctions": "anything the host likes, ünïcode included",
      };
      const commit = await startWith(good, 3);
      assert.deepEqual(commit.audit.contextRefs, good);

      const bad = {
        "mowa.policy": h.toUpperCase(),
        "mowa.facts": `log:042:${h}`,
        "mowa.fact.doc:invoice": `v=2.1;src=ocr`,
        "mowa.fact.doc invoice": "src=ocr;v=1",
        "mowa.trigger": "cron:nightly",
        "mowa.auth": "password",
        "mowa.personSig": "not base64",
        "mowa.migration": "x",
        "mowa.other": "x",
        "mowa.policy ": h,
      };
      let n = 10;
      for (const [k, v] of Object.entries(bad)) {
        await assert.rejects(startWith({ [k]: v }, n++), (e) => e instanceof ValidationError && e.path === `context.contextRefs.${k}`, k);
      }
    });

    it("23. by default (requireSystemReferences), a SYSTEM step must name its policy and trigger; others need not", async () => {
      const storage = await makeStorage();
      const h = "b".repeat(64);
      const event = (actor, n, type = "INITIALIZE") => ({ id: `R${n}`, type, source: "t", caseId: `C_SYS_${n}`, timestamp: 1, idempotencyKey: `sys-${n}`, actor, payload: {} });
      const system = { type: "SYSTEM", id: "timer:docs" };
      const operator = { type: "OPERATOR", id: "op" };

      // Opted out: a SYSTEM step without them is accepted, as by default in 0.13.
      const lenient = new MowaBrowserHost(kernel, { storage, requireSystemReferences: false });
      const { flowHash } = await lenient.installFlow(sampleFlow());
      await lenient.startSession({ sessionId: "S_SYS_0", event: event(system, 0), flowHash, ctx: { asOf: 1, contextRefs: {} } });

      // On by default since 0.14.
      const strict = new MowaBrowserHost(kernel, { storage });
      await strict.installFlow(sampleFlow());
      const start = (n, actor, refs) => strict.startSession({ sessionId: `S_SYS_${n}`, event: event(actor, n), flowHash, ctx: { asOf: 1, contextRefs: refs } });
      await assert.rejects(start(1, system, {}), (e) => e instanceof ValidationError && e.path === "context.contextRefs.mowa.policy");
      await assert.rejects(start(2, system, { "mowa.policy": h }), (e) => e instanceof ValidationError && e.path === "context.contextRefs.mowa.trigger");
      await assert.rejects(start(3, system, { "mowa.trigger": "timer:docs" }), (e) => e instanceof ValidationError && e.path === "context.contextRefs.mowa.policy");
      assert.equal(await storage.getSession("S_SYS_1"), null, "nothing is written for a refused step");
      await start(4, system, { "mowa.policy": h, "mowa.trigger": "timer:docs" });
      await start(5, operator, {});

      // The same holds on advance.
      await assert.rejects(
        strict.advanceSession({ sessionId: "S_SYS_5", event: event(system, 6, "SUBMIT_DOCS"), facts: { facts: {} }, ctx: { asOf: 2, contextRefs: { "mowa.policy": h } } }),
        (e) => e instanceof ValidationError && e.path === "context.contextRefs.mowa.trigger"
      );
    });

    it("24. of two concurrent steps decided on the same result hash, exactly one is recorded", async () => {
      const storage = await makeStorage();
      const host = new MowaBrowserHost(kernel, { ...OTHER_RULES, storage });
      // NOTE returns to the same state, so the kernel alone would accept both.
      const { flowHash } = await host.installFlow({
        id: "NOTES",
        version: "1.0.0",
        status: "ACTIVE",
        startNode: "OPEN",
        startActors: ["OPERATOR"],
        effectiveFrom: 0,
        nodes: {
          OPEN: { id: "OPEN", type: "t", tier: "T1", transitions: { NOTE: { to: "OPEN", allowedActors: ["OPERATOR"] }, CLOSE: { to: "CLOSED", allowedActors: ["OPERATOR"] } } },
          CLOSED: { id: "CLOSED", type: "t", tier: "T1", terminal: true },
        },
      });
      const event = (n, type = "NOTE") => ({ id: `N${n}`, type, source: "t", caseId: "C_NOTES", timestamp: n, idempotencyKey: `note-${n}`, actor: { type: "OPERATOR", id: "op" }, payload: { n } });
      const started = await host.startSession({ sessionId: "S_NOTES", event: event(1, "INITIALIZE"), flowHash, ctx: { asOf: 1, contextRefs: {} } });
      const expectedResultHash = started.newSession.lastResultHash;
      const note = (n, expected) => host.advanceSession({ sessionId: "S_NOTES", event: event(n), facts: { facts: {} }, ctx: { asOf: 5, contextRefs: {} }, ...(expected ? { expectedResultHash: expected } : {}) });

      const results = await Promise.allSettled([note(2, expectedResultHash), note(3, expectedResultHash)]);
      assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
      const refused = results.find((r) => r.status === "rejected").reason;
      assert.ok(refused instanceof StaleSessionError, String(refused));
      const after = await storage.getSession("S_NOTES");
      assert.equal(after.version, 1, "one step, not two");
      assert.equal(refused.actualResultHash, after.lastResultHash);

      // A repeat of the recorded request is a duplicate, not a stale step.
      const recorded = results[0].status === "fulfilled" ? 2 : 3;
      assert.equal((await note(recorded, expectedResultHash)).newSession.version, 1);
      // Without an expected hash, or with the current one, steps go through as before.
      assert.equal((await note(4)).newSession.version, 2);
      assert.equal((await note(5, (await storage.getSession("S_NOTES")).lastResultHash)).newSession.version, 3);
    });
  });
}
