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
//   mowa-mcp person-key create --id name [--out file] | person-key show [--key file]
//
// Keep the database and the facts file where the agent cannot write (outside its working
// folder): the agent must not be able to change its own facts or records.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";

import { AGENT_ACTOR_TYPE, AgentHost } from "./agent-host.js";
import { SqliteStorage } from "./sqlite-storage.js";
import { McpServer, serveStdio } from "./server.js";
import { checkPerson, printable, resolveLauncherUid, serveIsolationProblems, UNATTENDED_ENV } from "./person-check.js";
import { createPersonKey, MIN_PASSPHRASE, parsePersonKeyFile, trustLine, unlockPersonKey, type PersonSigner } from "./person-key.js";
import { EXAMPLE_FLOW, runTry } from "./try.js";

const VERSION = "0.15.2";
/** With MOWA_MCP_UNATTENDED=1, the passphrase of the person key (scripts only). */
const PASSPHRASE_ENV = "MOWA_PERSON_KEY_PASSPHRASE";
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
                  [--people <id>=<key> | <file>]... [--require-person-signatures]
                  [--systems <source>=<key> | <file>]... [--require-fact-signatures]
                  [--operators <id>=<key> | <file>]... [--require-migration-approval]

Anchors (docs/anchoring.md), for people:
  mowa-mcp anchors import <file> [--trust ...]   store issued anchors; exports then carry them
  mowa-mcp anchors list <caseId>

