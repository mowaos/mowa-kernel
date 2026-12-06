// The patch rule (hashing-spec.md, section 9.2): within a record format, every release
// decides as the format's reference kernel (its first release) does. Checked three ways:
//  1. every recorded corpus bundle (docs/vectors/corpus) verifies with this build;
//  2. it also verifies under the reference kernel of its format;
//  3. the corpus scenario recorded now, with this build, is the same record as the one
//     the reference kernel makes, apart from kernelVersion, and verifies under it.
// The reference kernels come from `node scripts/reference-kernels.mjs` (target/reference/).
// Where one is missing the reference checks are skipped, unless MOWA_REQUIRE_REFERENCE=1,
// as in CI.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { verifyBundle } from "../dist/index.js";
import { recordScenario } from "./corpus-scenario.mjs";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const corpusDir = join(root, "docs/vectors/corpus");
const pins = JSON.parse(readFileSync(join(root, "docs/vectors/reference-kernels.json"), "utf8")).formats;
const current = require(join(root, "pkg/mowa_wasm.js"));

function reference(format) {
  const pin = pins.find((p) => p.format === format);
  assert.ok(pin, `no reference kernel pinned for ${format}`);
  const dir = join(root, "target/reference", pin.release);
  if (!existsSync(join(dir, "mowa_wasm.js"))) {
    if (process.env.MOWA_REQUIRE_REFERENCE === "1") assert.fail(`reference kernel ${pin.release} missing: run node scripts/reference-kernels.mjs`);
    return null;
  }
  return { pin, kernel: require(join(dir, "mowa_wasm.js")) };
}

/** A bundle with every kernelVersion removed: the part a release within a format must not change. */
function withoutVersions(bundle) {
  return JSON.parse(JSON.stringify(bundle, (k, v) => (k === "kernelVersion" ? undefined : v)));
}

async function assertVerifies(bundle, wasm, label) {
  const report = await verifyBundle(bundle, { wasm });
  assert.equal(report.integrityOk, true, `${label}: ${JSON.stringify(report.errors)}`);
  assert.equal(report.references.verdict, "OK", `${label}: ${JSON.stringify(report.references)}`);
}

describe("corpus: every release within a format decides as the reference kernel", () => {
  const files = readdirSync(corpusDir).filter((f) => f.endsWith(".json")).sort();

  it("the corpus is not empty, and every bundle is in a pinned format", () => {
    assert.ok(files.length > 0);
    for (const f of files) {
      const bundle = JSON.parse(readFileSync(join(corpusDir, f), "utf8"));
      for (const s of bundle.sessions) for (const step of s.steps) assert.ok(pins.some((p) => p.format === step.commit.audit.format), `${f}: ${step.commit.audit.format}`);
    }
  });

  for (const f of files) {
    it(`${f} verifies with this build and under its reference kernel`, async (t) => {
      const bundle = JSON.parse(readFileSync(join(corpusDir, f), "utf8"));
      await assertVerifies(bundle, current, `${f}, this build`);
      const ref = reference(bundle.sessions[0].steps[0].commit.audit.format);
      if (!ref) return t.skip("reference kernel not prepared");
      await assertVerifies(bundle, ref.kernel, `${f}, reference ${ref.pin.release}`);
    });
  }

  it("this build records the scenario exactly as the reference kernel does, apart from kernelVersion", async (t) => {
    // A new format has no reference until its first release is published and pinned.
    if (!pins.some((p) => p.format === current.recordFormat())) return t.skip(`${current.recordFormat()} has no published reference kernel yet`);
    const ref = reference(current.recordFormat());
    if (!ref) return t.skip("reference kernel not prepared");
    const mine = await recordScenario(current);
    const theirs = await recordScenario(ref.kernel);
    assert.deepEqual(withoutVersions(mine), withoutVersions(theirs));
    await assertVerifies(mine, ref.kernel, `this build's record, reference ${ref.pin.release}`);
  });

  it("an edited corpus bundle fails, so the replay is not vacuous", async () => {
    const bundle = JSON.parse(readFileSync(join(corpusDir, files[0]), "utf8"));
    bundle.sessions[0].steps[1].facts.facts["doc:invoice"] = "VERIFIED";
    const report = await verifyBundle(bundle, { wasm: current });
    assert.equal(report.integrityOk, false);
  });
});
