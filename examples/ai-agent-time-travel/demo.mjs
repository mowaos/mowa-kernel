#!/usr/bin/env node
// An AI agent works through MCP; the kernel blocks it, a person steps in, and the whole
// run is exported, verified offline, rewound, branched, and (unsuccessfully) edited.
//
//   node examples/ai-agent-time-travel/demo.mjs          # from the repository root
//   node examples/ai-agent-time-travel/demo.mjs --slow   # paced for a screen recording
//
// The script is `mowa-mcp try --full` from this checkout, so it is the same run anyone
// gets with `npx @mowaos/mcp try --full`. It needs no API key and runs the same every time.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../packages/mcp/dist/cli.js");
const args = ["try", "--full", ...(process.argv.includes("--slow") ? ["--slow"] : [])];
const r = spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" });
process.exit(r.status ?? 1);
