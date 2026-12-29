// @mowaos/mcp: protocol (both MCP eras over real stdio), the agent rules of the host
// contract, people acting from a second process on the same database, and the exported
// record verifying with @mowaos/verify.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { mcpSuite } from "@mowaos/mcp/conformance";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/cli.js");
const flowPath = resolve(here, "../examples/tool-guardrail.flow.json");
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test-agent", version: "1" },
};
const TRACE = "00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01";

/** A minimal MCP client over the server's stdio. */
function startServer(args) {
  const child = spawn(process.execPath, [cli, "serve", ...args, ...(args.includes("--example") ? [] : ["--allow-same-user"])], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  const stray = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      const w = waiting.get(msg.id);
      if (w) {
        waiting.delete(msg.id);
        w(msg);
      } else stray.push(msg);
    }
  });
  let next = 1;
  return {
    stray,
    raw(line) {
      child.stdin.write(line + "\n");
    },
    send(method, params, id = next++) {
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      });
    },
    async call(name, args = {}, meta = META) {
      const res = await this.send("tools/call", { name, arguments: args, _meta: meta });
      assert.ok(res.result, JSON.stringify(res));
      return res.result;
    },
    close() {
      child.stdin.end();
      return new Promise((r) => child.on("exit", r));
    },
  };
}

// The tests run the people's commands as a script would, without a terminal: that needs
// the explicit opt-out (the check itself is tested below).
function person(args, env = { MOWA_MCP_UNATTENDED: "1" }) {
  return execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

// The published MCP conformance suite, over stdio: each session is a mowa-mcp serve
// process on one shared database, and the person acts through the CLI.
{
  const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-suite-"));
  const db = join(dir, "suite.db");
  const facts = join(dir, "facts.json");
  mcpSuite("mowa-mcp serve over stdio", {
    agentId: "ai:suite-agent",
    connect: async () => {
      const s = startServer(["--flow", flowPath, "--facts", facts, "--db", db]);
      return {
        send: (method, params) => s.send(method, params),
        notify: async (method, params) => s.raw(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })),
        close: () => s.close(),
      };
    },
    setFacts: (f) => writeFileSync(facts, JSON.stringify(f)),
    personAct: async (caseId, event) => person(["act", caseId, event, "--as", "HUMAN", "--id", "alice", "--db", db, "--facts", facts]),
    personConfirm: async (effectId) => JSON.parse(person(["confirm", effectId, "--db", db])).receipt,
    exportBundle: async (caseId) => {
      const out = join(dir, `${caseId}.json`);
      person(["export", caseId, "--out", out, "--db", db]);
      return JSON.parse(readFileSync(out, "utf8"));
    },
  });
}

describe("stdio and CLI specifics", () => {
  const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-"));
  const db = join(dir, "case.db");
  let server;
  before(() => {
    server = startServer(["--flow", flowPath, "--db", db]);
  });
  after(() => server.close());

  it("answers bad JSON on stdio with a parse error", async () => {
    await server.send("ping", { _meta: META }); // the process is up and reading
    server.raw("{not json");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(server.stray.some((m) => m.error?.code === -32700));
  });

  it("stores the agent's trace id with the step, outside the hashes", async () => {
    const started = await server.call("mowa_start_case", {}, { ...META, traceparent: TRACE });
    const caseId = started.structuredContent.case.caseId;
    const { steps } = (await server.call("mowa_get_case", { caseId })).structuredContent;
    assert.equal(steps[0].traceparent, TRACE);
  });

  it("people cannot act as the agent", async () => {
    const started = await server.call("mowa_start_case");
    assert.throws(() => person(["act", started.structuredContent.case.caseId, "WITHDRAW", "--as", "AI", "--db", db]), /not as AI/);
  });
});

