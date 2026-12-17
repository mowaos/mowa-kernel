// skill/SKILL.md copies names from the server: tools, refusal codes, commands and
// environment variables. Copies drift, so this test checks each one against the source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(resolve(here, "..", p), "utf8");
const skill = read("skill/SKILL.md");
const server = read("src/server.ts");
const host = read("src/agent-host.ts");
const cli = read("src/cli.ts");
const pkg = JSON.parse(read("package.json"));
const kernelSpec = read("../../docs/kernel-spec.md");

const all = (text, re) => new Set([...text.matchAll(re)].map((m) => m[1]));
const section = (text, heading) => {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `missing section ${heading}`);
  const next = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, next < 0 ? undefined : next);
};

// Refusals an agent's tool call can get: the kernel's (described for the agent) and the
// host's own. The PERSON_* codes only come from people's commands.
const agentCodes = new Set(
  [...all(host, /case "([A-Z_]+)":/g), ...all(host, /code: "([A-Z_]+)"/g)].filter((c) => !c.startsWith("PERSON_"))
);
const kernelCodes = all(section(kernelSpec, "## 9. Errors"), /^\| `([A-Z_]+)` \|/gm);
const skillCodes = all(section(skill, "## Refusals"), /`([A-Z][A-Z_]+)`/g);
skillCodes.delete("HUMAN");

describe("skill/SKILL.md matches the server", () => {
  it("is checked against this package's version", () => {
    assert.match(skill, new RegExp(`Checked against \`@mowaos/mcp\` ${pkg.version.replaceAll(".", "\\.")}\\.`));
  });

  it("names exactly the server's tools", () => {
    const tools = all(server, /name: "(mowa_[a-z_]+)"/g);
    assert.ok(tools.size >= 5);
    assert.deepEqual([...all(skill, /\b(mowa_[a-z_]+)\b/g)].sort(), [...tools].sort());
  });

  it("covers every refusal an agent can get", () => {
    const missing = [...agentCodes].filter((c) => !skillCodes.has(c));
    assert.deepEqual(missing, [], "add these codes to the skill's Refusals table");
  });

  it("names no refusal code that does not exist", () => {
    const unknown = [...skillCodes].filter((c) => !agentCodes.has(c) && !kernelCodes.has(c));
    assert.deepEqual(unknown, []);
  });

  it("names only commands the CLI has", () => {
    const commands = all(cli, /case "([a-z-]+)": \{/g);
    const named = all(skill, /(?:mowa-mcp|npx @mowaos\/mcp) ([a-z-]+)/g);
    // The person-side list: "`mowa-mcp act`, `confirm`, `reject`, `person-key` or `anchors import`".
    const at = skill.indexOf("Don't run the person-side commands");
    assert.ok(at >= 0);
    const personSide = skill.slice(at, skill.indexOf("\n- ", at));
    for (const c of all(personSide, /`(?:mowa-mcp )?([a-z-]+)(?: import)?`/g)) named.add(c);
    assert.ok(named.size >= 7, [...named].join(" "));
    for (const c of named) assert.ok(commands.has(c), `mowa-mcp has no '${c}' command`);
    assert.ok(cli.includes("anchors import"));
  });

  it("names only environment variables and options the server reads", () => {
    for (const v of all(skill, /`(MOWA_[A-Z_]+)`/g)) assert.ok(host.includes(v) || cli.includes(v), `${v} is not used`);
    for (const o of all(skill, /`(--[a-z-]+)`/g)) assert.ok(cli.includes(o), `${o} is not an option`);
    for (const p of all(skill, /`(~\/\.mowa\/[a-z.-]+)`/g)) assert.ok(cli.includes(p.slice(2)), `${p} is not a default path`);
  });

  it("ships in the npm package", () => {
    assert.ok(pkg.files.includes("skill"));
  });
});
