// Runs docs/vectors/kernel-conformance.json and docs/vectors/flow-validation.json
// against the built kernel. For every successful step it also recomputes all hashes
// with @mowaos/verify's spec hasher (through spec-lib.mjs), and it checks that
// docs/schemas/flow.schema.json accepts exactly the flows the kernel can parse.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { H, IDENTIFIER, check, expectedHashes, expectedStateEnteredAt, flowContent, resultHashOf, vectorsDir } from "./spec-lib.mjs";

const require = createRequire(import.meta.url);
const pkgDir = process.env.MOWA_WASM_PKG ?? new URL("../pkg/", import.meta.url).pathname;
const kernel = require(`${pkgDir}/mowa_wasm.js`);
const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const readVector = (name) => JSON.parse(readFileSync(new URL(name, vectorsDir), "utf8"));
const conformance = readVector("kernel-conformance.json");
const validation = readVector("flow-validation.json");
const schema = read("../docs/schemas/flow.schema.json");
const call = (fn, req) => JSON.parse(fn(JSON.stringify(req)));

// JSON merge patch (RFC 7386).
function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return structuredClone(patch);
  const out = target !== null && typeof target === "object" && !Array.isArray(target) ? structuredClone(target) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

// Minimal JSON Schema validator for the keywords flow.schema.json uses:
// type, enum, const, minimum, maximum, required, properties, additionalProperties,
// items, oneOf, $ref.
function typeOf(x) {
  if (x === null) return "null";
  if (Array.isArray(x)) return "array";
  if (typeof x === "number") return Number.isInteger(x) ? "integer" : "number";
  return typeof x;
}
function valid(s, x, root = schema) {
  if (s.$ref) return valid(s.$ref.split("/").slice(1).reduce((o, k) => o[k], root), x, root);
  if (s.oneOf && s.oneOf.filter((sub) => valid(sub, x, root)).length !== 1) return false;
  if (s.type) {
    const types = [].concat(s.type);
    const t = typeOf(x);
    if (!types.includes(t) && !(t === "integer" && types.includes("number"))) return false;
  }
  if (s.enum && !s.enum.includes(x)) return false;
  if (typeof x === "number" && "minimum" in s && x < s.minimum) return false;
  if (typeof x === "number" && "maximum" in s && x > s.maximum) return false;
  if ("const" in s && s.const !== x) return false;
  if (typeOf(x) === "object") {
    for (const r of s.required ?? []) if (!(r in x)) return false;
    for (const [k, v] of Object.entries(x)) {
      if (s.properties && k in s.properties) {
        if (!valid(s.properties[k], v, root)) return false;
      } else if (s.additionalProperties === false) {
        return false;
      } else if (typeof s.additionalProperties === "object" && !valid(s.additionalProperties, v, root)) {
        return false;
      }
    }
  }
  if (typeOf(x) === "array" && s.items) {
    for (const item of x) if (!valid(s.items, item, root)) return false;
  }
  return true;
}

// ---- Kernel conformance ---------------------------------------------------------

test("kernel: the vectors are for this kernel's record format", () => {
  assert.equal(conformance.format, kernel.recordFormat());
});

// The event fields the identifier rule covers, in the order the interface checks them.
const eventIdentifiers = (e) => [["type", e.type], ["actor.type", e.actor?.type], ["actor.id", e.actor?.id]];

function checkBadRequest(label, out, expect) {
  for (const k of ["reason", "field", "value"]) if (k in expect) assert.deepEqual(out[k], expect[k], `${label} ${k}`);
  if (expect.reason === "BAD_IDENTIFIER") {
    // Independently: the reported field is the first that breaks the rule.
    assert.ok(!IDENTIFIER.test(out.value), `${label} value breaks the rule`);
  }
}

// A migrate step's mapping (the vectors' description): the two flows' hashes, then the
// step's own fields merged over them; or the step's whole `mappingRaw`.
function mappingFor(step, oldFlow, newFlow) {
  if (step.mappingRaw) return step.mappingRaw;
  return mergePatch(
    { type: "mowa.migration-mapping/1-draft", from: { flowHash: H(flowContent(oldFlow)) }, to: { flowHash: H(flowContent(newFlow)) } },
    step.mapping ?? {}
  );
}

