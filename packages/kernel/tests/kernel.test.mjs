import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repo = resolve(pkgRoot, "..", "..");
const wasmFile = resolve(pkgRoot, "wasm", "mowa_wasm_bg.wasm");
const defaultVectors = JSON.parse(readFileSync(resolve(repo, "docs/vectors/basic-approval.json"), "utf8"));
const vectors = defaultVectors;
const rootVersion = JSON.parse(readFileSync(resolve(repo, "package.json"), "utf8")).version;

// Run the published example (docs/vectors/basic-approval.json) on a kernel and
// compare every byte of output with the recorded commits.
// Commits match the vector exactly, apart from kernelVersion, which is outside every hash.
const withoutVersion = ({ kernelVersion: _, ...rest }) => rest;

const draft1Vectors = JSON.parse(readFileSync(resolve(repo, "docs/vectors/draft.1/basic-approval.json"), "utf8"));
const draft2Vectors = JSON.parse(readFileSync(resolve(repo, "docs/vectors/draft.2/basic-approval.json"), "utf8"));

function runVectors(kernel, vectors = defaultVectors) {
  assert.equal(kernel.recordFormat(), vectors.format);
  const { flow, start, advance } = vectors.inputs;
  const loaded = JSON.parse(kernel.loadFlowJson(JSON.stringify(flow)));
  assert.equal(loaded.status, "OK");
  assert.equal(loaded.flowHash, vectors.outputs.start.audit.flowHash);

  const sessionId = vectors.outputs.start.newSession.id;
  const s = JSON.parse(kernel.startJson(JSON.stringify({ sessionId, event: start.event, flow, ctx: start.ctx })));
  assert.equal(s.status, "OK");
  assert.equal(s.commit.kernelVersion, kernel.kernelVersion());
  assert.deepEqual(withoutVersion(s.commit), vectors.outputs.start);

  const a = JSON.parse(
    kernel.advanceJson(
      JSON.stringify({ session: s.commit.newSession, event: advance.event, flow, facts: advance.facts, ctx: advance.ctx })
    )
  );
  assert.equal(a.status, "OK");
  assert.deepEqual(withoutVersion(a.commit), vectors.outputs.advance);
}

