// mowa-mcp migrate (docs/migration.md, section 4; since 0.15): people move cases to a new
// flow version, signed per case or by one operator batch; the exported record replays the
// migration and its approval checks with @mowaos/verify, also through `mowa-mcp verify`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { flowHashOf, mappingHashOf } from "@mowaos/verify";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../dist/cli.js");
const flowPath = resolve(here, "../examples/tool-guardrail.flow.json");
const oldFlow = JSON.parse(readFileSync(flowPath, "utf8"));
const FORMAT = "mowa.record/1-draft.3";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test-agent", version: "1" },
};

/** A minimal MCP client over the server's stdio: enough to start and propose. */
function startServer(args) {
  const child = spawn(process.execPath, [cli, "serve", ...args, "--allow-same-user"], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  let buffer = "";
  let next = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  return {
    async call(name, args = {}) {
      const id = next++;
      const res = await new Promise((r) => {
        waiting.set(id, r);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: META } }) + "\n");
      });
      return res.result.structuredContent;
    },
    close() {
      child.stdin.end();
      return new Promise((r) => child.on("exit", r));
    },
  };
}

describe("mowa-mcp migrate", () => {
  const dir = mkdtempSync(join(tmpdir(), "mowa-mcp-migrate-"));
  const db = join(dir, "case.db");
  const facts = join(dir, "facts.json");
  const peopleFile = join(dir, "people.keys");
  const aliceKey = join(dir, "alice.json");
  const opsKey = join(dir, "ops.json");
  const PASS_A = "alice passphrase, test only";
  const PASS_O = "ops passphrase, test only";
  writeFileSync(facts, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": "PASS" }));
  const cmd = (args, { pass = "", env = {} } = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { ...process.env, MOWA_MCP_UNATTENDED: "1", MOWA_PERSON_KEY_PASSPHRASE: pass, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  const newFlow = { ...structuredClone(oldFlow), version: "2" };
  newFlow.description = "Version 2: the same flow, for the migration test.";
  const mapping = {
    type: "mowa.migration-mapping/1-draft",
    from: { flowHash: flowHashOf(oldFlow), format: FORMAT },
    to: { flowHash: flowHashOf(newFlow), format: FORMAT },
    states: { waiting: "waiting", proposed: "proposed", blocked: "blocked", executed: "executed" },
  };
  const newFlowPath = join(dir, "v2.flow.json");
  const mapPath = join(dir, "mapping.json");
  writeFileSync(newFlowPath, JSON.stringify(newFlow));
  writeFileSync(mapPath, JSON.stringify(mapping));
  const cases = [];
  let alicePub;
  let opsPub;

  before(async () => {
    let r = cmd(["person-key", "create", "--id", "alice", "--out", aliceKey], { pass: PASS_A });
    assert.equal(r.status, 0, r.stderr);
    alicePub = r.stdout.trim();
    r = cmd(["person-key", "create", "--id", "ops", "--out", opsKey], { pass: PASS_O });
    assert.equal(r.status, 0, r.stderr);
    opsPub = r.stdout.trim();
    writeFileSync(peopleFile, `${alicePub}\n${opsPub}\n`);
    const server = startServer(["--flow", flowPath, "--facts", facts, "--db", db, "--people", peopleFile]);
    for (let i = 0; i < 4; i += 1) {
      const id = (await server.call("mowa_start_case")).case.caseId;
      if (i % 2 === 1) await server.call("mowa_propose", { caseId: id, event: "PROPOSE_TOOL_CALL" });
      cases.push(id);
    }
    await server.close();
  });

  const migrate = (ids, extra, pass) => cmd(["migrate", ...ids, "--flow", newFlowPath, "--map", mapPath, "--as", "HUMAN", "--db", db, ...extra], { pass });

  it("refuses agents, unsigned steps on a host with a people file, and a missing mapping", () => {
    let r = cmd(["migrate", cases[0], "--flow", newFlowPath, "--map", mapPath, "--as", "AI", "--db", db]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not AI/);
    r = migrate([cases[0]], ["--id", "alice"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must be signed with your key/);
    r = cmd(["migrate", cases[0], "--flow", newFlowPath, "--as", "HUMAN", "--db", db]);
    assert.equal(r.status, 2);
  });

  it("a person signs each case; an operator signs one batch over the rest; the record verifies", () => {
    let r = migrate([cases[0]], ["--key", aliceKey], PASS_A);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /migrated, waiting → waiting \(step 1\), signed by person:alice/);

    r = migrate(cases.slice(1), ["--key", opsKey, "--batch"], PASS_O);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Signed batch [0-9a-f]{12}… over 3 case\(s\) as person:ops/);
    assert.equal((r.stdout.match(/: migrated,/g) ?? []).length, 3);

    // A case cannot be migrated twice to the same flow: the kernel refuses it.
    r = migrate([cases[0]], ["--key", aliceKey], PASS_A);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /refused, WORKFLOW_MISMATCH/);

    const out = join(dir, "bundle.json");
    r = cmd(["export", ...cases, "--db", db, "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const bundle = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(Object.keys(bundle.mappings), [mappingHashOf(mapping)]);
    assert.equal(Object.keys(bundle.migrationBatches).length, 1);
    assert.equal(bundle.sessions[1].steps.at(-1).call, "migrate");

    // Approved: alice by her person key; ops's batch by the same line given as an operator key.
    const opsAsOperator = opsPub;
    r = cmd(["verify", out, "--people", alicePub, "--operators", opsAsOperator, "--require-migration-approval"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /MIGRATIONS APPROVED .*: 4 migration step\(s\)/);
    const standalone = spawnSync(process.execPath, [resolve(here, "../../verify/dist/cli.js"), out, "--people", alicePub, "--operators", opsAsOperator, "--json"], { encoding: "utf8" });
    const report = JSON.parse(standalone.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.migrations.batches[0].size, 3);

    // Without the operator's key, the batch is not evidence, and the requirement fails.
    r = cmd(["verify", out, "--people", alicePub, "--require-migration-approval"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MIGRATIONS FAIL \(required\)/);
  });

  it("a case that changed after the approval is STALE, in one process or two; the others in the batch go on", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { loadKernel } = await import("@mowaos/kernel");
    const { AgentHost, unlockPersonKey, parsePersonKeyFile } = await import("../dist/index.js");
    const kernel = await loadKernel();
    const signer = unlockPersonKey(parsePersonKeyFile(readFileSync(aliceKey, "utf8")), PASS_A);
    const agent = { type: "AI", id: "ai:t" };
    const operator = { type: "HUMAN", id: signer.actorId };
    for (const how of [{ signer }, { signer, batch: true }, {}]) {
      for (const processes of [1, 2]) {
        const file = join(mkdtempSync(join(tmpdir(), "mowa-mcp-migrate-")), "race.db");
        const host = await AgentHost.open({ db: new DatabaseSync(file), kernel, flow: oldFlow, factsPath: facts });
        const other = processes === 1 ? host : await AgentHost.open({ db: new DatabaseSync(file), kernel, factsPath: facts });
        const changed = (await host.startCase({ actor: agent })).case.caseId;
        const quiet = (await host.startCase({ actor: agent })).case.caseId;
        // The agent acts right after migrate has read the cases, before it approves this one.
        const view = host.view.bind(host);
        host.view = async (...args) => {
          host.view = view;
          assert.equal((await other.propose({ caseId: changed, event: "PROPOSE_TOOL_CALL", actor: agent })).ok, true);
          return view(...args);
        };
        const { results } = await host.migrate({ caseIds: [changed, quiet], newFlow, mapping, actor: operator, ...how });
        assert.deepEqual(results.map((r) => (r.ok ? "OK" : r.code)), ["STALE", "OK"]);
        assert.equal(results[0].current.state, "proposed", "the refusal shows the case as it is now");
        const steps = async (id) => (await host.history(id)).steps.map((s) => s.event);
        assert.deepEqual(await steps(changed), ["CASE_STARTED", "PROPOSE_TOOL_CALL"]);
        assert.deepEqual(await steps(quiet), ["CASE_STARTED", "mowa.migrate"]);
        // Read again and approved again, it goes through.
        assert.equal((await host.migrate({ caseIds: [changed], newFlow, mapping, actor: operator, ...how })).results[0].ok, true);
        if (how.signer) {
          const { verifyBundle, personKey, operatorKey } = await import("@mowaos/verify");
          const raw = JSON.parse(readFileSync(aliceKey, "utf8")).publicKey;
          const keys = { people: [await personKey(signer.actorId, raw)], operators: [await operatorKey(signer.actorId, raw)] };
          const report = await verifyBundle(await host.exportBundle([changed, quiet]), { ...keys, requireMigrationApproval: true });
          assert.deepEqual(report.errors, []);
        }
      }
    }
  });

  it("the preview of the same move is a dry run of the kernel's migrate", () => {
    const fresh = join(dir, "fresh.db");
    const server = startServer(["--flow", flowPath, "--facts", facts, "--db", fresh]);
    return server.call("mowa_start_case").then(async ({ case: c }) => {
      await server.close();
      const out = join(dir, "fresh.json");
      assert.equal(cmd(["export", c.caseId, "--db", fresh, "--out", out]).status, 0);
      const r = spawnSync(process.execPath, [resolve(here, "../../verify/dist/cli.js"), "migrate-preview", "--flow", newFlowPath, "--map", mapPath, out], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^PASS \(dry run\): 1 open case/);
    });
  });
});