for (const c of conformance.cases) {
  test(`kernel: ${c.name}`, () => {
    let session = null;
    let caseFlow = conformance.flow; // the flow the case is on; a migrate moves it
    const results = [];
    c.steps.forEach((step, i) => {
      const label = `${c.name} [step ${i}]`;
      const flow = mergePatch(caseFlow, step.flowPatch ?? {});
      const newFlow = step.call === "migrate" ? mergePatch(mergePatch(conformance.flow, conformance.migrationFlowPatch ?? {}), step.newFlowPatch ?? {}) : null;
      const mapping = step.call === "migrate" ? mappingFor(step, flow, newFlow) : null;
      const event = { ...conformance.eventDefaults, ...(step.event ?? {}) };
      const ctx = { ...conformance.ctxDefaults, ...(step.ctx ?? {}) };
      const facts = step.facts ?? { facts: {} };
      const expect = step.expect ?? {};

      if (step.call === "dedupKey") {
        const out = call(kernel.dedupKeyJson, { op: step.op, sessionId: step.sessionId, event });
        assert.equal(out.status, expect.status ?? "OK", label);
        if (out.status === "BAD_REQUEST") {
          checkBadRequest(label, out, expect);
          results.push(out);
          return;
        }
        const op = step.op.toLowerCase();
        assert.equal(out.dedupKey, H({ op, sessionId: step.sessionId, caseId: event.caseId, idempotencyKey: event.idempotencyKey }), `${label} dedupKey formula`);
        const intent = H({ actor: event.actor, caseId: event.caseId, effectiveAt: event.effectiveAt ?? null, payload: event.payload ?? {}, source: event.source, type: event.type });
        assert.equal(out.intentHash, intent, `${label} intentHash formula`);
        if ("dedupKeyEqualsStep" in expect) assert.equal(out.dedupKey, results[expect.dedupKeyEqualsStep].dedupKey, label);
        if ("dedupKeyDiffersFromStep" in expect) assert.notEqual(out.dedupKey, results[expect.dedupKeyDiffersFromStep].dedupKey, label);
        if ("intentHashEqualsStep" in expect) assert.equal(out.intentHash, results[expect.intentHashEqualsStep].intentHash, label);
        if ("intentHashDiffersFromStep" in expect) assert.notEqual(out.intentHash, results[expect.intentHashDiffersFromStep].intentHash, label);
        results.push(out);
        return;
      }

      const prev = step.call === "start" ? null : mergePatch(session, step.sessionPatch ?? {});
      const out =
        step.call === "start"
          ? call(kernel.startJson, { sessionId: step.sessionId, event, flow, ctx })
          : step.call === "migrate"
            ? call(kernel.migrateJson, { session: prev, event, oldFlow: flow, newFlow, mapping, ctx })
            : call(kernel.advanceJson, { session: prev, event, flow, facts, ctx });
      results.push(out.commit?.audit ?? out);
      assert.equal(out.status, expect.status, `${label} status: ${JSON.stringify(out.error ?? out.reason ?? "")}`);

      if (out.status === "KERNEL_ERROR") {
        assert.equal(out.error.code, expect.code, `${label} error code`);
        for (const [k, v] of Object.entries(expect.error ?? {})) assert.deepEqual(out.error[k], v, `${label} error.${k}`);
        return;
      }
      if (out.status === "BAD_REQUEST") {
        checkBadRequest(label, out, expect);
        return;
      }
      for (const [field, value] of eventIdentifiers(event)) assert.match(value, IDENTIFIER, `${label} ${field}`);

      const commit = out.commit;
      assert.equal(commit.newSession.state, expect.state, `${label} state`);
      assert.equal(commit.newSession.version, expect.version, `${label} version`);
      if ("fromState" in expect) assert.equal(commit.audit.fromState, expect.fromState, `${label} fromState`);
      if ("guardFailed" in expect) assert.equal(commit.audit.guardFailed, expect.guardFailed, `${label} guardFailed`);
      if ("stateEnteredAt" in expect) assert.equal(commit.newSession.stateEnteredAt, expect.stateEnteredAt, `${label} stateEnteredAt`);
      if (conformance.format !== "mowa.record/1-draft.1") {
        // Independently: the rule of kernel-spec.md, section 4; a migration keeps it (rule 5).
        const want = step.call === "migrate" ? prev.stateEnteredAt : expectedStateEnteredAt(prev, commit.newSession.state, ctx.asOf);
        assert.equal(commit.newSession.stateEnteredAt, want, `${label} stateEnteredAt rule`);
      }
      if ("fromFlowHash" in commit.audit || conformance.format === "mowa.record/1-draft.3") {
        // Independently: what only a migration records (hashing-spec.md, section 4.8).
        const migrated = step.call === "migrate";
        assert.equal(commit.audit.fromFlowHash, migrated ? H(flowContent(flow)) : null, `${label} fromFlowHash`);
        assert.equal(commit.audit.mappingHash, migrated ? H(mapping) : null, `${label} mappingHash`);
        if (migrated) {
          assert.deepEqual(commit.outbox, [], `${label} a migration sends no effects`);
          assert.equal(commit.audit.resolvedKey, null, `${label} resolvedKey`);
          assert.equal(commit.audit.guardFailed, false, `${label} guardFailed`);
          assert.deepEqual(commit.newSession.variables, prev.variables, `${label} variables kept`);
        }
      }
      if ("outbox" in expect) assert.deepEqual(commit.outbox.map((e) => e.kind), expect.outbox, `${label} outbox kinds`);
      if ("transitionIdDiffersFromStep" in expect) {
        assert.notEqual(commit.audit.transitionId, results[expect.transitionIdDiffersFromStep].transitionId, `${label} transitionId`);
      }

      // Independent recomputation of every hash and of the chain link.
      const op = step.call;
      const sessionId = step.call === "start" ? step.sessionId : session.id;
      const fromVersion = step.call === "start" ? null : session.version;
      const decidedBy = step.call === "migrate" ? newFlow : flow;
      check(commit, expectedHashes(op, sessionId, fromVersion, event, step.call === "advance" ? facts : { facts: {} }, ctx, decidedBy));
      assert.equal(resultHashOf(commit), commit.audit.resultHash, `${label} resultHash`);
      assert.equal(commit.newSession.lastResultHash, commit.audit.resultHash, `${label} lastResultHash`);
      assert.equal(commit.audit.prevResultHash, step.call === "start" ? null : prev.lastResultHash, `${label} prevResultHash`);
      assert.equal(commit.expectedSessionVersion, fromVersion, `${label} expectedSessionVersion`);
      assert.equal(commit.audit.format, conformance.format, `${label} format`);
      assert.equal(commit.kernelVersion, kernel.kernelVersion(), `${label} kernelVersion`);
      session = commit.newSession;
      if (step.call === "migrate") caseFlow = newFlow;
    });
  });
}

