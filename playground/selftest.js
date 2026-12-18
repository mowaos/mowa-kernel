// Loaded only with ?selftest (scripts/playground.mjs --test). Drives the real page
// through its controls: each preset's demo path, a tamper and its undo, and a rewind.
// Posts the result to /result for the test runner.
import { PRESETS } from "./presets.js";

const $ = (id) => document.getElementById(id);
let stepName = "start";
// Every wait has its own deadline, so a stall names the step it happened in.
const idle = () =>
  Promise.race([
    window.__busy,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`stalled waiting at: ${stepName}`)), 20_000)),
  ]);
function progress(name) {
  stepName = name;
  fetch("/progress", { method: "POST", body: name }).catch(() => {});
}

function set(el, value, type = "change") {
  el.value = value;
  el.dispatchEvent(new Event(type));
}

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function selftest() {
  const log = [];
  try {
    // A newcomer's path: only the guide's "Do it for me" button, start to finish.
    progress("guide walk");
    for (const preset of PRESETS) {
      progress(`guide walk: ${preset.key}`);
      set($("preset"), preset.key);
      await idle();
      if (!document.querySelector('[data-guide="do"]')) {
        $("guide").querySelector("button").click(); // "Show the guide" if it was hidden
        await idle();
      }
      for (let n = 0; n < preset.demo.length; n++) {
        const doIt = document.querySelector('[data-guide="do"]');
        check(doIt, `${preset.key}: guide stopped at step ${n + 1}: ${$("guide").textContent}`);
        doIt.click();
        await idle();
        check($("guide").textContent.includes(preset.demo[n].after), `${preset.key}: guide step ${n + 1} not explained`);
      }
      check($("guide").textContent.includes("That's the whole path"), `${preset.key}: no finale`);
      check($("badge").textContent.startsWith("PASS"), `${preset.key}: guide run ${$("badge").textContent}`);
    }
    log.push("guide: every preset walked with Do it for me");

    progress("off-path");
    // Going off the path is detected.
    set($("preset"), "coffee");
    await idle();
    set($("actor"), "TECHNICIAN");
    await idle();
    document.querySelector('#events [data-event="INSERT_COIN"]').click();
    await idle();
    check($("guide").textContent.includes("left the guided path"), "off-path not detected");
    log.push("guide: off-path detected");

    for (const preset of PRESETS) {
      set($("preset"), preset.key);
      await idle();
      for (const step of preset.demo) {
        progress(`${preset.key}: ${step.event} as ${step.actor}`);
        for (const [name, status] of Object.entries(step.facts ?? {})) {
          set(document.querySelector(`[data-fact="${name}"]`), status);
        }
        set($("actor"), step.actor);
        await idle();
        const button = document.querySelector(`#events [data-event="${step.event}"]`);
        check(button, `${preset.key}: no button for ${step.event}`);
        button.click();
        await idle();
        const last = $("last").textContent;
        if (step.refused) check(last.includes(`Refused: ${step.refused}`), `${preset.key}: ${step.event} → ${last}`);
        else check(last.startsWith("Committed"), `${preset.key}: ${step.event} → ${last}`);
        check($("badge").textContent.startsWith("PASS"), `${preset.key}: badge ${$("badge").textContent}`);
      }
      progress(`${preset.key}: tamper and rewind`);
      const steps = Number($("scrub").max) + 1;

      // Tamper with step 1, see both the badge and the matrix turn, then undo.
      set($("scrub"), "1", "input");
      await idle();
      $("tamper").click();
      await idle();
      check($("badge").textContent.startsWith("HASH MISMATCH"), `${preset.key}: tamper not detected`);
      check(document.querySelector("#hashes tr.mismatch"), `${preset.key}: matrix shows no mismatch`);
      $("tamper").click();
      await idle();
      check($("badge").textContent.startsWith("PASS"), `${preset.key}: undo tamper`);

      // Rewind to step 1: history shrinks, still passes.
      $("rewind").click();
      await idle();
      check($("scrub").max === "1", `${preset.key}: rewind left ${$("scrub").max}`);
      check($("badge").textContent.startsWith("PASS · 2 steps"), `${preset.key}: after rewind ${$("badge").textContent}`);

      log.push(`${preset.key}: ${steps} steps, tamper caught, rewind ok`);
    }

    progress("approval: confirm");
    // The approval preset leaves its action waiting for a person.
    set($("preset"), "approval");
    await idle();
    for (const step of PRESETS.find((p) => p.key === "approval").demo) {
      for (const [name, status] of Object.entries(step.facts ?? {})) {
        set(document.querySelector(`[data-fact="${name}"]`), status);
      }
      set($("actor"), step.actor);
      await idle();
      document.querySelector(`#events [data-event="${step.event}"]`).click();
      await idle();
    }
    const confirm = document.querySelector("#outbox [data-confirm]");
    check(confirm, "approval: no effect awaiting confirmation");
    confirm.click();
    await idle();
    const action = [...document.querySelectorAll("#outbox li")].find((li) => li.textContent.includes("run_action"));
    check(action?.querySelector(".status.DISPATCHED"), "approval: confirm did not dispatch run_action");
    check(!document.querySelector("#outbox [data-confirm]"), "approval: still awaiting confirmation");
    log.push("approval: AWAIT_CONFIRMATION confirmed");

    progress("replay link");
    // The address bar is a replay link: open another preset, then come back through it.
    const link = location.hash;
    const final = $("final-hash").textContent;
    const steps = $("scrub").max;
    check(link.startsWith("#r="), `address is not a replay link: ${link}`);
    await navigate("#guardrail");
    check($("preset").value === "guardrail", "#guardrail did not open the preset");
    await navigate(link);
    check($("preset").value === "approval", "link did not reopen its preset");
    check($("scrub").max === steps, `link replayed ${$("scrub").max} steps, not ${steps}`);
    check($("final-hash").textContent === final, "link replayed to a different final resultHash");
    check($("badge").textContent.startsWith("PASS"), `link replay: ${$("badge").textContent}`);
    check($("guide").textContent.includes("shared run"), "shared run not announced");
    log.push(`replay link (${link.length} chars): same steps, same final resultHash`);

    await navigate("#r=not-a-real-link");
    check($("last").textContent.includes("could not be read"), "bad link not reported");
    check($("badge").textContent.startsWith("PASS"), "bad link left the page broken");
    log.push("bad replay link rejected cleanly");

    progress("pulse");
    // The loading pulse is decoration: it stops once the badge has a verdict, and under reduced motion.
    const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
    const pulses = rules.filter((r) => r.style?.animationName === "morse-pulse" || [...(r.cssRules ?? [])].some((c) => c.style?.animationName === "morse-pulse"));
    check(pulses.length > 0 && pulses.every((r) => r instanceof CSSMediaRule && r.conditionText.includes("prefers-reduced-motion: no-preference")), "the badge pulse is not limited to prefers-reduced-motion: no-preference");
    check(getComputedStyle($("badge")).animationName === "none", "the badge still pulses after its verdict");
    const probe = document.body.appendChild(Object.assign(document.createElement("div"), { className: "badge" }));
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const anim = getComputedStyle(probe).animationName;
    probe.remove();
    check(anim === (reduced ? "none" : "morse-pulse"), `loading badge animation ${anim} (reduced motion ${reduced})`);
    log.push(`loading pulse ${reduced ? "off (reduced motion)" : "on"}, off after the verdict`);

    progress("what if");
    // "What if the rules changed?": a lower cost limit, run on the seeded history.
    set($("whatif-limit"), "300", "input");
    set($("whatif-approver"), "HUMAN");
    $("whatif-run").click();
    await idle();
    const summary = document.querySelector("[data-whatif-summary]");
    check(summary?.dataset.whatifSummary === "177/23/0/0", `what-if counts: ${summary?.dataset.whatifSummary} (${$("whatif-status").textContent})`);
    check(document.querySelector("#whatif-steps tr.diverged"), "what-if: no first difference shown");
    const other = document.querySelectorAll("[data-case]")[1];
    other.click();
    await idle();
    check(document.querySelector("#whatif-case h3").textContent.startsWith(other.textContent), "what-if: clicking a case did not show it");
    check(!$("whatif-link").disabled, "what-if: link button disabled");
    const { encodeWhatIf } = await import("./link.js");
    await navigate(`#w=${await encodeWhatIf({ limit: 300, approver: "SUPERVISOR" })}`);
    check(document.querySelector("[data-whatif-summary]")?.dataset.whatifSummary === "154/23/23/0", "what-if link did not reproduce its result");
    log.push(`what if: ${$("whatif-status").textContent}`);

    progress("indexeddb anchors");
    log.push(await indexedDbAnchors());
    log.push(await indexedDbDecisions());

    await post({ ok: true, log, kernel: $("version").textContent });
  } catch (err) {
    await post({ ok: false, log, error: err.message });
  }
}