People (in an interactive terminal: act as a person, confirm and reject ask you to type
the case id, so an agent's tool call cannot run them):
  mowa-mcp cases                         list cases
  mowa-mcp show <caseId>                 history, effects, and what people can do
  mowa-mcp act <caseId> <EVENT> --as <ACTOR_TYPE> [--id name] [--payload json] [--expect hash]
  mowa-mcp confirm <effectId>            confirm an effect that waits for a person
  mowa-mcp reject <effectId> [--reason text]
  mowa-mcp export <caseId>... [--out bundle.json]   then: mowa-mcp verify bundle.json
  mowa-mcp migrate <caseId>... --flow new.flow.json --map mapping.json --as <ACTOR_TYPE>
                  [--id name] [--key file] [--batch] [--not-after <epoch ms>]
                                         move cases to a new flow version (docs/migration.md):
                                         signed per case, or with --batch one signed batch

Person keys (docs/person-signatures.md): with a people file, act as a person, confirm and
reject must be signed with the person's key; you type its passphrase, and the agent cannot.
  mowa-mcp person-key create --id <name> [--out file]   prints the line for the people file
  mowa-mcp person-key show [--key file]
  act, confirm, reject: --key file   (default ~/.mowa/person-key.json, if present)

Options:
  --db path      database (default ~/.mowa/mcp.db)
  --facts path   facts the host supplies, as JSON (default ~/.mowa/facts.json, if present;
                 with --example and no facts file, the example's own facts: all checks PASS)
  --people path  for serve: the people file, <person:name>=<key> per line (default
                 ~/.mowa/people.keys, if present). serve records it; people's commands then use
                 that file and need a signed key (--key). (For verify: the keys it trusts.)
  --allow-same-user   serve even when started by the same OS user, or when a file/folder can be
                 changed by the launching user, group or others. Refused otherwise (except
                 --example): an agent with a shell running as the launching user could change them.
Keep these where the agent cannot write. Safest: run 'serve' as an OS user the agent is not
(owning its private files, mode 600 in a 700/755 folder), so the agent reaches it only through its
stdio pipe. ${UNATTENDED_ENV}=1 lets scripts run the people's commands without a terminal; use it
only where no agent has a shell.`;

/** Flags that never take a value, so the next argument stays positional. */
const BOOLEAN_FLAGS = new Set(["json", "full", "slow", "example", "allow-same-user", "require-anchor", "require-person-signatures", "require-fact-signatures", "require-migration-approval", "batch", "help"]);
/** Flags that may be given more than once; their values are joined with newlines. */
const REPEATABLE_FLAGS = new Set(["trust", "people", "systems", "operators"]);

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
  // One kernel per record format, newest first: cases already in the database finish
  // on the format they started under (host-contract.md, section 6.2).
  const { loadKernels } = await import("@mowaos/kernel");
  const [kernel, ...olderKernels] = await loadKernels();
  return { DatabaseSync, kernel, olderKernels };
}

/** The files the last openHost used, for serve's warnings. */
const opened: { db?: string; facts?: string; people?: string } = {};

/** Person keys from --people (values or files), parsed as mowa-verify does. */
async function peopleKeys(values: string[], verify: typeof import("@mowaos/verify")) {
  const keys: Awaited<ReturnType<typeof verify.personKey>>[] = [];
  try {
    for (const value of values) {
      const entries = existsSync(value) ? verify.parsePeopleFile(readFileSync(value, "utf8")) : [verify.parsePeopleSpec(value)];
      for (const [actorId, key] of entries) keys.push(await verify.personKey(actorId, key));
    }
  } catch (err) {
    fail((err as Error).message);
  }
  return keys;
}

async function openHost(flags: Record<string, string>, withFlow: boolean): Promise<AgentHost> {
  const { DatabaseSync, kernel, olderKernels } = await runtime();
  if (typeof process.umask === "function") process.umask(0o077);
  const dbPath = resolve(flags.db ?? join(homedir(), ".mowa", "mcp.db"));
  const defaultFacts = join(homedir(), ".mowa", "facts.json");
  let factsPath = flags.facts ? resolve(flags.facts) : existsSync(defaultFacts) ? defaultFacts : undefined;

  let flow;
  let peoplePath: string | undefined;
  if (withFlow) {
    if (flags.flow && flags.example) fail("use --flow or --example, not both");
    if (!flags.flow && !flags.example) fail("serve needs --flow flow.json (or --example for the example flow)");
    const flowPath = flags.example ? EXAMPLE_FLOW : resolve(flags.flow);
    if (flags.example && !factsPath) factsPath = join(dirname(EXAMPLE_FLOW), "facts.json");
    let text = "";
    try {
      text = readFileSync(flowPath, "utf8");
      flow = JSON.parse(text);
    } catch (err) {
      fail(`cannot read flow ${flowPath}: ${(err as Error).message}`);
    }
    // The kernel reads the text itself first: it refuses a key given twice (two
    // transitions named alike), which JSON.parse would silently collapse to one.
    const checked = JSON.parse(kernel.loadFlowJson(text)) as { status: string; reason?: string };
    if (checked.status === "BAD_REQUEST") fail(`flow ${flowPath}: ${checked.reason}`);
    const defaultPeople = join(homedir(), ".mowa", "people.keys");
    peoplePath = flags.people ? resolve(flags.people) : existsSync(defaultPeople) ? defaultPeople : undefined;
    if (peoplePath && !existsSync(peoplePath)) fail(`no people file ${peoplePath}`);
    // Check OS-user isolation BEFORE creating or modifying the database, so a refused
    // `serve` writes nothing and cannot overwrite a host's recorded peopleFile.
    const protectedFiles: [string, string | undefined][] = [
      ["database", dbPath],
      ["people file", peoplePath],
      ...(!flags.example || flags.facts ? ([["facts file", factsPath]] as [string, string | undefined][]) : []),
    ];
    const problems = serveProblems(protectedFiles);
    if (problems.length && !flags.example && flags["allow-same-user"] !== "true") {
      const named = protectedFiles
        .filter(([, p]) => Boolean(p))
        .map(([what, p]) => `${what} ${p}`)
        .join(", ");
      fail(
        `refused: ${problems.join("; ")} (${named}). An agent running as the launching OS user ` +
          `with a shell could then approve, set facts or sign as a person. Run 'serve' as an OS user the agent is not, ` +
          `with private files (mode 600 in a 700/755 folder); or, where no agent has a shell, add --allow-same-user.`,
        2
      );
    }
    if (flags.example) process.stderr.write(`mowa-mcp: example flow ${flowPath}, facts ${factsPath}\n`);
  }
  const dbExisted = existsSync(dbPath);
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  // The people file is the host's setting, chosen when it serves and kept with its records.
  // People's commands use that one: a per-command --people would let whoever runs
  // the command, an agent with a shell included, name a file holding its own key.
  const db = new DatabaseSync(dbPath);
  if (!dbExisted && existsSync(dbPath)) {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
  }
  const config = new SqliteStorage(db);
  if (withFlow) {
    config.setConfig("peopleFile", peoplePath ?? null);
  } else {
    if (flags.people) fail("--people is the host's setting: give it to 'serve', which records it; people's commands use that file.", 2);
    peoplePath = config.getConfig("peopleFile") ?? undefined;
    if (peoplePath && !existsSync(peoplePath)) fail(`refused: the host's people file ${peoplePath} is missing. Nothing was recorded.`, 1);
  }
  const people = peoplePath ? await peopleKeys([peoplePath], await import("@mowaos/verify")) : undefined;
  opened.db = dbPath;
  opened.facts = factsPath;
  opened.people = peoplePath;
  try {
    return await AgentHost.open({ db, kernel, olderKernels, flow, factsPath, people });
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
  const people = await peopleKeys(flags.people ? flags.people.split("\n") : [], verify);
  const requirePersonSignatures = flags["require-person-signatures"] === "true";
  if (requirePersonSignatures && people.length === 0) fail("--require-person-signatures needs --people");
  const systems: Awaited<ReturnType<typeof verify.systemKey>>[] = [];
  try {
    for (const value of flags.systems ? flags.systems.split("\n") : []) {
      const entries = existsSync(value) ? verify.parseSystemsFile(readFileSync(value, "utf8")) : [verify.parseSystemsSpec(value)];
      for (const [source, key] of entries) systems.push(await verify.systemKey(source, key));
    }
    verify.refuseLoneComponents(trust.map((k) => ({ ...k, name: k.origin })));
    verify.refuseLoneComponents(people.map((k) => ({ ...k, name: k.actorId })));
    verify.refuseLoneComponents(systems.map((k) => ({ ...k, name: k.source })));
  } catch (err) {
    fail((err as Error).message);
  }
  const requireFactSignatures = flags["require-fact-signatures"] === "true";
  if (requireFactSignatures && systems.length === 0) fail("--require-fact-signatures needs --systems");
  const operators: Awaited<ReturnType<typeof verify.operatorKey>>[] = [];
  try {
    for (const value of flags.operators ? flags.operators.split("\n") : []) {
      const entries = existsSync(value) ? verify.parseOperatorsFile(readFileSync(value, "utf8")) : [verify.parseOperatorsSpec(value)];
      for (const [operatorId, key] of entries) operators.push(await verify.operatorKey(operatorId, key));
    }
    verify.refuseLoneComponents(operators.map((k) => ({ ...k, name: k.operatorId })));
  } catch (err) {
    fail((err as Error).message);
  }
  const requireMigrationApproval = flags["require-migration-approval"] === "true";
  if (requireMigrationApproval && operators.length === 0 && people.length === 0) {
    fail("--require-migration-approval needs --operators or --people");
  }
  return { trust, requireAnchor, maxAnchorAgeMs, people, requirePersonSignatures, systems, requireFactSignatures, operators, requireMigrationApproval };
}

function readStdin(): Promise<string> {
  return new Promise((done) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (text += chunk));
    process.stdin.on("end", () => done(text));
  });
}