// ---- Flow validation and schema parity --------------------------------------------

const baseHash = H(flowContent(validation.flow));

for (const c of validation.cases) {
  test(`flow: ${c.name}`, () => {
    const flow = mergePatch(validation.flow, c.patch);
    const out = call(kernel.loadFlowJson, flow);
    assert.equal(out.status, c.expect.status, `${c.name}: ${JSON.stringify(out.errors ?? out.reason ?? "")}`);
    if (out.status === "FLOW_INVALID") {
      assert.deepEqual(out.errors.map((e) => e.code).sort(), c.expect.codes, c.name);
    }
    if (out.status === "OK") {
      assert.equal(out.flowHash, H(flowContent(flow)), `${c.name}: flowHash formula`);
      if ("sameHashAsBase" in c.expect) assert.equal(out.flowHash === baseHash, c.expect.sameHashAsBase, c.name);
      if ("flowHash" in c.expect) assert.equal(out.flowHash, c.expect.flowHash, `${c.name}: flowHash`);
    }
    assert.equal(valid(schema, flow), out.status !== "BAD_REQUEST", `${c.name}: schema must accept exactly what the kernel parses`);
  });
}

test("docs: the README example flow is valid", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const block = readme.split("## A flow, briefly")[1].split("```json")[1].split("```")[0];
  const flow = JSON.parse(block);
  assert.equal(call(kernel.loadFlowJson, flow).status, "OK");
  assert.ok(valid(schema, flow));
});

test("docs: the flow-spec overview example is valid", () => {
  const spec = readFileSync(new URL("../docs/flow-spec.md", import.meta.url), "utf8");
  const flow = JSON.parse(spec.split("## 1. Overview")[1].split("```json")[1].split("```")[0]);
  assert.equal(call(kernel.loadFlowJson, flow).status, "OK");
  assert.ok(valid(schema, flow));
});

test("docs: the flow-spec AI approval pattern is the flow the conformance cases test", () => {
  const spec = readFileSync(new URL("../docs/flow-spec.md", import.meta.url), "utf8");
  const nodes = JSON.parse(spec.split("### 12.1")[1].split("```json")[1].split("```")[0]);
  for (const [key, node] of Object.entries(nodes)) {
    const tested = conformance.flow.nodes[key];
    assert.ok(tested, `node ${key} exists in the conformance flow`);
    const { transitions = {}, ...rest } = node;
    const { transitions: testedTransitions = {}, ...testedRest } = tested;
    assert.deepEqual(rest, testedRest, `node ${key}`);
    for (const [event, t] of Object.entries(transitions)) assert.deepEqual(t, testedTransitions[event], `${key}.${event}`);
  }
});

test("schema: the conformance flow and the hashing example flow match the schema", () => {
  assert.ok(valid(schema, conformance.flow));
  assert.ok(valid(schema, readVector("basic-approval.json").inputs.flow));
});
