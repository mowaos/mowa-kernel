#!/usr/bin/env node
// mowa-mcp: the MCP server an AI agent talks to, and the commands a person uses to review
// and act on the same cases. Both share one SQLite database.
//
//   mowa-mcp try     [--full] [--slow]                                   (a scripted first run, no setup)
//   mowa-mcp serve   --flow flow.json | --example [--facts facts.json] [--db path]   (stdio, for the agent's MCP client)
//   mowa-mcp verify  <bundle.json> [--json] [--trust …] [--require-anchor[=final]] [--max-anchor-age …]
//   mowa-mcp anchors import <file> [--trust …] | anchors list <caseId>   [--db path]
//   mowa-mcp cases   [--db path]
//   mowa-mcp show    <caseId> [--db path]
//   mowa-mcp act     <caseId> <EVENT> --as <ACTOR_TYPE> [--id name] [--payload json] [--expect hash] [--facts f]
//   mowa-mcp confirm <effectId> [--db path]
//   mowa-mcp reject  <effectId> [--reason text] [--db path]
//   mowa-mcp export  <caseId>... [--out bundle.json] [--db path]
//
// Keep the database and the facts file where the agent cannot write (outside its working
// folder): the agent must not be able to change its own facts or records.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { AGENT_ACTOR_TYPE, AgentHost } from "./agent-host.js";
import { McpServer, serveStdio } from "./server.js";
import { EXAMPLE_FLOW, runTry } from "./try.js";

const VERSION = "0.7.0";
const USAGE = `mowa-mcp ${VERSION}: an MCP server that puts the MO·WA OS kernel in front of an AI agent.

First run (no setup, about a second):
  mowa-mcp try [--full]                  an agent is blocked, refused, approved by a person,
                                         and the record is checked: PASS, then FAIL when edited

The agent (over MCP):
  mowa-mcp serve --flow flow.json [--facts facts.json] [--db path]
  mowa-mcp serve --example               the flow from 'try': a tool call, policy checks, a person's approval

Check a record (offline, same checks and report as npx @mowaos/verify):
  mowa-mcp verify <bundle.json> [--json] [--trust <origin>=<key> | <file>]...
                  [--require-anchor[=final]] [--max-anchor-age <n><s|m|h|d>]

Anchors (docs/anchoring.md), for people:
  mowa-mcp anchors import <file> [--trust ...]   store issued anchors; exports then carry them
  mowa-mcp anchors list <caseId>

People (in a terminal):
  mowa-mcp cases                         list cases
  mowa-mcp show <caseId>                 history, effects, and what people can do
  mowa-mcp act <caseId> <EVENT> --as <ACTOR_TYPE> [--id name] [--payload json] [--expect hash]
  mowa-mcp confirm <effectId>            confirm an effect that waits for a person
  mowa-mcp reject <effectId> [--reason text]
  mowa-mcp export <caseId>... [--out bundle.json]   then: mowa-mcp verify bundle.json

Options:
  --db path      database (default ~/.mowa/mcp.db)
  --facts path   facts the host supplies, as JSON (default ~/.mowa/facts.json, if present;
                 with --example and no facts file, the example's own facts: all checks PASS)
Keep both where the agent cannot write.`;