/** The case an effect belongs to, after showing the person what the effect is. */
async function effectCase(host: AgentHost, effectId: string): Promise<string> {
  const record = await host.storage.getOutbox(effectId);
  if (!record) fail(`no effect '${printable(effectId)}'`, 1);
  process.stderr.write(printable(`Effect ${effectId}: ${record.effect.kind} ${JSON.stringify(record.effect.payload ?? {})}, ${record.status}`) + "\n");
  return record.sessionId;
}

function print(value: unknown): void {
  process.stdout.write(typeof value === "string" ? value + "\n" : JSON.stringify(value, null, 2) + "\n");
}

/** Asks on stderr and reads the answer from the terminal, for the people's commands. */
async function confirmPerson(caseId: string, what: string): Promise<void> {
  const check = await checkPerson(caseId, what, {
    isTTY: Boolean(process.stdin.isTTY),
    env: process.env,
    warn: (m) => process.stderr.write(`mowa-mcp: ${m}\n`),
    ask: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    },
  });
  if (!check.ok) fail(check.message, 1);
}

/** Reads a line from the terminal without echoing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((done) => {
    const stdin = process.stdin;
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let text = "";
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          done(text);
          return;
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") text = text.slice(0, -1);
        else text += c;
      }
    };
    stdin.on("data", onData);
  });
}

/** A passphrase: typed at the terminal, or (unattended scripts only) from the environment. */
async function passphrase(question: string): Promise<string> {
  if (process.env[UNATTENDED_ENV] === "1") {
    const value = process.env[PASSPHRASE_ENV];
    if (!value) fail(`${UNATTENDED_ENV}=1 needs the key's passphrase in ${PASSPHRASE_ENV}`, 1);
    process.stderr.write(`mowa-mcp: ${UNATTENDED_ENV}=1: using the passphrase from ${PASSPHRASE_ENV}. Use this only where no agent has a shell.\n`);
    return value;
  }
  if (!process.stdin.isTTY) {
    fail("refused: the passphrase is typed in an interactive terminal, which an agent's tool call cannot answer.", 1);
  }
  return askHidden(question);
}

