// Runs before `npm publish` in the packages that ship the kernel (prepublishOnly). Stops
// unless the package's .wasm is the one in the GitHub Release of the same version, so that
// a leftover or local build cannot be published (docs/releasing.md, step 6).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
const name = `mowa_wasm_bg-v${pkg.version}.wasm`;
const url = `https://github.com/mowaos/mowa-kernel/releases/download/v${pkg.version}/SHA256SUMS`;

function stop(message) {
  console.error(`${pkg.name}@${pkg.version} not published: ${message}`);
  process.exit(1);
}

const answer = await fetch(url).catch((e) => stop(`cannot read ${url} (${e.message}).`));
if (!answer.ok) stop(`cannot read ${url} (HTTP ${answer.status}). Publish the GitHub Release first.`);
const line = (await answer.text()).split("\n").find((l) => l.trim().endsWith(` ${name}`));
if (!line) stop(`${url} does not list ${name}.`);

const released = line.trim().split(/\s+/)[0];
const packaged = createHash("sha256").update(readFileSync(resolve("wasm/mowa_wasm_bg.wasm"))).digest("hex");
if (packaged !== released) {
  stop(`its .wasm is ${packaged}, the release has ${released}. Run js-smoke/run.sh, then npm test here.`);
}
console.log(`${pkg.name}@${pkg.version}: the .wasm is the released one (${released}).`);
