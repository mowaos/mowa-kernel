// Checks docs/hashing-spec.md against docs/vectors/*.json in two ways:
//  1. Independent: recompute every hash from the spec's rules with @mowaos/verify's
//     spec hasher (no kernel code, through spec-lib.mjs) and compare with the outputs.
//  2. Regression: run the built kernel on the recorded inputs. Within a record format
//     every release must reproduce the whole commit, apart from kernelVersion.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { check, expectedHashes, expectedStateEnteredAt, resultHashOf, vectorsDir } from "./spec-lib.mjs";

const require = createRequire(import.meta.url);
const vector = JSON.parse(readFileSync(new URL("basic-approval.json", vectorsDir), "utf8"));

const { inputs, outputs } = vector;

test("spec: start hashes recompute without the kernel", () => {
  const s = inputs.start;
  check(outputs.start, expectedHashes("start", s.sessionId, null, s.event, { facts: {} }, s.ctx, inputs.flow));
  assert.equal(resultHashOf(outputs.start), outputs.start.audit.resultHash, "resultHash");
  assert.equal(outputs.start.audit.prevResultHash, null, "genesis has no predecessor");
});

test("spec: advance hashes recompute without the kernel", () => {
  const a = inputs.advance;
  const sessionId = inputs.start.sessionId;
  check(outputs.advance, expectedHashes("advance", sessionId, 0, a.event, a.facts, a.ctx, inputs.flow));
  assert.equal(resultHashOf(outputs.advance), outputs.advance.audit.resultHash, "resultHash");
  assert.equal(outputs.advance.audit.prevResultHash, outputs.start.audit.resultHash, "hash chain link");
});

test("spec: stateEnteredAt follows the rule of kernel-spec.md, section 4", { skip: vector.format === "mowa.record/1-draft.1" }, () => {
  const { start, advance } = outputs;
  assert.equal(start.newSession.stateEnteredAt, expectedStateEnteredAt(null, start.newSession.state, inputs.start.ctx.asOf));
  assert.equal(advance.newSession.stateEnteredAt, expectedStateEnteredAt(start.newSession, advance.newSession.state, inputs.advance.ctx.asOf));
});

test("regression: the built kernel reproduces the vector's commits exactly", () => {
  const pkgDir = process.env.MOWA_WASM_PKG ?? new URL("../pkg/", import.meta.url).pathname;
  const kernel = require(`${pkgDir}/mowa_wasm.js`);
  const call = (fn, req) => JSON.parse(fn(JSON.stringify(req)));
  const s = call(kernel.startJson, { ...inputs.start, flow: inputs.flow });
  assert.equal(s.status, "OK");
  const a = call(kernel.advanceJson, { ...inputs.advance, session: s.commit.newSession, flow: inputs.flow });
  assert.equal(a.status, "OK");
  for (const [got, want] of [[s.commit, outputs.start], [a.commit, outputs.advance]]) {
    for (const k of ["flowHash", "factsHash", "decisionHash", "transitionId", "toState"]) {
      assert.equal(got.audit[k], want.audit[k], k);
    }
    assert.equal(got.dedupKey, want.dedupKey, "dedupKey");
    assert.deepEqual(got.outbox, want.outbox, "outbox");
    assert.equal(resultHashOf(got), got.audit.resultHash, "resultHash is self-consistent");
    // kernelVersion is outside every hash (hashing-spec.md, 9.2), and the vector leaves it out.
    assert.equal(got.kernelVersion, kernel.kernelVersion(), "commit.kernelVersion");
    const { kernelVersion: _, ...rest } = got;
    assert.deepEqual(rest, want, "whole commit");
  }
});

test("the vector is for this kernel's record format", () => {
  const pkgDir = process.env.MOWA_WASM_PKG ?? new URL("../pkg/", import.meta.url).pathname;
  const kernel = require(`${pkgDir}/mowa_wasm.js`);
  assert.equal(vector.format, kernel.recordFormat(), "a new record format adds a new vector set");
  assert.equal(outputs.start.audit.format, vector.format);
  assert.equal(outputs.advance.newSession.format, vector.format);
});
