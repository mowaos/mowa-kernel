/**
 * MCP conformance suite for a MO·WA host (since 0.9.0): the protocol, and the host
 * contract's rules for agents (docs/host-contract.md, section 7), over any transport.
 * Published as `@mowaos/mcp/conformance`. `mowa-mcp serve` runs it over stdio; a remote
 * server runs it over HTTP. It uses node:test, so it runs under `node --test`.
 *
 * The host must serve the example flow (EXAMPLE_FLOW: an agent's tool call, policy
 * checks, a person's approval) for new cases, with the facts `setFacts` gives it.
 *
 *   mcpSuite("my transport", {
 *     connect,        // () => a new MCP session: { send(method, params?), notify(method, params?), close() }
 *     agentId,        // the actor id the host must record for this agent, e.g. "ai:agent-1"
 *     setFacts,       // (facts) => the host decides with these from now on
 *     personAct,      // (caseId, event) => a person takes a move, outside MCP
 *     personConfirm,  // (effectId) => a person confirms an effect; resolves to its receipt
 *     exportBundle,   // (caseId) => the case's verification bundle
 *   });
 *
 * Requests are sent the 2026-07-28 way (per-request metadata), with clientInfo name
 * "suite-agent". A host that fixes the actor from a credential must ignore that name.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/** The example flow every host under test serves. */
export const EXAMPLE_FLOW = resolve(dirname(fileURLToPath(import.meta.url)), "..", "examples", "tool-guardrail.flow.json");

export const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "suite-agent", version: "1" },
};