describe("@mowaos/kernel", () => {
  it("1. ships the kernel built from this source, at the repo version", () => {
    const shipped = readFileSync(wasmFile);
    const built = readFileSync(resolve(repo, "pkg-web", "mowa_wasm_bg.wasm"));
    assert.ok(shipped.equals(built), "wasm/mowa_wasm_bg.wasm differs from pkg-web/");
    assert.equal(readFileSync(resolve(pkgRoot, "wasm", ".kernel-source-tag"), "utf8").trim(), `v${rootVersion}`);
    assert.match(createHash("sha256").update(shipped).digest("hex"), /^[0-9a-f]{64}$/);
  });

  it("2. Node entry reproduces the published spec vectors", async () => {
    const { loadKernel } = await import("../dist/node.js");
    const kernel = await loadKernel();
    assert.equal(kernel.kernelVersion(), rootVersion);
    runVectors(kernel);
    assert.equal(await loadKernel(), kernel, "loadKernel returns one shared instance");
    assert.ok(Object.isFrozen(kernel));
  });

  it("3. browser entry reproduces the published spec vectors (bytes passed in)", async () => {
    const { loadKernel } = await import("../dist/browser.js");
    const kernel = await loadKernel({ wasm: readFileSync(wasmFile) });
    assert.equal(kernel.kernelVersion(), rootVersion);
    runVectors(kernel);
    assert.equal(await loadKernel(), kernel, "later calls reuse the first instance");
  });

  it("4. the package name resolves to the Node entry in Node", async () => {
    const viaName = await import("@mowaos/kernel");
    const viaPath = await import("../dist/node.js");
    assert.equal(viaName.loadKernel, viaPath.loadKernel);
  });

  it("5. plugs into @mowaos/host-browser and @mowaos/verify unchanged", async () => {
    const { loadKernel } = await import("../dist/node.js");
    const { MowaBrowserHost, WasmKernelBridge, MemoryStorage } = await import(
      "../../host-browser/dist/index.js"
    );
    const { verifyBundle } = await import("../../verify/dist/index.js");

    const kernel = await loadKernel();
    const host = new MowaBrowserHost(new WasmKernelBridge(kernel), { storage: new MemoryStorage() });
    const { flow, start, advance } = vectors.inputs;
    const { flowHash } = await host.installFlow(flow);
    const sessionId = "S_KERNEL_1";
    await host.startSession({ sessionId, event: start.event, flowHash, ctx: start.ctx });
    await host.advanceSession({ sessionId, event: advance.event, facts: advance.facts, ctx: advance.ctx });

    const bundle = await host.exportVerificationBundle([sessionId]);
    const report = await verifyBundle(bundle, { wasm: kernel });
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    assert.equal(report.totalStepsVerified, 2);
  });

  it("6. ships each older format's kernel as pinned, and older-kernels.json agrees with the code", async () => {
    const { OLDER_KERNELS } = await import("../dist/node.js");
    const pins = JSON.parse(readFileSync(resolve(pkgRoot, "older-kernels.json"), "utf8")).kernels;
    assert.deepEqual(
      OLDER_KERNELS.map(({ format, release, wasmSha256, dir }) => ({ format, release, wasmSha256, dir })),
      pins.map(({ format, release, wasmSha256, dir }) => ({ format, release, wasmSha256, dir }))
    );
    for (const pin of pins) {
      const bytes = readFileSync(resolve(pkgRoot, "wasm", pin.dir, "mowa_wasm_bg.wasm"));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), pin.wasmSha256, pin.format);
    }
  });

  it("7. Node loadKernels returns one kernel per format, newest first, each deciding as its vectors", async () => {
    const { loadKernel, loadKernels } = await import("../dist/node.js");
    const kernels = await loadKernels();
    assert.deepEqual(kernels.map((k) => k.recordFormat()), ["mowa.record/1-draft.3", "mowa.record/1-draft.2", "mowa.record/1-draft.1"]);
    assert.equal(kernels[0], await loadKernel(), "the newest is loadKernel's kernel");
    assert.equal(kernels[1].kernelVersion(), "0.14.2");
    assert.equal(kernels[2].kernelVersion(), "0.13.1");
    runVectors(kernels[0]);
    runVectors(kernels[1], draft2Vectors);
    runVectors(kernels[2], draft1Vectors);
  });

  it("8. browser loadKernels does the same (bytes passed in)", async () => {
    const { loadKernels } = await import("../dist/browser.js");
    const kernels = await loadKernels({
      wasm: readFileSync(wasmFile),
      olderWasm: {
        "mowa.record/1-draft.2": readFileSync(resolve(pkgRoot, "wasm", "draft.2", "mowa_wasm_bg.wasm")),
        "mowa.record/1-draft.1": readFileSync(resolve(pkgRoot, "wasm", "draft.1", "mowa_wasm_bg.wasm")),
      },
    });
    assert.deepEqual(kernels.map((k) => k.recordFormat()), ["mowa.record/1-draft.3", "mowa.record/1-draft.2", "mowa.record/1-draft.1"]);
    runVectors(kernels[0]);
    runVectors(kernels[1], draft2Vectors);
    runVectors(kernels[2], draft1Vectors);
  });

  it("9. a case started on draft.1 finishes after the upgrade on the draft.1 kernel, and its bundle verifies", async () => {
    const { loadKernels } = await import("../dist/node.js");
    const [current, draft2, draft1] = await loadKernels();
    const { MowaBrowserHost, WasmKernelBridge, MemoryStorage } = await import("../../host-browser/dist/index.js");
    const { verifyBundle } = await import("../../verify/dist/index.js");
    const { flow, start, advance } = draft1Vectors.inputs;
    const storage = new MemoryStorage();
    const id1 = draft1Vectors.outputs.start.newSession.id;

    // Before the upgrade: a host on the draft.1 kernel starts the case.
    const before = new MowaBrowserHost(new WasmKernelBridge(draft1), { storage });
    const { flowHash } = await before.installFlow(flow);
    await before.startSession({ sessionId: id1, event: start.event, flowHash, ctx: start.ctx });

    // After: the same storage, the newest kernel first and the older kernels next to it.
    const after = new MowaBrowserHost(new WasmKernelBridge(current), {
      storage,
      olderKernels: [new WasmKernelBridge(draft2), new WasmKernelBridge(draft1)],
    });
    await after.advanceSession({ sessionId: id1, event: advance.event, facts: advance.facts, ctx: advance.ctx });
    // A new case starts on the newest format.
    await after.startSession({ sessionId: "S_NEW", event: { ...start.event, id: "e-new", caseId: "case-new", idempotencyKey: "k-new" }, flowHash, ctx: start.ctx });

    const bundle = await after.exportVerificationBundle([id1, "S_NEW"]);
    const formats = bundle.sessions.map((s) => s.steps.map((st) => st.commit.audit.format));
    assert.deepEqual(formats, [["mowa.record/1-draft.1", "mowa.record/1-draft.1"], ["mowa.record/1-draft.3"]]);
    assert.deepEqual(withoutVersion(bundle.sessions[0].steps[1].commit), draft1Vectors.outputs.advance, "decided as the draft.1 vector");

    // @mowaos/verify replays each step on the reference kernel of its format.
    const report = await verifyBundle(bundle);
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true);
    assert.deepEqual(report.recordFormats, ["mowa.record/1-draft.1", "mowa.record/1-draft.3"]);
  });
});
