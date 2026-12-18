// Migration steps for the verifier's tests: a corpus recorded through the real browser
// host on the made-up agent tool-call flow, then cases moved to a new flow version by
// the kernel's own migrate, approved by a person or by an operator's signed batch.
// The host has no migration call yet, so the steps are built here from migrateJson.
import { createHash, createPrivateKey, sign } from "node:crypto";

import { MemoryStorage, MowaBrowserHost, WasmKernelBridge } from "../../host-browser/dist/index.js";
import {
  canon,
  flowHashOf,
  inclusionPath,
  mappingHashOf,
  migrationBatchMessage,
  migrationLeafBytes,
  migrationSignatureMessage,
  toHex,
  treeRoot,
} from "../dist/index.js";
import { ai, baseFlow, facts, human } from "./cost-flow.fixture.mjs";

export const clone = (x) => JSON.parse(JSON.stringify(x));
const pkcs8 = (seed) =>
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const rawPub = (priv) => Buffer.from(priv.export({ format: "jwk" }).x, "base64url");
/** A test key from a label: never use these outside tests. */
export function testKey(label) {
  const priv = pkcs8(createHash("sha256").update(`${label}, test only`).digest());
  return {
    priv,
    publicKey: rawPub(priv).toString("base64"),
    keyId: createHash("sha256").update(rawPub(priv)).digest("hex"),
    sign: (message) => sign(null, message, priv).toString("base64"),
  };
}
export const OPS = testKey("operator ops");
export const ALICE = testKey("person alice");
export const OPERATOR_ID = "operator:ops";

export const baseFlowHash = flowHashOf(baseFlow);

/** The new flow version: the same workflow, the cost limit at 300. */
export const newFlow = (() => {
  const f = clone(baseFlow);
  f.version = "2";
  f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards[1].value = 300;
  return f;
})();

export const mappingFor = (fromFormat, toFormat) => ({
  type: "mowa.migration-mapping/1-draft",
  from: { flowHash: flowHashOf(baseFlow), format: fromFormat },
  to: { flowHash: flowHashOf(newFlow), format: toFormat },
  states: { waiting: "waiting", proposed: "proposed", auto_approved: "auto_approved", executed: "executed" },
});

/** Cases m1 (waiting), m2 (waiting), m3 (proposed), m4 (auto_approved), recorded on `kernel`. */
export async function recordCorpus(kernel) {
  const host = new MowaBrowserHost(new WasmKernelBridge(kernel), { storage: new MemoryStorage() });
  const { flowHash } = await host.installFlow(baseFlow);
  let t = 1_000;
  const step = async (sessionId, n, type, actor, f) => {
    t += 1_000;
    const event = { id: `${sessionId}-e${n}`, type, source: "test", caseId: `case-${sessionId}`, timestamp: t, idempotencyKey: `${sessionId}-k${n}`, actor, payload: {} };
    if (n === 0) await host.startSession({ sessionId, event, flowHash, ctx: { asOf: t } });
    else await host.advanceSession({ sessionId, event, facts: f ?? { facts: {} }, ctx: { asOf: t } });
  };
  await step("m1", 0, "CASE_STARTED", ai);
  await step("m1", 1, "PROPOSE_TOOL_CALL", ai, facts(700));
  await step("m1", 2, "APPROVE_CALL", human);
  await step("m1", 3, "REPORT_RESULT", ai);
  await step("m2", 0, "CASE_STARTED", ai);
  await step("m3", 0, "CASE_STARTED", ai);
  await step("m3", 1, "PROPOSE_TOOL_CALL", ai, facts(900));
  await step("m4", 0, "CASE_STARTED", ai);
  await step("m4", 1, "PROPOSE_TOOL_CALL", ai, facts(100));
  return host.exportVerificationBundle(["m1", "m2", "m3", "m4"]);
}

const last = (entry) => entry.steps[entry.steps.length - 1].commit;

/**
 * Move `sessionIds` of `bundle` to the new flow with the kernel's migrate. `approve`
 * returns the step's contextRefs for one case, given what it signs over.
 */
export function migrate(bundle, kernel, sessionIds, { actor, mapping, approve = () => ({}), asOf = 100_000 }) {
  const out = clone(bundle);
  const mappingHash = mappingHashOf(mapping);
  out.flows[flowHashOf(newFlow)] = newFlow;
  out.mappings = { ...(out.mappings ?? {}), [mappingHash]: mapping };
  for (const sessionId of sessionIds) {
    const entry = out.sessions.find((s) => s.sessionId === sessionId);
    const prev = last(entry);
    const event = {
      id: `${sessionId}-migrate`,
      type: "mowa.migrate",
      source: "test",
      caseId: prev.newSession.caseId,
      timestamp: asOf,
      idempotencyKey: `${sessionId}-migrate`,
      actor,
      payload: {},
    };
    const contextRefs = approve({ sessionId, event, mappingHash, prevResultHash: prev.audit.resultHash });
    const ctx = { asOf, contextRefs };
    const res = JSON.parse(
      kernel.migrateJson(JSON.stringify({ session: prev.newSession, event, oldFlow: baseFlow, newFlow, mapping, ctx }))
    );
    if (res.status !== "OK") throw new Error(`migrate ${sessionId}: ${JSON.stringify(res)}`);
    entry.steps.push({ call: "migrate", event, ctx, commit: res.commit });
  }
  return out;
}

/** A person's approval: alice signs mowa.migration-signature/1. */
export const personApproval = (key = ALICE) => (m) => ({
  "mowa.personKey": key.keyId,
  "mowa.personSig": key.sign(migrationSignatureMessage(m)),
});

/**
 * An operator batch over the cases (sessionId and result hash of the latest step, in
 * order), signed by `key`. Returns the batch entry, its hash, and each case's reference.
 */
export async function buildBatch(cases, { mappingHash, fromFormat, toFormat, operatorId = OPERATOR_ID, key = OPS, notAfter, extra = {} }) {
  const leaves = cases.map((c) => migrationLeafBytes(c.sessionId, c.prevResultHash));
  const batch = {
    type: "mowa.migration-batch/1",
    operatorId,
    mappingHash,
    fromFormat,
    toFormat,
    root: toHex(await treeRoot(leaves)),
    size: cases.length,
    ...(notAfter === undefined ? {} : { notAfter }),
    ...extra,
  };
  const hash = createHash("sha256").update(canon(batch)).digest("hex");
  const refs = {};
  for (const [i, c] of cases.entries()) {
    const path = (await inclusionPath(i, leaves)).map(toHex).join(".");
    refs[c.sessionId] = `batch=${hash};leaf=${i};path=${path}`;
  }
  return { hash, entry: { batch, keyId: key.keyId, sig: key.sign(migrationBatchMessage(batch)) }, refs };
}

/** The cases' current result hashes, for a batch. */
export const casesOf = (bundle, sessionIds) =>
  sessionIds.map((sessionId) => ({ sessionId, prevResultHash: last(bundle.sessions.find((s) => s.sessionId === sessionId)).audit.resultHash }));