describe("a person's decision needs a person at a terminal; stored text cannot forge output", () => {
  const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-person-"));
  const db = join(dir, "case.db");
  const facts = join(dir, "facts.json");
  writeFileSync(facts, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }));
  let server;
  let caseId;
  before(async () => {
    server = startServer(["--flow", flowPath, "--facts", facts, "--db", db]);
    caseId = (await server.call("mowa_start_case")).structuredContent.case.caseId;
  });
  after(() => server.close());

  const bare = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, MOWA_MCP_UNATTENDED: "" }, stdio: ["pipe", "pipe", "pipe"] });

  it("without a terminal, act as a person, confirm and reject are refused, and nothing is recorded", async () => {
    const before = person(["show", caseId, "--db", db]);
    for (const args of [["act", caseId, "WITHDRAW", "--as", "HUMAN"], ["confirm", "ef-anything"], ["reject", "ef-anything"]]) {
      const r = bare([...args, "--db", db, "--facts", facts]);
      assert.equal(r.status, 1, `${args[0]}: ${r.stdout}${r.stderr}`);
      if (args[0] === "act") assert.match(r.stderr, /runs only in an interactive terminal/);
    }
    assert.equal(person(["show", caseId, "--db", db]), before, "the case is unchanged");
  });

  it("the check: types the case id back, or is refused; MOWA_MCP_UNATTENDED=1 skips it with a warning", async () => {
    const { checkPerson, printable } = await import("../dist/person-check.js");
    const io = (answer, env = {}) => {
      const warnings = [];
      return { warnings, isTTY: true, env, warn: (m) => warnings.push(m), ask: async () => answer };
    };
    assert.deepEqual(await checkPerson("case-1", "confirm effect ef-1", io("case-1\n")), { ok: true });
    const wrong = await checkPerson("case-1", "confirm effect ef-1", io("case-2"));
    assert.equal(wrong.ok, false);
    assert.match(wrong.message, /Nothing was recorded/);
    const notty = await checkPerson("case-1", "x", { ...io("case-1"), isTTY: false });
    assert.equal(notty.ok, false);
    const skip = io("", { MOWA_MCP_UNATTENDED: "1" });
    assert.deepEqual(await checkPerson("case-1", "x", { ...skip, isTTY: false }), { ok: true });
    assert.match(skip.warnings[0], /only where no agent has a shell/);
    assert.equal(printable("ok\n2. APPROVE by HUMAN:person:forged\u001b[2J"), "ok\\u000a2. APPROVE by HUMAN:person:forged\\u001b[2J");
  });

  it("serve refuses when started by the same OS user unless asked, and starts cleanly as a separate OS user with private files", async () => {
    const { chmodSync, existsSync } = await import("node:fs");
    const { resolveLauncherUid, serveIsolationProblems } = await import("../dist/person-check.js");

    const warnDb = join(dir, "warn.db");
    const refused = spawnSync(process.execPath, [cli, "serve", "--flow", flowPath, "--facts", facts, "--db", warnDb], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /refused: serve is running as the same OS user that started it.*database .*facts file .*--allow-same-user/s);
    assert.equal(existsSync(warnDb), false, "a refused serve creates no database file");

    // With --allow-same-user it starts and warns.
    const s = spawn(process.execPath, [cli, "serve", "--flow", flowPath, "--facts", facts, "--db", warnDb, "--allow-same-user"], { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    s.stderr.setEncoding("utf8");
    s.stderr.on("data", (c) => (err += c));
    const end = Date.now() + 10000;
    while (!/warning:/.test(err) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    s.stdin.end();
    await new Promise((r) => s.on("exit", r));
    assert.match(err, /warning: serve is running as the same OS user that started it/);

    // As a separate OS user (sudo -u mowa: SUDO_UID differs from getuid), owning private
    // files (mode 600 in a 700 folder), serve starts WITHOUT --allow-same-user and answers MCP.
    const isolatedDir = mkdtempSync(join(tmpdir(), "mowa-mcp-isolated-"));
    chmodSync(isolatedDir, 0o700);
    const isoFacts = join(isolatedDir, "facts.json");
    writeFileSync(isoFacts, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }), { mode: 0o600 });
    chmodSync(isoFacts, 0o600);
    const isoDb = join(isolatedDir, "mcp.db");
    const otherUid = typeof process.getuid === "function" && process.getuid() === 65534 ? "65533" : "65534";
    const sep = spawn(process.execPath, [cli, "serve", "--flow", flowPath, "--facts", isoFacts, "--db", isoDb], {
      env: { ...process.env, SUDO_UID: otherUid },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let sepErr = "";
    let sepOut = "";
    sep.stderr.setEncoding("utf8").on("data", (c) => (sepErr += c));
    sep.stdout.setEncoding("utf8").on("data", (c) => (sepOut += c));
    sep.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { _meta: META } }) + "\n");
    const waitPing = Date.now() + 10000;
    while (!sepOut.includes('"id":1') && Date.now() < waitPing) await new Promise((r) => setTimeout(r, 25));
    sep.stdin.end();
    const sepCode = await new Promise((r) => sep.on("exit", r));
    assert.equal(sepCode, 0, sepErr);
    assert.doesNotMatch(sepErr, /warning:/, "no false warning in the separated-user setup");

    // Group/world-writable files or folders are refused even when started as a separate OS user.
    chmodSync(isoFacts, 0o666);
    const openFacts = spawnSync(process.execPath, [cli, "serve", "--flow", flowPath, "--facts", isoFacts, "--db", isoDb], {
      encoding: "utf8",
      env: { ...process.env, SUDO_UID: otherUid },
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(openFacts.status, 2);
    assert.match(openFacts.stderr, /writable by group or others/);

    // Supervisor (systemd pid 1 uid 0 -> npx wrapper uid 999 -> node uid 999) and launcher-owned files.
    const procTable = new Map([
      [200, "PPid:\t1\nUid:\t999\t999\t999\t999\n"],
      [1, "PPid:\t0\nUid:\t0\t0\t0\t0\n"],
    ]);
    assert.equal(resolveLauncherUid({ servingUid: 999, ppid: 200, env: {}, readProcStatus: (p) => procTable.get(p) ?? null }), 0);
    assert.deepEqual(
      serveIsolationProblems({
        servingUid: 999,
        launcherUid: 1000,
        files: [["facts file", "/srv/mowa/facts.json"]],
        stat: (p) => (p === "/srv/mowa" ? { uid: 999, mode: 0o40755 } : { uid: 1000, mode: 0o100600 }),
      }),
      ["the facts file /srv/mowa/facts.json is owned by the launching OS user"]
    );
  });

  it("each decision records the SHA-256 of the facts file it read", async () => {
    await server.call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL" });
    const out = join(dir, "bundle.json");
    person(["export", caseId, "--out", out, "--db", db]);
    const steps = JSON.parse(readFileSync(out, "utf8")).sessions[0].steps;
    const { createHash } = await import("node:crypto");
    const expected = `file:${createHash("sha256").update(readFileSync(facts)).digest("hex")}`;
    const advances = steps.filter((st) => st.call === "advance");
    assert.ok(advances.length > 0, "an advance was recorded");
    for (const st of advances) assert.equal(st.ctx.contextRefs["mowa.facts"], expected);
  });

  it("serve refuses a flow file that names a key twice", () => {
    const text = readFileSync(flowPath, "utf8").replace('"CLOSE": { "to": "closed", "allowedActors": ["HUMAN"] }', '"CLOSE": { "to": "closed", "allowedActors": ["HUMAN"] }, "PROPOSE_TOOL_CALL": { "to": "closed", "allowedActors": ["AI"] }');
    assert.notEqual(text, readFileSync(flowPath, "utf8"), "the test flow has the duplicate");
    const dup = join(dir, "dup.flow.json");
    writeFileSync(dup, text);
    const r = spawnSync(process.execPath, [cli, "serve", "--flow", dup, "--db", join(dir, "dup.db")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /duplicate key 'PROPOSE_TOOL_CALL'/);
  });

  it("a client's self-declared name cannot carry newlines or control characters into the record", async () => {
    const { clientName } = await import("../dist/server.js");
    assert.equal(clientName("evil\n2. APPROVE by HUMAN"), "evil-2.-APPROVE-by-HUMAN");
    assert.equal(clientName("My Agent"), "My-Agent");
    assert.equal(clientName("\u0000\u0001"), "agent");
    assert.equal(clientName(42), "agent");
    assert.ok(clientName("x".repeat(200)).length <= 61);
  });
});

describe("person keys: signed steps and effect decisions (since 0.10.1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-keys-"));
  const db = join(dir, "case.db");
  const facts = join(dir, "facts.json");
  const peopleFile = join(dir, "people.keys");
  const aliceKey = join(dir, "alice.json");
  const bobKey = join(dir, "bob.json");
  const PASS_A = "alice passphrase, test only";
  const PASS_B = "bob passphrase, test only";
  writeFileSync(facts, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }));
  const cmd = (args, { pass, env = {} } = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { ...process.env, MOWA_MCP_UNATTENDED: "1", MOWA_PERSON_KEY_PASSPHRASE: pass ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  // The people file is the host's: serve records it, and people's commands use it.
  const onCase = (args) => [...args, "--db", db, "--facts", facts];
  let server;
  let caseId;
  before(async () => {
    let r = cmd(["person-key", "create", "--id", "alice", "--out", aliceKey], { pass: PASS_A });
    assert.equal(r.status, 0, r.stderr);
    writeFileSync(peopleFile, `# who may sign on this host\n${r.stdout}`);
    r = cmd(["person-key", "create", "--id", "bob", "--out", bobKey], { pass: PASS_B });
    assert.equal(r.status, 0, r.stderr);
    server = startServer(["--flow", flowPath, "--facts", facts, "--db", db, "--people", peopleFile]);
    caseId = (await server.call("mowa_start_case")).structuredContent.case.caseId;
    await server.call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL" });
  });
  after(() => server.close());

  it("people's commands use the people file serve recorded, never one they are given", () => {
    const own = join(dir, "own.keys");
    writeFileSync(own, readFileSync(peopleFile, "utf8"));
    const r = cmd(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", bobKey, "--db", db, "--facts", facts, "--people", own], { pass: PASS_B });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--people is the host's setting: give it to 'serve'/);
  });

  it("person-key create writes a private, encrypted key once, and prints the people-file line", async () => {
    const { statSync } = await import("node:fs");
    assert.equal(statSync(aliceKey).mode & 0o777, 0o600);
    const file = JSON.parse(readFileSync(aliceKey, "utf8"));
    assert.equal(file.type, "mowa.person-key/1");
    assert.equal(file.actorId, "person:alice");
    assert.ok(!readFileSync(aliceKey, "utf8").includes("PRIVATE KEY"), "no plain private key in the file");
    assert.match(readFileSync(peopleFile, "utf8"), /^person:alice=[A-Za-z0-9+/]{43}=$/m);
    assert.equal(cmd(["person-key", "show", "--key", aliceKey]).stdout.trim(), `person:alice=${file.publicKey}`);
    let r = cmd(["person-key", "create", "--id", "alice", "--out", aliceKey], { pass: PASS_A });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /never overwritten/);
    r = cmd(["person-key", "create", "--id", "carol", "--out", join(dir, "carol.json")], { pass: "short" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /at least 12 characters/);
  });

  it("with a people file, a person's step is refused unless signed by a listed key with its passphrase", () => {
    const before = cmd(["show", caseId, "--db", db]).stdout;
    const refusals = [
      [onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--id", "alice"]), {}, /must be signed with your key/],
      [onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", aliceKey]), { pass: "the wrong passphrase" }, /wrong passphrase/],
      [onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", bobKey]), { pass: PASS_B }, /PERSON_KEY_UNTRUSTED/],
      [onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", aliceKey, "--id", "mallory"]), { pass: PASS_A }, /key is for person:alice/],
      [onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", aliceKey]), { pass: PASS_A, env: { MOWA_MCP_UNATTENDED: "" } }, /typed in an interactive terminal/],
    ];
    for (const [args, opts, why] of refusals) {
      const r = cmd(args, opts);
      assert.equal(r.status === 0, false, `${args.join(" ")}: ${r.stdout}`);
      assert.match(r.stderr, why);
    }
    assert.equal(cmd(["show", caseId, "--db", db]).stdout, before, "nothing was recorded");
  });

  it("a signed step and a signed confirm; the export verifies with --require-person-signatures", async () => {
    let r = cmd(onCase(["act", caseId, "APPROVE_CALL", "--as", "HUMAN", "--key", aliceKey]), { pass: PASS_A });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Recorded step 2: APPROVE_CALL, proposed → executed, signed by person:alice/);
    const effectId = r.stdout.match(/effect (\S+) call_tool: AWAIT_CONFIRMATION/)[1];

    r = cmd(onCase(["confirm", effectId]));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must be signed with your key/);
    r = cmd(onCase(["confirm", effectId, "--key", bobKey]), { pass: PASS_B });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /PERSON_KEY_UNTRUSTED/);
    r = cmd(onCase(["confirm", effectId, "--key", aliceKey]), { pass: PASS_A });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).signedBy, "person:alice");

    const { DatabaseSync } = await import("node:sqlite");
    const rows = new DatabaseSync(db).prepare("SELECT json FROM effect_signatures").all().map((x) => JSON.parse(x.json));
    assert.equal(rows.length, 1, "only the confirm that applied is kept");
    const verify = await import("@mowaos/verify");
    const [[actorId, pub]] = verify.parsePeopleFile(readFileSync(peopleFile, "utf8"));
    const key = await verify.personKey(actorId, pub);
    const out = join(dir, "bundle.json");
    cmd(["export", caseId, "--out", out, "--db", db]);
    const bundle = JSON.parse(readFileSync(out, "utf8"));
    const transitionId = bundle.sessions[0].steps[2].commit.audit.transitionId;
    assert.equal(await verify.checkPersonSignature(key, verify.effectDecisionMessage(effectId, "CONFIRM", transitionId), rows[0].signature), true);

    const signedStep = bundle.sessions[0].steps[2];
    assert.equal(signedStep.event.actor.id, "person:alice");
    assert.equal(signedStep.ctx.contextRefs["mowa.personKey"], key.keyId);
    // The bundle carries the signed confirm, and the verifier checks it.
    assert.deepEqual(
      bundle.effectDecisions.map((d) => [d.effectId, d.decision, d.by, d.personKey]),
      [[effectId, "CONFIRM", "person:alice", key.keyId]]
    );
    r = cmd(["verify", out, "--people", peopleFile, "--require-person-signatures"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^PEOPLE SIGNED \(required\): 1 step\(s\) by people.*; 1 confirm\/reject decision\(s\), each signed\.$/m);
    const stripped = join(dir, "stripped.json");
    const { personSig: _sig, ...unsignedConfirm } = bundle.effectDecisions[0];
    writeFileSync(stripped, JSON.stringify({ ...bundle, effectDecisions: [unsignedConfirm] }));
    r = cmd(["verify", stripped, "--people", peopleFile, "--require-person-signatures"]);
    assert.equal(r.status, 1, "a confirm without its signature fails a verifier that requires signatures");
    assert.match(r.stderr, /CONFIRM of effect .* by person:alice: MALFORMED/);

    // Omitting effectDecisions altogether (or confirming in SQLite without a decision row) is caught via effectStatuses.
    const omitted = join(dir, "omitted.json");
    const { effectDecisions: _dec, ...noDecisions } = bundle;
    writeFileSync(omitted, JSON.stringify(noDecisions));
    r = cmd(["verify", omitted, "--people", peopleFile, "--require-person-signatures"]);
    assert.equal(r.status, 1, "leaving a confirmed effect's decision out of the bundle fails");
    assert.match(r.stderr, /CONFIRM of effect .* by \?: UNDECIDED/);
  });

  it("an agent's step is never signed, and an agent cannot pass a person's key over MCP", async () => {
    const tools = (await server.send("tools/list", { _meta: META })).result.tools;
    for (const t of tools) assert.ok(!JSON.stringify(t.inputSchema).includes("signer") && !JSON.stringify(t.inputSchema).includes("key\""), `${t.name} takes no key`);
  });
});

describe("McpServer with a fixed actor (since 0.9.0)", () => {
  it("records the host's actor, ignoring the client's self-declared name; refuses a non-AI actor", async () => {
    const emit = process.emitWarning;
    process.emitWarning = (w, ...rest) => {
      if (String(w instanceof Error ? w.message : w).includes("SQLite")) return;
      emit.call(process, w, ...rest);
    };
    const { DatabaseSync } = await import("node:sqlite");
    const { loadKernel } = await import("@mowaos/kernel");
    const { AgentHost, McpServer } = await import("../dist/index.js");
    const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-"));
    const host = await AgentHost.open({ db: new DatabaseSync(join(dir, "fixed.db")), kernel: await loadKernel(), flow: JSON.parse(readFileSync(flowPath, "utf8")) });
    const server = new McpServer(host, { name: "remote", version: "1" }, { actor: { type: "AI", id: "ai:agent-7" } });
    const spoof = { ...META, "io.modelcontextprotocol/clientInfo": { name: "totally-a-person", version: "1" } };
    const res = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mowa_start_case", arguments: {}, _meta: spoof } });
    const caseId = res.result.structuredContent.case.caseId;
    const history = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mowa_get_case", arguments: { caseId }, _meta: spoof } });
    assert.equal(history.result.structuredContent.steps[0].actor, "AI:ai:agent-7");
    assert.throws(() => new McpServer(host, { name: "x", version: "1" }, { actor: { type: "HUMAN", id: "person:x" } }), /always acts as AI/);
    assert.throws(() => new McpServer(host, { name: "x", version: "1" }, { actor: { type: "AI", id: "bad id with spaces" } }), /fixed actor id/);
  });
});

describe("storage", () => {
  it("two writers racing on one case: exactly one commits, the other gets STALE", async () => {
    // Same filter as the CLI: node:sqlite's "experimental" warning is noise in the test log.
    const emit = process.emitWarning;
    process.emitWarning = (w, ...rest) => {
      if (String(w instanceof Error ? w.message : w).includes("SQLite")) return;
      emit.call(process, w, ...rest);
    };
    const { DatabaseSync } = await import("node:sqlite");
    const { loadKernel } = await import("@mowaos/kernel");
    const { AgentHost } = await import("../dist/index.js");
    const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-"));
    const file = join(dir, "race.db");
    const flow = JSON.parse(readFileSync(flowPath, "utf8"));
    const kernel = await loadKernel();
    const factsPath = join(dir, "facts.json");
    writeFileSync(factsPath, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }));
    // Two hosts with their own connections: like the agent's server and a second process.
    const a = await AgentHost.open({ db: new DatabaseSync(file), kernel, flow, factsPath });
    const b = await AgentHost.open({ db: new DatabaseSync(file), kernel, factsPath });
    const actor = { type: "AI", id: "ai:race" };
    const started = await a.startCase({ actor });
    const { caseId, expect } = started.case;
    const results = await Promise.all([
      a.propose({ caseId, event: "PROPOSE_TOOL_CALL", actor, expect }),
      b.propose({ caseId, event: "PROPOSE_TOOL_CALL", actor, expect }),
    ]);
    assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
    assert.equal(results.find((r) => !r.ok).code, "STALE");
    assert.equal((await a.storage.getSteps(caseId)).length, 2, "one start, one proposal: the case never forks");
  });

  it("'expect' holds for simultaneous proposals on a move that returns to the same state, in one process or two", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { loadKernel } = await import("@mowaos/kernel");
    const { AgentHost } = await import("../dist/index.js");
    const kernel = await loadKernel();
    const flow = {
      id: "test.notes", version: "1", status: "ACTIVE", startNode: "open", startActors: ["AI"], effectiveFrom: 0,
      nodes: {
        open: { id: "open", type: "t", tier: "T1", transitions: { NOTE: { to: "open", allowedActors: ["AI", "HUMAN"] }, CLOSE: { to: "closed", allowedActors: ["HUMAN"] } } },
        closed: { id: "closed", type: "t", tier: "T0", terminal: true },
      },
    };
    const file = join(mkdtempSync(join(tmpdir(), "mowa-mcp-")), "notes.db");
    const a = await AgentHost.open({ db: new DatabaseSync(file), kernel, flow });
    const b = await AgentHost.open({ db: new DatabaseSync(file), kernel });
    const actor = { type: "AI", id: "ai:notes" };
    for (const second of [a, b]) {
      const { caseId, expect } = (await a.startCase({ actor })).case;
      const note = (host, n) => host.propose({ caseId, event: "NOTE", actor, expect, payload: { n } });
      const results = await Promise.all([note(a, 1), note(second, 2)]);
      assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
      const refused = results.find((r) => !r.ok);
      assert.equal(refused.code, "STALE");
      assert.equal(refused.current.version, 1, "the refusal shows the case as it is now");
      assert.equal((await a.storage.getSteps(caseId)).length, 2);
    }

    // A person's signature covers the state they acted on, so it holds that state even without 'expect'.
    const { caseId } = (await a.startCase({ actor })).case;
    const alice = { type: "HUMAN", id: "person:alice" };
    const signer = { actorId: alice.id, keyId: "0".repeat(64), sign: () => Buffer.alloc(64).toString("base64") };
    const signed = await Promise.all([1, 2].map((n) => a.propose({ caseId, event: "NOTE", actor: alice, signer, payload: { n } })));
    assert.deepEqual(signed.map((r) => (r.ok ? "OK" : r.code)).sort(), ["OK", "STALE"]);
  });
});

