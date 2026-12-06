// @mowaos/host-browser on MemoryStorage. The suite itself is the published
// @mowaos/host-browser/conformance (conformance/host-suite.mjs), shared with every other
// storage adapter (@mowaos/mcp runs it on SqliteStorage).
import { createRequire } from "node:module";

import * as lib from "../dist/index.js";
import { hostSuite } from "../conformance/host-suite.mjs";

const require = createRequire(import.meta.url);

hostSuite("MemoryStorage", {
  lib,
  wasmPkg: require("../../../pkg/mowa_wasm.js"),
  makeStorage: () => new lib.MemoryStorage(),
  clearSteps: (storage) => storage.steps.clear(),
});

// The reserved-name grammar is also in @mowaos/verify; both run the same vector.
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("docs/vectors/context-refs.json grammar", () => {
  const v = JSON.parse(readFileSync(new URL("../../../docs/vectors/context-refs.json", import.meta.url), "utf8"));
  for (const c of v.grammar) {
    it(`${c.valid ? "accepts" : "refuses"} ${c.name} = ${JSON.stringify(c.value)}`, () => {
      assert.equal(lib.contextRefProblem(c.name, c.value) === null, c.valid);
    });
  }
});