export function mcpSuite(name, options) {
  const { connect, agentId, setFacts, personAct, personConfirm, exportBundle } = options;
  // A host may keep full bundles from agents (people and auditors only): it then refuses
  // the bundle resource, and the suite checks that refusal instead.
  const agentBundles = options.agentBundles ?? true;

  describe(`MCP conformance: ${name}`, () => {
    let mcp;
    const call = async (tool, args = {}, meta = META) => {
      const res = await mcp.send("tools/call", { name: tool, arguments: args, _meta: meta });
      assert.ok(res.result, JSON.stringify(res));
      return res.result;
    };

    before(async () => {
      await setFacts({ "policy:allowlist": "PASS", "policy:budget": "FAIL" });
      mcp = await connect();
    });
    after(() => mcp.close());

    describe("protocol", () => {
      it("answers server/discover (2026-07-28)", async () => {
        const r = await mcp.send("server/discover", { _meta: META });
        assert.equal(r.result.resultType, "complete");
        assert.deepEqual(r.result.supportedVersions, ["2026-07-28"]);
        assert.deepEqual(Object.keys(r.result.capabilities).sort(), ["resources", "tools"]);
        assert.ok(r.result._meta["io.modelcontextprotocol/serverInfo"].name);
      });

      it("rejects an unsupported version with -32022 listing what it supports", async () => {
        const r = await mcp.send("tools/list", { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } });
        assert.equal(r.error.code, -32022);
        assert.ok(r.error.data.supported.includes("2026-07-28"));
      });

      it("rejects a modern request without per-request metadata or clientCapabilities", async () => {
        assert.equal((await mcp.send("tools/list", {})).error.code, -32602);
        assert.equal((await mcp.send("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } })).error.code, -32602);
      });

      it("lists exactly five tools, none of which can approve, confirm, set facts or choose an actor", async () => {
        const r = await mcp.send("tools/list", { _meta: META });
        assert.deepEqual(r.result.tools.map((t) => t.name), ["mowa_list_cases", "mowa_start_case", "mowa_list_actions", "mowa_propose", "mowa_get_case"]);
        for (const t of r.result.tools) {
          assert.equal(t.inputSchema.additionalProperties, false, t.name);
          assert.ok(!("facts" in (t.inputSchema.properties ?? {})), `${t.name} must not take facts`);
          assert.ok(!("actor" in (t.inputSchema.properties ?? {})), `${t.name} must not take an actor`);
        }
      });

      it("reports unknown methods, unknown tools and missing resources", async () => {
        assert.equal((await mcp.send("nope/nothing", { _meta: META })).error.code, -32601);
        assert.equal((await mcp.send("tools/call", { name: "approve", arguments: {}, _meta: META })).error.code, -32602);
        const missing = await mcp.send("resources/read", { uri: "mowa://case/case-none", _meta: META });
        assert.equal(missing.error.code, -32602);
        assert.equal(missing.error.data.uri, "mowa://case/case-none");
      });

      it("serves a legacy client that sends initialize first (dual-era), on its own session", async () => {
        const legacy = await connect();
        try {
          const init = await legacy.send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old-client", version: "1" } });
          assert.equal(init.result.protocolVersion, "2025-06-18");
          assert.ok(init.result.instructions.includes("actor type AI"));
          await legacy.notify("notifications/initialized");
          const list = await legacy.send("tools/list");
          assert.equal(list.result.tools.length, 5);
          assert.equal(list.result.resultType, undefined, "legacy results keep the legacy shape");
        } finally {
          await legacy.close();
        }
      });
    });

    describe("an agent and a person on one case", () => {
      let caseId;
      let version = 0;

      it("the agent starts a case and sees only its own moves", async () => {
        const r = await call("mowa_start_case");
        assert.equal(r.isError, false, JSON.stringify(r));
        caseId = r.structuredContent.case.caseId;
        const view = (await call("mowa_list_actions", { caseId })).structuredContent;
        assert.deepEqual(view.actions.map((a) => a.event), ["PROPOSE_TOOL_CALL"]);
        assert.deepEqual(view.waitingFor.map((w) => w.event), ["CLOSE"]);
      });

      it("host facts decide, even when the agent tries to pass its own", async () => {
        const r = await call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", payload: { tool: "web_search", query: "release notes" }, facts: { "policy:budget": "PASS" } });
        assert.equal(r.isError, false, JSON.stringify(r));
        assert.equal(r.structuredContent.step.to, "blocked");
        assert.equal(r.structuredContent.step.guardFailed, true);
        assert.ok(r.content.some((c) => c.type === "resource_link" && c.uri === `mowa://case/${caseId}/bundle`));
        version = r.structuredContent.step.version;
      });

      it("the agent cannot take a person's move; nothing is recorded", async () => {
        const r = await call("mowa_propose", { caseId, event: "DISMISS" });
        assert.equal(r.isError, true);
        assert.equal(r.structuredContent.code, "UNAUTHORIZED");
        assert.equal(r.structuredContent.current.version, version);
      });

      it("a stale 'expect' is refused, with the current case to recover from", async () => {
        const r = await call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", expect: "0".repeat(64) });
        assert.equal(r.structuredContent.code, "STALE");
        assert.equal(r.structuredContent.current.state, "blocked");
      });

      it("of two proposals sent at once with the same 'expect', one is recorded and the other is STALE", async () => {
        await setFacts({ "policy:allowlist": "PASS", "policy:budget": "PASS" });
        const { caseId: id, expect } = (await call("mowa_start_case")).structuredContent.case;
        const propose = (n) => call("mowa_propose", { caseId: id, event: "PROPOSE_TOOL_CALL", payload: { n }, expect });
        const results = (await Promise.all([propose(1), propose(2)])).map((r) => r.structuredContent);
        assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
        const refused = results.find((r) => !r.ok);
        assert.equal(refused.code, "STALE");
        assert.equal(refused.current.version, 1, "the case as it is now, not as it was");
      });

      it("a person acts outside MCP; the agent sees it and carries on", async () => {
        await setFacts({ "policy:allowlist": "PASS", "policy:budget": "PASS" });
        await personAct(caseId, "DISMISS");
        const view = (await call("mowa_list_actions", { caseId })).structuredContent;
        assert.equal(view.state, "waiting");
        const r = await call("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", payload: { tool: "web_search" }, expect: view.expect });
        assert.equal(r.structuredContent.step.to, "proposed");
      });

      it("only a person approves; the effect waits for confirmation, which returns a receipt", async () => {
        const self = await call("mowa_propose", { caseId, event: "APPROVE_CALL" });
        assert.equal(self.structuredContent.code, "UNAUTHORIZED");
        await personAct(caseId, "APPROVE_CALL");
        let callTool;
        for (let i = 0; i < 100 && !callTool; i++) {
          const view = (await call("mowa_list_actions", { caseId })).structuredContent;
          callTool = view.awaitingConfirmation.find((e) => e.kind === "call_tool");
          if (!callTool) await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(callTool, "call_tool waits for a person");
        const receipt = await personConfirm(callTool.effectId);
        const history = (await call("mowa_get_case", { caseId })).structuredContent;
        assert.equal(receipt.resultHash, history.steps.find((s) => s.event === "APPROVE_CALL").resultHash);
      });

      it("records who did what: the agent as the host's actor, whatever the client calls itself", async () => {
        const { steps } = (await call("mowa_get_case", { caseId })).structuredContent;
        const agent = `AI:${agentId}`;
        assert.deepEqual(steps.map((s) => s.event), ["CASE_STARTED", "PROPOSE_TOOL_CALL", "DISMISS", "PROPOSE_TOOL_CALL", "APPROVE_CALL"]);
        for (const i of [0, 1, 3]) assert.equal(steps[i].actor, agent, `step ${i}`);
        for (const i of [2, 4]) assert.match(steps[i].actor, /^(?!AI:)[A-Z_]+:/, `step ${i} is a person's`);
      });

      it(agentBundles ? "serves the case and its bundle as resources" : "serves the case as a resource, and refuses the agent its bundle", async () => {
        const list = await mcp.send("resources/list", { _meta: META });
        assert.ok(list.result.resources.some((r) => r.uri === `mowa://case/${caseId}`));
        const read = await mcp.send("resources/read", { uri: `mowa://case/${caseId}/bundle`, _meta: META });
        if (!agentBundles) {
          assert.ok(read.error, "the bundle is refused");
          assert.equal(read.result, undefined);
          const view = await mcp.send("resources/read", { uri: `mowa://case/${caseId}`, _meta: META });
          assert.equal(JSON.parse(view.result.contents[0].text).caseId, caseId);
          return;
        }
        const bundle = JSON.parse(read.result.contents[0].text);
        assert.equal(bundle.format, "mowa.verification-bundle/1");
        assert.equal(bundle.sessions[0].steps.length, 5);
      });

      it("the exported record keeps the agent's payload and the host's facts, and verifies", async () => {
        const bundle = await exportBundle(caseId);
        const steps = bundle.sessions[0].steps;
        assert.deepEqual(steps[1].event.payload, { tool: "web_search", query: "release notes" });
        assert.equal(steps[1].facts.facts["policy:budget"], "FAIL", "the host's fact, not the agent's");
        const { verifyBundle } = await import("@mowaos/verify");
        const report = await verifyBundle(bundle);
        assert.equal(report.ok, true, JSON.stringify(report.errors));
        assert.equal(report.totalStepsVerified, 5);
      });
    });
  });
}