describe("the host fails around a commit: the answer never hides a recorded step", () => {
  const actor = { type: "AI", id: "ai:t" };
  let AgentHost, McpServer, DatabaseSync, kernel, flow, factsPath, logged, write;
  before(async () => {
    ({ DatabaseSync } = await import("node:sqlite"));
    ({ AgentHost, McpServer } = await import("../dist/index.js"));
    kernel = await (await import("@mowaos/kernel")).loadKernel();
    flow = JSON.parse(readFileSync(flowPath, "utf8"));
    factsPath = join(mkdtempSync(join(tmpdir(), "mowa-mcp-")), "facts.json");
    writeFileSync(factsPath, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }));
    write = process.stderr.write;
    process.stderr.write = (text) => ((logged += text), true);
  });
  after(() => {
    process.stderr.write = write;
  });
  const open = () => ((logged = ""), AgentHost.open({ db: new DatabaseSync(":memory:"), kernel, flow, factsPath }));
  const locked = () => {
    throw new Error("database is locked at /secret/case.db");
  };
  /** Breaks one storage method as soon as a commit has been written. */
  const breakAfterCommit = (host, method) => {
    const commit = host.storage.atomicCommit.bind(host.storage);
    host.storage.atomicCommit = async (...args) => {
      await commit(...args);
      host.storage[method] = locked;
    };
    return () => {
      delete host.storage.atomicCommit;
      delete host.storage[method];
    };
  };
  const tool = async (host, name, args) => {
    const r = await new McpServer(host).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { ...META, traceparent: TRACE } } });
    assert.equal(r.error, undefined, JSON.stringify(r.error));
    return r.result;
  };
  const recorded = (r, caseId, version) => {
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.code, "HOST_ERROR");
    assert.match(r.content[0].text, /was recorded.*Do not send it again/);
    assert.doesNotMatch(JSON.stringify(r), /othing was recorded|secret|locked/);
    assert.match(logged, /database is locked/);
    const { details } = r.structuredContent;
    assert.deepEqual([details.recorded, details.caseId, details.version], [true, caseId ?? details.caseId, version]);
    return details;
  };

  it("propose and start say that the step was recorded, with the case id", async () => {
    const host = await open();
    let repair = breakAfterCommit(host, "outboxForSession");
    const started = recorded(await tool(host, "mowa_start_case", {}), undefined, 0);
    repair();
    const { expect } = await host.getCase(started.caseId, "AI");
    assert.equal(expect, started.resultHash);

    repair = breakAfterCommit(host, "outboxForSession");
    const proposed = recorded(await tool(host, "mowa_propose", { caseId: started.caseId, event: "PROPOSE_TOOL_CALL", expect }), started.caseId, 1);
    repair();
    const { steps } = await host.history(started.caseId);
    assert.deepEqual(steps.map((s) => s.event), ["CASE_STARTED", "PROPOSE_TOOL_CALL"]);
    assert.equal(steps[1].resultHash, proposed.resultHash);
  });

  it("a trace or an effect that cannot be saved does not turn a recorded step into an error", async () => {
    for (const method of ["saveStepMeta", "getPendingOutbox"]) {
      const host = await open();
      breakAfterCommit(host, method);
      const r = await tool(host, "mowa_start_case", {});
      assert.equal(r.structuredContent.ok, true, method);
      assert.match(logged, /is recorded, but/);
    }
  });

  it("a commit that fails with an unknown outcome is not reported as 'nothing was recorded'", async () => {
    const host = await open();
    host.storage.atomicCommit = async () => locked();
    const r = await tool(host, "mowa_start_case", {});
    assert.equal(r.structuredContent.code, "HOST_ERROR");
    assert.match(r.structuredContent.message, /not known whether the step was recorded/);
    assert.doesNotMatch(JSON.stringify(r), /secret|locked/);
  });

  it("a confirm or reject that applied says so when its signature or receipt fails", async () => {
    for (const [call, method, status] of [["confirmEffect", "saveEffectSignature", "DISPATCHED"], ["confirmEffect", "getAudit", "DISPATCHED"], ["rejectEffect", "saveEffectSignature", "REJECTED"]]) {
      const host = await open();
      const { caseId } = (await host.startCase({ actor })).case;
      await host.propose({ caseId, event: "PROPOSE_TOOL_CALL", actor });
      const { step } = await host.propose({ caseId, event: "APPROVE_CALL", actor: { type: "HUMAN", id: "person:p" } });
      const { effectId } = step.effects[0];
      host.storage[method] = locked;
      await assert.rejects(call === "confirmEffect" ? host.confirmEffect(effectId) : host.rejectEffect(effectId, "no"), (err) => /is (confirmed|rejected), but/.test(err.message) && !/secret/.test(err.message));
      assert.equal((await host.storage.getOutbox(effectId)).status, status, `${call} with ${method} failing`);
    }
  });
});