/** Flags that never take a value, so the next argument stays positional. */
const BOOLEAN_FLAGS = new Set(["json", "full", "slow", "example", "require-anchor", "help"]);
/** Flags that may be given more than once; their values are joined with newlines. */
const REPEATABLE_FLAGS = new Set(["trust"]);

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const set = (key: string, value: string) => {
    flags[key] = REPEATABLE_FLAGS.has(key) && flags[key] !== undefined ? `${flags[key]}\n${value}` : value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        set(a.slice(2, eq), a.slice(eq + 1)); // --key=value
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith("--")) set(key, "true");
      else {
        set(key, next);
        i++;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

function fail(message: string, code = 2): never {
  process.stderr.write(`mowa-mcp: ${message}\n`);
  process.exit(code);
}

async function runtime() {
  // node:sqlite prints an "experimental" warning on Node 22; it is noise for users.
  const emit = process.emitWarning;
  process.emitWarning = (w: string | Error, ...rest: unknown[]) => {
    if (String(w instanceof Error ? w.message : w).includes("SQLite")) return;
    emit.call(process, w, ...rest);
  };
  const { DatabaseSync } = await import("node:sqlite");
  const { loadKernel } = await import("@mowaos/kernel");
  return { DatabaseSync, kernel: await loadKernel() };
}

async function openHost(flags: Record<string, string>, withFlow: boolean): Promise<AgentHost> {
  const { DatabaseSync, kernel } = await runtime();
  const dbPath = resolve(flags.db ?? join(homedir(), ".mowa", "mcp.db"));
  mkdirSync(dirname(dbPath), { recursive: true });
  const defaultFacts = join(homedir(), ".mowa", "facts.json");
  let factsPath = flags.facts ? resolve(flags.facts) : existsSync(defaultFacts) ? defaultFacts : undefined;

  let flow;
  if (withFlow) {
    if (flags.flow && flags.example) fail("use --flow or --example, not both");
    if (!flags.flow && !flags.example) fail("serve needs --flow flow.json (or --example for the example flow)");
    const flowPath = flags.example ? EXAMPLE_FLOW : resolve(flags.flow);
    if (flags.example && !factsPath) factsPath = join(dirname(EXAMPLE_FLOW), "facts.json");
    try {
      flow = JSON.parse(readFileSync(flowPath, "utf8"));
    } catch (err) {
      fail(`cannot read flow ${flowPath}: ${(err as Error).message}`);
    }
    if (flags.example) process.stderr.write(`mowa-mcp: example flow ${flowPath}, facts ${factsPath}\n`);
  }
  try {
    return await AgentHost.open({ db: new DatabaseSync(dbPath), kernel, flow, factsPath });
  } catch (err) {
    fail((err as Error).message);
  }
}

/** --trust, --require-anchor[=final] and --max-anchor-age, parsed as mowa-verify does. */
async function anchorOptions(flags: Record<string, string>, verify: typeof import("@mowaos/verify")) {
  const trust: Awaited<ReturnType<typeof verify.trustedKey>>[] = [];
  try {
    for (const value of flags.trust ? flags.trust.split("\n") : []) {
      const entries = existsSync(value) ? verify.parseTrustFile(readFileSync(value, "utf8")) : [verify.parseTrustSpec(value)];
      for (const [origin, key] of entries) trust.push(await verify.trustedKey(origin, key));
    }
  } catch (err) {
    fail((err as Error).message);
  }
  const ra = flags["require-anchor"];
  if (ra !== undefined && !["true", "any", "final"].includes(ra)) fail("--require-anchor takes no value, or =final");
  const requireAnchor: false | "any" | "final" = ra === undefined ? false : ra === "final" ? "final" : "any";
  let maxAnchorAgeMs: number | undefined;
  if (flags["max-anchor-age"] !== undefined) {
    if (!requireAnchor) fail("--max-anchor-age needs --require-anchor");
    try {
      maxAnchorAgeMs = verify.parseDuration(flags["max-anchor-age"]);
    } catch (err) {
      fail((err as Error).message);
    }
  }
  return { trust, requireAnchor, maxAnchorAgeMs };
}

function readStdin(): Promise<string> {
  return new Promise((done) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => done(text));
  });
}