function readKeyFile(path: string) {
  try {
    return parsePersonKeyFile(readFileSync(path, "utf8"));
  } catch (err) {
    fail(`cannot read person key ${path}: ${(err as Error).message}`);
  }
}

/**
 * Who is acting, for the people's commands. With a key (--key, or the default key file),
 * the person types its passphrase and the step is signed. Without one, the person types
 * the case id back, unless the host's people file requires a signature.
 */
async function personSigner(host: AgentHost, flags: Record<string, string>, caseId: string, what: string): Promise<PersonSigner | undefined> {
  const defaultKey = join(homedir(), ".mowa", "person-key.json");
  const keyPath = flags.key ? resolve(flags.key) : existsSync(defaultKey) ? defaultKey : undefined;
  if (!keyPath) {
    if (opened.people) fail(`refused: this host has a people file (${opened.people}), so '${what}' must be signed with your key: add --key <file>.`, 1);
    await confirmPerson(caseId, what);
    return undefined;
  }
  const file = readKeyFile(keyPath);
  const secret = await passphrase(`To ${what} on case ${printable(caseId)} as ${printable(file.actorId)}, type the passphrase of ${keyPath}: `);
  try {
    return unlockPersonKey(file, secret);
  } catch (err) {
    fail(`refused: ${(err as Error).message}. Nothing was recorded.`, 1);
  }
}

/**
 * Checks whether an agent running as the OS user that started `serve` can reach the
 * database, facts or people file (host-contract.md, section 7; since 0.12.0). A server
 * running as its own dedicated OS user, owning private files (mode 600 in a 700/755
 * folder), passes without `--allow-same-user`.
 */