describe("first run: try, verify, serve --example", () => {
  const exec = (script, args) => {
    try {
      const stdout = execFileSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      return { code: err.status, stdout: err.stdout, stderr: err.stderr };
    }
  };
  const run = (args) => exec(cli, args);

  it("try runs the whole loop with no setup, and its bundles verify PASS and FAIL", () => {
    const r = run(["try", "--full"]);
    assert.equal(r.code, 0, r.stderr);
    for (const line of [
      "blocked: the host's budget check says FAIL",
      "refused UNAUTHORIZED: only a person may dismiss",
      "refused UNAUTHORIZED: an agent can propose, never approve",
      "PASS: 5 steps replayed",
      "FAIL at step 1",
      "rewind to step 1 and replay it",
      "only a SUPERVISOR may approve: step 4 APPROVE_CALL by HUMAN → refused UNAUTHORIZED (recorded: executed)\n",
      "drop the budget check: step 1 PROPOSE_TOOL_CALL by AI → proposed (recorded: blocked); later steps not compared",
    ]) {
      assert.ok(r.stdout.includes(line), `missing: ${line}\n${r.stdout}`);
    }
    assert.ok(!r.stdout.includes("-- --- .-- .- --- ..."), "the sign-off line appears only in a terminal, never in piped output");
    const bundle = r.stdout.match(/verify (\S+bundle\.json)/)[1];
    const edited = r.stdout.match(/verify (\S+bundle-edited\.json)/)[1];

    const ok = run(["verify", bundle]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /^PASS \(internal consistency only\): 1 session\(s\), 5 step\(s\), 1 flow\(s\) verified/);
    const bad = run(["verify", edited]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^FAIL: \d+ verification error\(s\) found\./);
    assert.match(bad.stderr, /step=1/);
    // Same verdict as the standalone verifier.
    const standalone = resolve(here, "../../verify/dist/cli.js");
    assert.equal(exec(standalone, [bundle]).code, 0);
    const alone = exec(standalone, [edited]);
    assert.equal(alone.code, 1);
    assert.equal(alone.stderr, bad.stderr, "same report as npx @mowaos/verify");
  });

  it("verify refuses a missing file with exit code 2", () => {
    const r = run(["verify", join(tmpdir(), "no-such-bundle.json")]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /cannot read bundle/);
  });

  it("serve --example serves the example flow; --example and --flow together are refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-"));
    const server = startServer(["--example", "--db", join(dir, "e.db")]);
    const started = await server.call("mowa_start_case");
    assert.equal(started.structuredContent.case.workflow.startsWith("example.agent-tool-guardrail"), true);
    await server.close();
    const both = run(["serve", "--example", "--flow", flowPath]);
    assert.equal(both.code, 2);
    assert.match(both.stderr, /--flow or --example, not both/);
  });
});