// IndexedDbStorage in a real browser: a database created by the v3 schema is upgraded
// to v4 (the anchors store), a case runs on it, an anchor issued here with WebCrypto is
// imported, survives a fresh connection, is exported, and verifies in the browser.
async function indexedDbAnchors() {
  const host = await import("@mowaos/host-browser");
  const verify = await import("@mowaos/verify");
  const { loadKernel } = await import("@mowaos/kernel");
  const kernel = await loadKernel();
  const name = `mowa-selftest-${Date.now()}`;

  // 1. The v3 schema, as an existing user's database has it: no anchors store.
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("sessions", { keyPath: "id" });
      db.createObjectStore("flows", { keyPath: "flowHash" });
      db.createObjectStore("idempotency", { keyPath: "dedupKey" });
      db.createObjectStore("audit_log", { keyPath: "transitionId" });
      db.createObjectStore("steps", { keyPath: "transitionId" }).createIndex("sessionId_version", ["sessionId", "version"], { unique: true });
      db.createObjectStore("outbox", { keyPath: "outboxId" }).createIndex("status_nextAttemptAt", ["status", "nextAttemptAt"], { unique: false });
    };
    req.onsuccess = () => (req.result.close(), resolve());
    req.onerror = () => reject(req.error);
  });

  // 2. Open it with the current code (v4), and run a case.
  const storage = new host.IndexedDbStorage(name);
  const h = new host.MowaBrowserHost(new host.WasmKernelBridge(kernel), { storage, requireSystemReferences: false });
  const flow = {
    id: "IDB_FLOW", version: "1", status: "ACTIVE", startNode: "OPEN", startActors: ["SYSTEM"], effectiveFrom: 0, declaredFacts: {},
    nodes: {
      OPEN: { id: "OPEN", type: "t", tier: "T1", transitions: { NEXT: { to: "DONE", allowedActors: ["SYSTEM"] } } },
      DONE: { id: "DONE", type: "t", tier: "T1", terminal: true },
    },
  };
  const { flowHash } = await h.installFlow(flow);
  const ev = (id, type, ts) => ({ id, type, source: "selftest", caseId: "C", timestamp: ts, idempotencyKey: id, actor: { type: "SYSTEM", id: "s" }, payload: {} });
  await h.startSession({ sessionId: "S_IDB", event: ev("e0", "INIT", 1), flowHash, ctx: { asOf: 1 } });
  const last = await h.advanceSession({ sessionId: "S_IDB", event: ev("e1", "NEXT", 2), ctx: { asOf: 2 } });

  // 3. Issue an anchor for the final step: a one-leaf tree, signed with a key made here.
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const origin = "selftest.mowa.invalid/log";
  const leaf = verify.leafBytes("S_IDB", 1, last.audit.resultHash);
  const checkpoint = { type: "mowa.anchor-checkpoint/1", origin, treeSize: 1, rootHash: verify.toHex(await verify.leafHash(leaf)), time: Date.now() };
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(verify.canon(checkpoint))));
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const trust = await verify.trustedKey(origin, b64(raw));
  const anchor = {
    type: "mowa.anchor/1", sessionId: "S_IDB", version: 1, resultHash: last.audit.resultHash, leafIndex: 0, inclusionPath: [],
    checkpoint, signatures: [{ keyId: trust.keyId, signature: b64(sig) }],
  };
  const first = await h.importAnchors([anchor]);
  check(first.imported === 1, `import: ${JSON.stringify(first)}`);
  const again = await h.importAnchors([anchor]);
  check(again.imported === 0 && again.unchanged === 1, `re-import: ${JSON.stringify(again)}`);

  // 4. A fresh connection reads it back; the export carries it; the browser verifier accepts it.
  const reopened = new host.IndexedDbStorage(name);
  check((await reopened.getAnchors("S_IDB")).length === 1, "anchor not read back through a fresh connection");
  const bundle = await new host.MowaBrowserHost(new host.WasmKernelBridge(kernel), { storage: reopened }).exportVerificationBundle(["S_IDB"]);
  check(bundle.anchors?.length === 1, "export has no anchors");
  const report = await verify.verifyBundle(bundle, { wasm: kernel, trust: [trust], requireAnchor: "final" });
  check(report.ok && report.anchors.verdict === "ANCHORED", `browser verify: ${JSON.stringify(report.anchors)}`);
  indexedDB.deleteDatabase(name);
  return "indexeddb: v3 database upgraded, anchor imported, exported and verified (ANCHORED)";
}