function serveProblems(files: [string, string | undefined][]): string[] {
  const servingUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const launcherUid = resolveLauncherUid({
    servingUid,
    ppid: process.ppid,
    env: process.env,
    readProcStatus: (pid) => {
      try {
        return readFileSync(`/proc/${pid}/status`, "utf8");
      } catch {
        return null;
      }
    },
    psUid: (pid) => {
      try {
        const out = execFileSync("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        return /^\d+$/.test(out) ? Number(out) : null;
      } catch {
        return null;
      }
    },
  });
  return serveIsolationProblems({
    servingUid,
    launcherUid,
    files,
    stat: (p) => {
      try {
        const st = statSync(p);
        return { uid: st.uid, mode: st.mode };
      } catch {
        return null;
      }
    },
  });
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
      // When the launching OS user is the serving OS user, or can write the database,
      // facts or people file, an agent running as that user with a shell could approve,
      // set facts or add its own key. A dedicated OS user owning private files passes.
      const protectedFiles: [string, string | undefined][] = [
        ["database", opened.db],
        ["people file", opened.people],
        ...(!flags.example || flags.facts ? ([["facts file", opened.facts]] as [string, string | undefined][]) : []),
      ];
      const named = protectedFiles
        .filter(([, p]) => Boolean(p))
        .map(([what, p]) => `${what} ${p}`)
        .join(", ");
      const problems = serveProblems(protectedFiles);
      if (problems.length && !flags.example && flags["allow-same-user"] !== "true") {
        fail(
          `refused: ${problems.join("; ")} (${named}). An agent running as the launching OS user ` +
            `with a shell could then approve, set facts or sign as a person. Run 'serve' as an OS user the agent is not, ` +
            `with private files (mode 600 in a 700/755 folder); or, where no agent has a shell, add --allow-same-user.`,
          2
        );
      }
      process.stderr.write(`mowa-mcp ${VERSION}: serving on stdio (kernel ${host.kernelVersion()})\n`);
      for (const p of problems) {
        process.stderr.write(
          `mowa-mcp: warning: ${p} (${named}). If the agent runs as the launching OS user and has a shell, ` +
            `it can change them too. Run 'serve' as a user the agent is not (see 'mowa-mcp help').\n`
        );
      }
      await serveStdio(new McpServer(host, { name: "mowa-mcp", version: VERSION }));
      return;
    }
    case "cases": {
      const host = await openHost(flags, false);
      const cases = host.listCases(Number(flags.limit ?? 50));
      print(cases.length ? cases.map((c) => printable(`${c.caseId}  ${c.state}  (step ${c.version}, ${c.workflow})`)).join("\n") : "No cases.");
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
      print(lines.map(printable).join("\n"));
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
      if (!(await host.storage.getSession(caseId))) fail(`no case '${caseId}'`, 1);
      const signer = await personSigner(host, flags, caseId, `take ${event} as ${flags.as}`);
      const named = flags.id ? `person:${flags.id}` : undefined;
      if (signer && named && named !== signer.actorId) fail(`--id names ${named}, but the key is for ${signer.actorId}`);
      const actorId = signer?.actorId ?? named ?? `person:${process.env.USER ?? "person"}`;
      // Actor ids are identifiers (kernel-spec.md, section 2.1; since 0.13).
      if (!/^[A-Za-z0-9._:\-]{1,128}$/.test(actorId)) {
        fail(`the actor id '${printable(actorId)}' must be 1 to 128 ASCII letters, digits, . _ : or - (pass --id)`);
      }
      const r = await host.propose({ caseId, event, actor: { type: flags.as, id: actorId }, payload, expect: flags.expect, signer });
      if (!r.ok) fail(`${r.code}: ${r.message}`, 1);
      const s = r.step;
      print(`Recorded step ${s.version}: ${s.event}, ${s.from ?? "start"} → ${s.to}${s.guardFailed ? " (conditions failed)" : ""}${signer ? `, signed by ${signer.actorId}` : ""}`);
      for (const e of s.effects) print(`  effect ${e.effectId} ${e.kind}: ${e.status}`);
      return;
    }
    case "confirm": {
      const host = await openHost(flags, false);
      const effectId = rest[0] ?? fail("confirm needs an effect id");
      const signer = await personSigner(host, flags, await effectCase(host, effectId), `confirm effect ${effectId}`);
      try {
        print({ confirmed: true, ...(signer ? { signedBy: signer.actorId } : {}), receipt: await host.confirmEffect(effectId, signer) });
      } catch (err) {
        fail((err as Error).message, 1);
      }
      return;
    }
    case "reject": {
      const host = await openHost(flags, false);
      const effectId = rest[0] ?? fail("reject needs an effect id");
      const signer = await personSigner(host, flags, await effectCase(host, effectId), `reject effect ${effectId}`);
      try {
        await host.rejectEffect(effectId, flags.reason ?? "Rejected by a person", signer);
        print(`Rejected ${effectId}${signer ? `, signed by ${signer.actorId}` : ""}.`);
      } catch (err) {
        fail((err as Error).message, 1);
      }
      return;
    }
    case "migrate": {
      if (rest.length === 0 || !flags.flow || !flags.map || !flags.as) {
        fail("migrate needs <caseId>... --flow new.flow.json --map mapping.json --as <ACTOR_TYPE>");
      }
      if (flags.as === AGENT_ACTOR_TYPE || flags.as === "SYSTEM") fail(`a migration is approved by a person or an operator, not ${flags.as}`);
      const readJson = (path: string, what: string): Record<string, unknown> => {
        try {
          const v: unknown = JSON.parse(readFileSync(resolve(path), "utf8"));
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
          return v as Record<string, unknown>;
        } catch (err) {
          fail(`cannot read ${what} ${path}: ${(err as Error).message}`);
        }
      };
      const newFlow = readJson(flags.flow, "flow");
      const mapping = readJson(flags.map, "mapping");
      let notAfter: number | undefined;
      if (flags["not-after"] !== undefined) {
        notAfter = Number(flags["not-after"]);
        if (!Number.isSafeInteger(notAfter)) fail("--not-after takes epoch milliseconds");
        if (flags.batch !== "true") fail("--not-after is for a batch (--batch)");
      }
      const host = await openHost(flags, false);
      const what = `migrate ${rest.length} case(s) to flow ${String(newFlow.id)}@${String(newFlow.version)}`;
      const signer = await personSigner(host, flags, rest.join(" "), what);
      const named = flags.id ? `person:${flags.id}` : undefined;
      if (signer && named && named !== signer.actorId) fail(`--id names ${named}, but the key is for ${signer.actorId}`);
      const actorId = signer?.actorId ?? named ?? `person:${process.env.USER ?? "person"}`;
      if (!/^[A-Za-z0-9._:\-]{1,128}$/.test(actorId)) {
        fail(`the actor id '${printable(actorId)}' must be 1 to 128 ASCII letters, digits, . _ : or - (pass --id)`);
      }
      const r = await host.migrate({
        caseIds: rest,
        newFlow,
        mapping,
        actor: { type: flags.as, id: actorId },
        signer,
        batch: flags.batch === "true",
        notAfter,
      });
      if (r.batch) print(`Signed batch ${r.batch.hash.slice(0, 12)}… over ${r.batch.size} case(s) as ${actorId}.`);
      let refused = 0;
      for (const x of r.results) {
        if (x.ok) {
          print(printable(`${x.caseId}: migrated, ${x.step.from ?? "?"} → ${x.step.to} (step ${x.step.version})${signer && !r.batch ? `, signed by ${signer.actorId}` : ""}`));
        } else {
          refused += 1;
          print(printable(`${x.caseId}: ${x.code === "HOST_ERROR" ? "failed" : "refused"}, ${x.code}: ${x.message}`));
        }
      }
      if (refused) process.exitCode = 1;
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
    case "person-key": {
      const [sub] = rest;
      if (sub === "create") {
        const name = flags.id ?? fail("person-key create needs --id <name> (the key is for person:<name>)");
        if (!/^[A-Za-z0-9_.-]{1,48}$/.test(name)) fail("--id may use A-Z a-z 0-9 . _ - (at most 48 characters)");
        const out = resolve(flags.out ?? join(homedir(), ".mowa", "person-key.json"));
        if (existsSync(out)) fail(`${out} exists; choose another --out (a key is never overwritten)`);
        const first = await passphrase(`Passphrase for person:${name} (at least ${MIN_PASSPHRASE} characters): `);
        if (process.env[UNATTENDED_ENV] !== "1" && (await askHidden("Type it again: ")) !== first) fail("the passphrases differ; no key was written", 1);
        let file;
        try {
          file = createPersonKey(`person:${name}`, first);
        } catch (err) {
          fail((err as Error).message, 1);
        }
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, JSON.stringify(file, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        process.stderr.write(
          `Wrote ${out}. Add this line to the host's people file, and give it to whoever verifies:\n`
        );
        print(trustLine(file));
        return;
      }
      if (sub === "show") {
        const keyPath = resolve(flags.key ?? join(homedir(), ".mowa", "person-key.json"));
        print(trustLine(readKeyFile(keyPath)));
        return;
      }
      fail("person-key needs 'create --id <name>' or 'show'");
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