describe("anchors: import, list, export, verify", () => {
  const V = JSON.parse(readFileSync(resolve(here, "../../../docs/vectors/anchor.json"), "utf8"));
  const ORIGIN = V.testKey.trust.origin;
  const KEY = V.testKey.trust.publicKey;
  const exec = (args) => {
    try {
      const stdout = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      return { code: err.status, stdout: err.stdout, stderr: err.stderr };
    }
  };

  it("a person imports an issued anchor; the export carries it; verify checks it with the new flags", async () => {
    const { canon } = await import("@mowaos/verify");
    const { createHash, createPrivateKey, sign } = await import("node:crypto");
    const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-anchors-"));
    const db = join(dir, "a.db");

    // A real case, started and moved on by the agent over MCP.
    const server = startServer(["--flow", flowPath, "--db", db, "--facts", join(here, "../examples/facts.json")]);
    const started = await server.call("mowa_start_case");
    const caseId = started.structuredContent.case.caseId;
    await server.call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", payload: { tool: "t" } });
    await server.close();
    const bundlePath = join(dir, "plain.json");
    assert.equal(exec(["export", caseId, "--out", bundlePath, "--db", db]).code, 0);
    const plain = JSON.parse(readFileSync(bundlePath, "utf8"));
    const last = plain.sessions[0].steps.at(-1).commit;

    // An issuer's anchor for the final step: a two-leaf tree, signed with the test key.
    const sha = (...p) => createHash("sha256").update(Buffer.concat(p.map((x) => Buffer.from(x)))).digest();
    const entry = { type: "mowa.anchor-leaf/1", sessionId: caseId, version: last.newSession.version, resultHash: last.audit.resultHash };
    const other = Buffer.from(canon({ type: "mowa.anchor-leaf/1", sessionId: "other", version: 0, resultHash: "a".repeat(64) }));
    const [l0, l1] = [sha([0], Buffer.from(canon(entry))), sha([0], other)];
    const checkpoint = { type: "mowa.anchor-checkpoint/1", origin: ORIGIN, treeSize: 2, rootHash: sha([1], l0, l1).toString("hex"), time: 1_000 };
    const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(V.testKey.seed, "hex")]), format: "der", type: "pkcs8" });
    const anchor = {
      ...entry, type: "mowa.anchor/1", leafIndex: 0, inclusionPath: [l1.toString("hex")], checkpoint,
      signatures: [{ keyId: V.testKey.keyId, signature: sign(null, Buffer.from(canon(checkpoint)), priv).toString("base64") }],
    };
    const anchorsPath = join(dir, "anchors.json");
    writeFileSync(anchorsPath, JSON.stringify([anchor]));

    // Import: inclusion checked always, the signature too with --trust; re-import is a no-op.
    let r = exec(["anchors", "import", anchorsPath, "--db", db, "--trust", `${ORIGIN}=${KEY}`]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Imported 1 anchor\(s\)\.$/m);
    r = exec(["anchors", "import", anchorsPath, "--db", db]);
    assert.match(r.stdout, /Imported 0 anchor\(s\); 1 already stored\. Signatures were not checked/);
    r = exec(["anchors", "list", caseId, "--db", db]);
    assert.match(r.stdout, new RegExp(`step ${entry.version}  1970-01-01T00:00:01.000Z  ${ORIGIN.replace(/[./]/g, "\\$&")}  tree 2, leaf 0`));

    // Bad anchors never reach the database.
    const broken = join(dir, "broken.json");
    writeFileSync(broken, JSON.stringify([{ ...anchor, inclusionPath: ["b".repeat(64)] }]));
    r = exec(["anchors", "import", broken, "--db", db]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /anchor 0 not imported: The anchor's leaf does not lead to the checkpoint's root/);
    const { generateKeyPairSync } = await import("node:crypto");
    const stranger = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
    r = exec(["anchors", "import", anchorsPath, "--db", db, "--trust", `${ORIGIN}=${stranger}`]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No signature by a key trusted/);

    // Export carries the anchor; verify reads the flags like mowa-verify, flag before path included.
    const anchoredPath = join(dir, "anchored.json");
    assert.equal(exec(["export", caseId, "--out", anchoredPath, "--db", db]).code, 0);
    assert.equal(JSON.parse(readFileSync(anchoredPath, "utf8")).anchors.length, 1);
    r = exec(["verify", "--require-anchor=final", anchoredPath, "--trust", `${ORIGIN}=${KEY}`]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^PASS: /);
    assert.match(r.stdout, /^ANCHORED \(required at the final step\)$/m);
    r = exec(["verify", anchoredPath]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /NOT CHECKED: Anchors are present, but no trusted key was given/);
    r = exec(["verify", "--require-anchor", anchoredPath]);
    assert.equal(r.code, 1, "required but not checkable");
    r = exec(["verify", anchoredPath, "--trust", `${ORIGIN}=${KEY}`, "--require-anchor", "--max-anchor-age", "1d"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /older than the allowed age/);
    r = exec(["verify", anchoredPath, "--max-anchor-age", "1d"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /needs --require-anchor/);
    // The same report as mowa-verify, line for line.
    const standalone = spawnSync(process.execPath, [resolve(here, "../../verify/dist/cli.js"), anchoredPath, "--trust", `${ORIGIN}=${KEY}`], { encoding: "utf8" });
    const ours = spawnSync(process.execPath, [cli, "verify", anchoredPath, "--trust", `${ORIGIN}=${KEY}`], { encoding: "utf8" });
    assert.equal(ours.stdout, standalone.stdout);
    assert.equal(ours.stderr, standalone.stderr);
  });
});

