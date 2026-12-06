#!/usr/bin/env node
// The reference kernel of each record format is its first release (hashing-spec.md,
// section 9.2). This prepares each one listed in docs/vectors/reference-kernels.json under
// target/reference/<release>/, as a Node module like pkg/, from the published
// @mowaos/kernel package, checked against the pinned SHA-256. With --replay it then runs
// the spec and conformance vectors on it (js-smoke/verify-spec.mjs and
// js-smoke/verify-conformance.mjs, through MOWA_WASM_PKG).
//
//   node scripts/reference-kernels.mjs [--from <installed @mowaos/kernel>] [--replay]
//
// Without --from, the package is fetched with `npm pack`. --from takes the directory of an
// installed copy (one release only); its WASM is checked against the same pin.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pins = JSON.parse(readFileSync(join(root, "docs/vectors/reference-kernels.json"), "utf8")).formats;
const require = createRequire(import.meta.url);

/** Where a format's reference kernel is prepared. */
export const referenceDir = (pin) => join(root, "target", "reference", pin.release);

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function fail(message) {
  console.error(`reference-kernels: ${message}`);
  process.exit(1);
}

/** The unpacked package directory for a pin: --from, or `npm pack` into a temporary directory. */
function packageDir(pin, from, scratch) {
  if (from) {
    const version = JSON.parse(readFileSync(join(from, "package.json"), "utf8")).version;
    if (version !== pin.release) fail(`${from} holds ${pin.package} ${version}, not ${pin.release}.`);
    return from;
  }
  const packed = spawnSync("npm", ["pack", `${pin.package}@${pin.release}`, "--pack-destination", scratch, "--silent"], { encoding: "utf8" });
  if (packed.status !== 0) fail(`npm pack ${pin.package}@${pin.release} failed: ${packed.stderr}`);
  const tarball = join(scratch, packed.stdout.trim().split("\n").at(-1));
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", scratch]);
  if (untar.status !== 0) fail(`could not unpack ${tarball}.`);
  return join(scratch, "package");
}

/**
 * Fetch the published WASM of `pin` (`{format, release, package, wasmSha256}`) into
 * `dir`, unless it is there already, and check it: the SHA-256, the record format and the
 * release it reports. `dir` gets the binary and its glue: `mowa_wasm.js` (Node,
 * CommonJS), `mowa_wasm.web.js` and `mowa_wasm.web.d.ts` (browsers). Also used by the
 * packages that ship older kernels (packages/kernel, packages/verify).
 */
export function prepareRelease(pin, dir, from = null) {
  const wasm = join(dir, "mowa_wasm_bg.wasm");
  const glue = ["mowa_wasm.js", "mowa_wasm.web.js", "mowa_wasm.web.d.ts"];
  const ready = existsSync(wasm) && sha256(wasm) === pin.wasmSha256 && glue.every((f) => existsSync(join(dir, f)));
  if (!ready) {
    const scratch = mkdtempSync(join(tmpdir(), "mowa-reference-"));
    try {
      const pkg = packageDir(pin, from, scratch);
      const got = sha256(join(pkg, "wasm/mowa_wasm_bg.wasm"));
      if (got !== pin.wasmSha256) fail(`${pin.package}@${pin.release}: WASM SHA-256 ${got}, pinned ${pin.wasmSha256}.`);
      mkdirSync(dir, { recursive: true });
      copyFileSync(join(pkg, "wasm/mowa_wasm_bg.wasm"), wasm);
      // The Node glue, named as in pkg/ so MOWA_WASM_PKG can point at this directory.
      copyFileSync(join(pkg, "wasm/mowa_wasm.node.cjs"), join(dir, "mowa_wasm.js"));
      copyFileSync(join(pkg, "wasm/mowa_wasm.web.js"), join(dir, "mowa_wasm.web.js"));
      copyFileSync(join(pkg, "wasm/mowa_wasm.web.d.ts"), join(dir, "mowa_wasm.web.d.ts"));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const kernel = require(join(dir, "mowa_wasm.js"));
  if (kernel.recordFormat() !== pin.format) fail(`${dir}: records ${kernel.recordFormat()}, pinned as ${pin.format}.`);
  if (kernel.kernelVersion() !== pin.release) fail(`${dir}: reports ${kernel.kernelVersion()}, pinned as ${pin.release}.`);
  return dir;
}

function prepare(pin, from) {
  return prepareRelease(pin, referenceDir(pin), from);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const fromAt = args.indexOf("--from");
  const from = fromAt >= 0 ? resolve(args[fromAt + 1] ?? fail("--from needs a directory.")) : null;
  if (from && pins.length !== 1) fail("--from prepares one release; this pin list has several.");
  for (const pin of pins) {
    const dir = prepare(pin, from);
    console.log(`${pin.format}: reference kernel ${pin.release} at ${dir}`);
    if (args.includes("--replay")) {
      const run = spawnSync(process.execPath, ["--test", "js-smoke/verify-spec.mjs", "js-smoke/verify-conformance.mjs"], {
        cwd: root,
        // Each format replays its own vector set (docs/vectors/<set>).
        env: { ...process.env, MOWA_WASM_PKG: dir, MOWA_VECTORS_DIR: join(root, pin.vectors) },
        stdio: "inherit",
      });
      if (run.status !== 0) fail(`the vectors do not replay under the ${pin.format} reference kernel ${pin.release}.`);
    }
  }
}
