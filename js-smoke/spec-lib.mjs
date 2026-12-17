// Shared by the spec and conformance tests. The hashing comes from the one independent
// implementation of docs/hashing-spec.md: @mowaos/verify's spec hasher
// (packages/verify/src/spec-hash.ts), plain TypeScript that shares no code with the
// kernel. So the vectors test the hasher the verifier ships. Until 0.14.1 this file kept
// a copy of its own, and the two drifted (the asof_compare offsetMs default).
// Build it first: `npm run build:spec-hasher` (test:wasm and test:reference do).
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const specHash = new URL("../packages/verify/dist/spec-hash.js", import.meta.url);
if (!existsSync(fileURLToPath(specHash))) {
  throw new Error("packages/verify/dist/spec-hash.js is missing: run `npm run build:spec-hasher` first.");
}
const { sha256Hex, flowContent, expectedHashes, effectIdOf, resultHashOf } = await import(specHash.href);

export { flowContent, expectedHashes, resultHashOf };
export const H = sha256Hex;

// The identifier rule (flow-spec.md, section 2; kernel-spec.md, section 2.1).
export const IDENTIFIER = /^[A-Za-z0-9._:\-]{1,128}$/;

// The vector set to run: docs/vectors (the current format) by default, or another
// format's set, e.g. docs/vectors/draft.1 under that format's reference kernel.
export const vectorsDir = process.env.MOWA_VECTORS_DIR
  ? pathToFileURL(resolve(process.env.MOWA_VECTORS_DIR) + "/")
  : new URL("../docs/vectors/", import.meta.url);

// stateEnteredAt after a step (kernel-spec.md, sections 3 and 4): asOf on start and on
// a change of state, unchanged when the session stays where it was.
export function expectedStateEnteredAt(prevSession, newState, asOf) {
  if (prevSession === null) return asOf;
  return newState === prevSession.state ? prevSession.stateEnteredAt : asOf;
}

export function check(commit, expected) {
  assert.equal(commit.audit.format, commit.newSession.format, "audit format equals session format");
  assert.ok(!("kernelVersion" in commit.audit), "kernelVersion is outside the audit record");
  assert.equal(commit.audit.flowHash, expected.flowHash, "flowHash");
  assert.equal(commit.audit.factsHash, expected.factsHash, "factsHash");
  assert.equal(commit.audit.decisionHash, expected.decisionHash, "decisionHash");
  assert.equal(commit.audit.transitionId, expected.transitionId, "transitionId");
  assert.equal(commit.dedupKey, expected.dedupKey, "dedupKey");
  commit.outbox.forEach((effect, i) => {
    assert.equal(effect.id, effectIdOf(expected.transitionId, i), "effectId");
  });
}