describe("try's sign-off line", () => {
  const hasScript = spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;
  it("prints in a terminal, and not with NO_COLOR", { skip: !hasScript && "needs util-linux script for a pseudo-terminal" }, () => {
    const inTerminal = (env) => spawnSync("script", ["-qec", `"${process.execPath}" "${cli}" try`, "/dev/null"], { encoding: "utf8", env }).stdout;
    const env = { ...process.env };
    delete env.NO_COLOR;
    assert.ok(inTerminal(env).includes("-- --- .-- .- --- ..."), "missing in a terminal");
    assert.ok(!inTerminal({ ...env, NO_COLOR: "1" }).includes("-- --- .-- .- --- ..."), "present with NO_COLOR");
  });
});

describe("output to a reader that closes early (mowa-mcp … | head)", () => {
  it("exits quietly with the command's own exit code, no EPIPE stack trace", async () => {
    const r = execFileSync(process.execPath, [cli, "try"], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const good = r.match(/verify (\S+bundle\.json)/)[1];
    const edited = r.match(/verify (\S+bundle-edited\.json)/)[1];
    const closedEarly = (args) =>
      new Promise((done) => {
        const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.destroy(); // the reader is gone before anything is written
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
        child.on("exit", (code) => done({ code, stderr }));
      });
    const ok = await closedEarly(["verify", good]);
    assert.equal(ok.code, 0);
    assert.equal(ok.stderr, "");
    const bad = await closedEarly(["verify", edited]);
    assert.equal(bad.code, 1, "a failed check still exits 1");
    assert.doesNotMatch(bad.stderr, /EPIPE|at .*cli\.js/);
    assert.match(bad.stderr, /^FAIL: /, "the failure report still reaches stderr");
    const help = await closedEarly(["help"]);
    assert.equal(help.code, 0);
    assert.equal(help.stderr, "");
  });
});