function print(value: unknown): void {
  process.stdout.write(typeof value === "string" ? value + "\n" : JSON.stringify(value, null, 2) + "\n");
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positional;

  switch (command) {
    case "try": {
      const { DatabaseSync, kernel } = await runtime();
      process.exitCode = await runTry({ db: DatabaseSync, kernel, version: VERSION, full: flags.full === "true", slow: flags.slow === "true" });
      return;
    }
    case "verify": {
      const target = rest[0] ?? fail("verify needs a bundle file (or - for stdin)");
      let bundle: unknown;
      try {
        bundle = JSON.parse(target === "-" ? await readStdin() : readFileSync(resolve(target), "utf8"));
      } catch (err) {
        fail(`cannot read bundle ${target}: ${(err as Error).message}`);
      }
      const verify = await import("@mowaos/verify");
      const options = await anchorOptions(flags, verify);
      const report = await verify.verifyBundle(bundle, options);
      if (flags.json === "true") print(report);
      else {
        // Same report and streams as mowa-verify.
        const { stdout, stderr } = verify.formatReport(report);
        if (stdout.length) process.stdout.write(stdout.join("\n") + "\n");
        if (stderr.length) process.stderr.write(stderr.join("\n") + "\n");
      }
      process.exitCode = report.ok ? 0 : 1;
      return;
    }
    case "anchors": {
      const [sub, arg] = rest;
      if (sub === "import") {
        if (!arg) fail("anchors import needs a file: a JSON array of anchors, or a bundle with an anchors block");
        let parsed: unknown;
        try {
          parsed = JSON.parse(arg === "-" ? await readStdin() : readFileSync(resolve(arg), "utf8"));
        } catch (err) {
          fail(`cannot read anchors ${arg}: ${(err as Error).message}`);
        }
        const list = Array.isArray(parsed) ? parsed : (parsed as { anchors?: unknown })?.anchors;
        if (!Array.isArray(list) || list.length === 0) fail("no anchors found: expected a JSON array, or an object with an 'anchors' array");
        // Check each anchor fully before the host stores it: its inclusion path always,
        // and its signature too when --trust is given.
        const verify = await import("@mowaos/verify");
        const { trust } = await anchorOptions(flags, verify);
        for (const [i, raw] of list.entries()) {
          try {
            const anchor = verify.parseAnchor(raw);
            if (trust.length > 0) await verify.checkAnchor(anchor, trust);
            else await verify.checkInclusion(anchor);
          } catch (err) {
            fail(`anchor ${i} not imported: ${(err as Error).message}`, 1);
          }
        }
        const host = await openHost(flags, false);
        try {
          const { imported, unchanged } = await host.importAnchors(list);
          print(`Imported ${imported} anchor(s)${unchanged ? `; ${unchanged} already stored` : ""}.${trust.length ? "" : " Signatures were not checked (no --trust); verifiers check them."}`);
        } catch (err) {
          fail((err as Error).message, 1);
        }
        return;
      }
      if (sub === "list") {
        if (!arg) fail("anchors list needs a case id");
        const host = await openHost(flags, false);
        const anchors = await host.anchors(arg);
        if (!anchors.length) print(`No anchors for ${arg}.`);
        for (const a of anchors) {
          print(`  step ${a.version}  ${new Date(a.checkpoint.time).toISOString()}  ${a.checkpoint.origin}  tree ${a.checkpoint.treeSize}, leaf ${a.leafIndex}`);
        }
        return;
      }
      fail("anchors needs 'import <file>' or 'list <caseId>'");
    }
    case "serve": {
      const host = await openHost(flags, true);
      process.stderr.write(`mowa-mcp ${VERSION}: serving on stdio (kernel ${host.kernelVersion()})\n`);
      await serveStdio(new McpServer(host, { name: "mowa-mcp", version: VERSION }));
      return;
    }
    case "cases": {
      const host = await openHost(flags, false);
      const cases = host.listCases(Number(flags.limit ?? 50));
      print(cases.length ? cases.map((c) => `${c.caseId}  ${c.state}  (step ${c.version}, ${c.workflow})`).join("\n") : "No cases.");
      return;
    }
    case "show": {
      const host = await openHost(flags, false);
      const caseId = rest[0] ?? fail("show needs a case id");
      const history = await host.history(caseId);
      if (!history) fail(`no case '${caseId}'`, 1);
      const session = await host.storage.getSession(caseId);
      // What people can do: every move not reserved for the agent.
      const view = await host.view(session!, "*");
      const lines = [`Case ${caseId}: ${view.state}${view.terminal ? " (ended)" : ""}, expect ${view.expect}`, "", "History:"];
      for (const s of history.steps) {
        lines.push(
          `  ${s.version}. ${s.event} by ${s.actor}: ${s.from ?? "start"} → ${s.to}${s.guardFailed ? " (conditions failed)" : ""}` +
            (s.traceparent ? `  [trace ${s.traceparent}]` : "")
        );
      }
      if (history.effects.length) {
        lines.push("", "Effects:");
        for (const e of history.effects) lines.push(`  ${e.effectId}  ${e.kind}  ${e.status}  ${JSON.stringify(e.payload)}`);
      }
      const people = view.waitingFor.filter((w) => !w.allowedActors.every((a) => a === AGENT_ACTOR_TYPE));
      if (people.length) {
        lines.push("", "People can:");
        for (const w of people) lines.push(`  mowa-mcp act ${caseId} ${w.event} --as ${w.allowedActors.filter((a) => a !== AGENT_ACTOR_TYPE)[0]}   (→ ${w.to})`);
      }
      print(lines.join("\n"));
      return;
    }
    case "act": {
      const [caseId, event] = rest;
      if (!caseId || !event || !flags.as) fail("act needs <caseId> <EVENT> --as <ACTOR_TYPE>");
      if (flags.as === AGENT_ACTOR_TYPE) fail(`people act as their own role, not as ${AGENT_ACTOR_TYPE}`);
      let payload: unknown;
      if (flags.payload) {
        try {
          payload = JSON.parse(flags.payload);
        } catch {
          fail("--payload must be JSON");
        }
      }
      const host = await openHost(flags, false);
      const id = flags.id ?? process.env.USER ?? "person";
      const r = await host.propose({ caseId, event, actor: { type: flags.as, id: `person:${id}` }, payload, expect: flags.expect });
      if (!r.ok) fail(`${r.code}: ${r.message}`, 1);
      const s = r.step;
      print(`Recorded step ${s.version}: ${s.event}, ${s.from ?? "start"} → ${s.to}${s.guardFailed ? " (conditions failed)" : ""}`);
      for (const e of s.effects) print(`  effect ${e.effectId} ${e.kind}: ${e.status}`);
      return;
    }
    case "confirm": {
      const host = await openHost(flags, false);
      const effectId = rest[0] ?? fail("confirm needs an effect id");
      try {
        print({ confirmed: true, receipt: await host.confirmEffect(effectId) });
      } catch (err) {
        fail((err as Error).message, 1);
      }
      return;
    }
    case "reject": {
      const host = await openHost(flags, false);
      const effectId = rest[0] ?? fail("reject needs an effect id");
      try {
        await host.rejectEffect(effectId, flags.reason ?? "Rejected by a person");
        print(`Rejected ${effectId}.`);
      } catch (err) {
        fail((err as Error).message, 1);
      }
      return;
    }
    case "export": {
      if (rest.length === 0) fail("export needs one or more case ids");
      const host = await openHost(flags, false);
      try {
        const text = JSON.stringify(await host.exportBundle(rest), null, 2) + "\n";
        if (flags.out) {
          writeFileSync(resolve(flags.out), text);
          process.stderr.write(`Wrote ${flags.out}. Check it with: npx @mowaos/verify ${flags.out}\n`);
        } else process.stdout.write(text);
      } catch (err) {
        fail((err as Error).message, 1);
      }
      return;
    }
    case undefined:
    case "help":
    case "--help":
      print(USAGE);
      return;
    default:
      fail(`unknown command '${command}'\n\n${USAGE}`);
  }
}

// A reader that goes away early (mowa-mcp … | head) is not an error: stop quietly, with
// the exit code the command already had, as other command-line tools do.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err) => {
    if (err.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw err;
  });
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err), 1));