// IndexedDbStorage, since 0.10.0: a status change applies only from the status it was
// decided on (a confirm and a reject at once: exactly one applies), and a flow changed in
// storage is refused.
async function indexedDbDecisions() {
  const host = await import("@mowaos/host-browser");
  const { loadKernel } = await import("@mowaos/kernel");
  const kernel = await loadKernel();
  const name = `mowa-selftest-cas-${Date.now()}`;
  const storage = new host.IndexedDbStorage(name);
  const outbox = new host.OutboxDispatcher(storage);
  outbox.registerHandler("SEND", async () => "AWAIT_CONFIRMATION");
  const h = new host.MowaBrowserHost(new host.WasmKernelBridge(kernel), { storage, outboxDispatcher: outbox, requireSystemReferences: false });
  const flow = {
    id: "IDB_CAS", version: "1", status: "ACTIVE", startNode: "OPEN", startActors: ["SYSTEM"], effectiveFrom: 0, declaredFacts: {},
    nodes: {
      OPEN: { id: "OPEN", type: "t", tier: "T1", transitions: { NEXT: { to: "DONE", allowedActors: ["SYSTEM"] } } },
      DONE: { id: "DONE", type: "t", tier: "T1", terminal: true, onEnter: [{ kind: "SEND" }] },
    },
  };
  const { flowHash } = await h.installFlow(flow);
  const ev = (id, type, ts) => ({ id, type, source: "selftest", caseId: "C", timestamp: ts, idempotencyKey: id, actor: { type: "SYSTEM", id: "s" }, payload: {} });
  await h.startSession({ sessionId: "S_CAS", event: ev("e0", "INIT", 1), flowHash, ctx: { asOf: 1 } });
  const done = await h.advanceSession({ sessionId: "S_CAS", event: ev("e1", "NEXT", 2), ctx: { asOf: 2 } });
  await outbox.idle();
  await outbox.dispatchPending();
  const effectId = done.outbox[0].id;
  check((await storage.getOutbox(effectId)).status === "AWAIT_CONFIRMATION", "the effect waits for a person");

  check((await storage.updateOutboxStatus(effectId, "REJECTED", {}, "PENDING")) === false, "a compare-and-set from the wrong status is refused");
  check((await storage.getOutbox(effectId)).status === "AWAIT_CONFIRMATION", "and writes nothing");
  const results = await Promise.allSettled([outbox.confirmEffect(effectId), outbox.rejectEffect(effectId, "no")]);
  const won = results.filter((r) => r.status === "fulfilled").length;
  check(won === 1, `exactly one decision applies (${won})`);
  const final = (await storage.getOutbox(effectId)).status;
  check(final === (results[0].status === "fulfilled" ? "DISPATCHED" : "REJECTED"), `the stored status is the winner's (${final})`);
  const exported = await h.exportVerificationBundle(["S_CAS"]);
  check(
    exported.effectStatuses?.length === 1 && exported.effectStatuses[0].status === final && exported.effectStatuses[0].awaitedConfirmation === true,
    `effectStatuses did not record awaitedConfirmation (${JSON.stringify(exported.effectStatuses)})`
  );

  const swapped = { ...flow, startActors: ["SYSTEM", "AI"] };
  await storage.saveFlow(flowHash, swapped);
  const fresh = new host.MowaBrowserHost(new host.WasmKernelBridge(kernel), { storage, requireSystemReferences: false });
  let refused = false;
  try {
    await fresh.startSession({ sessionId: "S_SWAP", event: ev("e2", "INIT", 3), flowHash, ctx: { asOf: 3 } });
  } catch (err) {
    refused = err instanceof host.FlowHashMismatchError;
  }
  check(refused, "a flow changed in storage is refused");
  indexedDB.deleteDatabase(name);
  return "indexeddb: one decision per effect state; a flow changed in storage is refused";
}

// Changing the hash fires hashchange, which queues the page's work; wait for both.
async function navigate(hash) {
  const changed = new Promise((r) => window.addEventListener("hashchange", r, { once: true }));
  location.hash = hash;
  await changed;
  await idle();
}

function post(body) {
  return fetch("/result", { method: "POST", body: JSON.stringify(body) });
}
