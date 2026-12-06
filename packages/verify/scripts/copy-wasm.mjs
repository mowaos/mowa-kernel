import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareRelease } from "../../../scripts/reference-kernels.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoPkg = resolve(pkgRoot, "..", "..", "pkg");
const destDir = resolve(pkgRoot, "wasm");

const files = [
  "mowa_wasm.js",
  "mowa_wasm_bg.wasm",
  "mowa_wasm.d.ts",
  "mowa_wasm_bg.wasm.d.ts",
  ".kernel-source-tag",
];

if (!existsSync(resolve(repoPkg, "mowa_wasm.js"))) {
  console.error(
    `Missing built Node WASM artifacts at ${repoPkg}. Run 'bash js-smoke/run.sh' from the repo root first.`
  );
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });
writeFileSync(resolve(destDir, "package.json"), '{"type":"commonjs"}\n');
for (const file of files) {
  const src = resolve(repoPkg, file);
  if (existsSync(src)) {
    copyFileSync(src, resolve(destDir, file));
  }
}

// The reference kernel of every older record format (docs/vectors/reference-kernels.json;
// hashing-spec.md, section 9.2), so this verifier replays each step with the kernel of its
// own format. The current format is replayed with this package's own kernel.
const repo = resolve(pkgRoot, "..", "..");
const current = createRequire(import.meta.url)(resolve(destDir, "mowa_wasm.js")).recordFormat();
const pins = JSON.parse(readFileSync(resolve(repo, "docs/vectors/reference-kernels.json"), "utf8")).formats;
const refRoot = resolve(destDir, "reference");
rmSync(refRoot, { recursive: true, force: true });
const index = [];
for (const pin of pins.filter((p) => p.format !== current)) {
  const prepared = prepareRelease(pin, resolve(repo, "target", "reference", pin.release));
  const dir = pin.format.slice(pin.format.lastIndexOf("-") + 1);
  mkdirSync(resolve(refRoot, dir), { recursive: true });
  for (const file of ["mowa_wasm_bg.wasm", "mowa_wasm.js"]) copyFileSync(resolve(prepared, file), resolve(refRoot, dir, file));
  index.push({ format: pin.format, release: pin.release, wasmSha256: pin.wasmSha256, dir });
}
writeFileSync(resolve(refRoot, "index.json"), JSON.stringify(index, null, 2) + "\n");
