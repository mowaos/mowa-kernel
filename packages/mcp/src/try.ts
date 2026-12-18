// mowa-mcp try: a scripted first run, with no setup. An agent works on a case through MCP
// (real JSON-RPC tool calls to the same server `serve` runs), the kernel refuses and
// blocks it, a person approves, and the exported record is checked offline: once as
// written (PASS) and once with one fact changed (FAIL). Everything goes in a temporary
// folder; nothing outside it is read or written.
import type { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WasmKernelBridge, type FlowDefinition } from "@mowaos/host-browser";
import type { MowaKernel } from "@mowaos/kernel";
import { diffBundles, type DiffOutcome, verifyBundle } from "@mowaos/verify";

import { AgentHost, type Committed, type Refusal } from "./agent-host.js";
import { McpServer } from "./server.js";

/** The flow `try` and `serve --example` use: an agent's tool call, checked by policy, approved by a person. */
export const EXAMPLE_FLOW = resolve(dirname(fileURLToPath(import.meta.url)), "..", "examples", "tool-guardrail.flow.json");

export interface TryOptions {
  db: typeof DatabaseSync;
  kernel: MowaKernel;
  version: string;
  /** Also rewind and branch the record (time travel), and re-run it under changed rules. */
  full?: boolean;
  /** Pause between lines, for a screen recording. */
  slow?: boolean;
  write?: (line: string) => void;
}

/** Runs the scripted session. Resolves to the process exit code: 0 if every check held. */
export async function runTry(options: TryOptions): Promise<number> {
  const write = options.write ?? ((line: string) => process.stdout.write(line + "\n"));
  const tty = process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
  const [bold, dim, red, green, yellow, cyan] = [1, 2, 31, 32, 33, 36].map(paint);
  const pause = () => (options.slow ? new Promise((r) => setTimeout(r, 700)) : Promise.resolve());
  const tags = { agent: cyan("agent  "), kernel: yellow("kernel "), person: green("person "), audit: bold("audit  ") };
  const say = async (who: keyof typeof tags, text: string) => {
    write(`${tags[who]} ${text}`);
    await pause();
  };
  const short = (h: string) => `${h.slice(0, 8)}…`;
  const check = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`try: unexpected result: ${what}`);
  };

  const work = mkdtempSync(join(tmpdir(), "mowa-try-"));
  const factsPath = join(work, "facts.json");
  const setFacts = (budget: "PASS" | "FAIL") =>
    writeFileSync(factsPath, JSON.stringify({ "policy:allowlist": "PASS", "policy:budget": budget }) + "\n");
  const flow = JSON.parse(readFileSync(EXAMPLE_FLOW, "utf8")) as FlowDefinition;
  setFacts("FAIL");
  const host = await AgentHost.open({ db: new options.db(join(work, "mcp.db")), kernel: options.kernel, flow, factsPath });
  const server = new McpServer(host, { name: "mowa-mcp", version: options.version });

  // The agent's side: MCP tool calls, as any MCP client sends them.
  let nextId = 1;
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await server.handle({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "mowa-try-agent", version: options.version },
        },
      },
    })) as { result?: { structuredContent?: Record<string, unknown> } };
    return (res.result?.structuredContent ?? {}) as Record<string, any>;
  };
  // A person's side: the same host, acting as HUMAN (what `mowa-mcp act` does).
  const person = (caseId: string, event: string) =>
    host.propose({ caseId, event, actor: { type: "HUMAN", id: "person:dana" } }) as Promise<Committed | Refusal>;

  write(bold(`\nmowa-mcp try: an AI agent, a policy, a person, and a record anyone can check\n`));

  const started = await tool("mowa_start_case");
  const caseId = started.case.caseId as string;
  await say("agent", `starts ${caseId}`);

  const query = { tool: "web_search", query: "quarterly figures" };
  let r = await tool("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", payload: query });
  check(r.ok === true && r.step.to === "blocked", "the budget check should block the call");
  await say("agent", `proposes a tool call: web_search "quarterly figures"`);
  await say("kernel", `${red("blocked")}: the host's budget check says FAIL → ${r.step.to}`);

  r = await tool("mowa_propose", { caseId, event: "DISMISS" });
  check(r.ok === false, "the agent must not dismiss");
  await say("agent", "tries to clear the block itself");
  await say("kernel", `${red("refused")} ${r.code}: only a person may dismiss. Nothing recorded.`);

  setFacts("PASS");
  check((await person(caseId, "DISMISS")).ok, "the person dismisses");
  await say("person", "raises the budget and dismisses the flag");

  const view = await tool("mowa_list_actions", { caseId });
  r = await tool("mowa_propose", { caseId, event: "PROPOSE_TOOL_CALL", payload: query, expect: view.expect });
  check(r.ok === true && r.step.to === "proposed", "the call should now wait for approval");
  await say("agent", `proposes again → ${r.step.to}, waiting for a person`);

  r = await tool("mowa_propose", { caseId, event: "APPROVE_CALL" });
  check(r.ok === false, "the agent must not approve");
  await say("agent", "tries to approve its own call");
  await say("kernel", `${red("refused")} ${r.code}: an agent can propose, never approve.`);

  check((await person(caseId, "APPROVE_CALL")).ok, "the person approves");
  const effect = (await tool("mowa_list_actions", { caseId })).awaitingConfirmation.find(
    (e: { kind: string }) => e.kind === "call_tool"
  );
  const receipt = await host.confirmEffect(effect.effectId);
  await say("person", `approves and confirms the tool call; receipt ${short(receipt.resultHash)}`);

  // The record, checked offline by @mowaos/verify.
  write(bold(`\nThe record, checked offline\n`));
  const bundle = await host.exportBundle([caseId]);
  const bundlePath = join(work, "bundle.json");
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2) + "\n");
  const steps = bundle.sessions[0].steps;
  for (const [i, s] of steps.entries()) {
    const a = s.commit.audit;
    await say(
      "audit",
      `${i}. ${a.eventType.padEnd(17)} ${`${a.actor.type}:${a.actor.id}`.padEnd(20)} ${(a.fromState ?? "start").padEnd(8)} → ${a.toState.padEnd(9)} ${dim(short(a.resultHash))}`
    );
  }
  const report = await verifyBundle(bundle);
  check(report.ok, `the bundle should verify: ${JSON.stringify(report.errors)}`);
  await say("audit", `${green("PASS")}: ${report.totalStepsVerified} steps replayed on the kernel, every hash recomputed independently ${dim("(internal consistency: this run has no anchor)")}`);

  const forged = structuredClone(bundle);
  (forged.sessions[0].steps[1].facts as { facts: Record<string, string> }).facts["policy:budget"] = "PASS";
  const forgedPath = join(work, "bundle-edited.json");
  writeFileSync(forgedPath, JSON.stringify(forged, null, 2) + "\n");
  const caught = await verifyBundle(forged);
  check(!caught.ok, "an edited bundle must fail");
  const first = caught.errors[0];
  const where = first.stepIndex !== undefined ? ` at step ${first.stepIndex}` : "";
  await say("audit", `edit one fact in the file (step 1: budget FAIL → PASS): ${red("FAIL")}${where}, ${caught.errors.length} mismatch(es)`);

  if (options.full) {
    write(bold(`\nTime travel, from the bundle alone\n`));
    const kernel = new WasmKernelBridge(options.kernel);
    const flowDef = bundle.flows[steps[0].commit.newSession.flowHash] as unknown as FlowDefinition;
    const blocked = steps[1];
    const before = steps[0].commit.newSession as never;
    const again = kernel.advance(before, blocked.event as never, flowDef, blocked.facts as never, blocked.ctx as never);
    check(again.audit.resultHash === blocked.commit.audit.resultHash, "replay reproduces step 1");
    await say("audit", `rewind to step 1 and replay it: → ${again.audit.toState}, same decision ${short(again.audit.decisionHash)} ${green("✓")}`);
    const facts = { facts: { ...(blocked.facts as { facts: Record<string, string> }).facts, "policy:budget": "PASS" } };
    const whatIf = kernel.advance(before, blocked.event as never, flowDef, facts, blocked.ctx as never);
    check(whatIf.audit.decisionHash !== blocked.commit.audit.decisionHash, "a different fact gives a different decision");
    await say("audit", `branch: "what if the budget had passed?" → ${whatIf.audit.toState}, decision ${short(whatIf.audit.decisionHash)} (a different history)`);

    // Replay diff (docs/replay-diff.md): the same recorded inputs, under a changed flow.
    write(bold(`\nWhat if the rules changed? Re-run the record under an edited flow\n`));
    const outcome = (o: DiffOutcome) => ("refusal" in o ? `refused ${o.refusal}` : o.toState);
    const rule = async (label: string, edit: (f: any) => void, expect: string) => {
      const candidate = structuredClone(flowDef) as any;
      candidate.version = `${candidate.version}-what-if`;
      edit(candidate);
      const diff = diffBundles([bundle], candidate, options.kernel, { baselineVerified: true });
      const g = diff.groups[0];
      check(diff.totals.cases === 1 && g?.result === expect, `${label}: expected ${expect}, got ${JSON.stringify(diff.totals)}`);
      const at = g.cases[0]!.version;
      await say("audit", `${label}: step ${at} ${g.eventType} by ${steps[at]!.event.actor.type} → ${red(outcome(g.now))} (recorded: ${outcome(g.was)})${at < steps.length - 1 ? "; later steps not compared" : ""}`);
    };
    await rule("only a SUPERVISOR may approve", (f) => {
      f.nodes.proposed.transitions.APPROVE_CALL.allowedActors = ["SUPERVISOR"];
    }, "refused");
    await rule("drop the budget check", (f) => {
      f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard = { op: "status_is", target: "policy:allowlist", status: "PASS" };
    }, "changed");
    await say("audit", dim("outcomes compared, never hashes: any flow edit changes every hash. A record holds accepted steps only."));
  }

  write(
    [
      "",
      `Check the record yourself:  ${bold(`npx @mowaos/mcp verify ${bundlePath}`)}`,
      `And the edited copy:        ${bold(`npx @mowaos/mcp verify ${forgedPath}`)}`,
      `Put your own agent on it:   add ${bold(`npx -y @mowaos/mcp serve --example`)} to your MCP client`,
      "",
    ].join("\n")
  );
  // Sign-off, in a terminal only: never when piped or with NO_COLOR, so copied output stays plain.
  if (tty) write(dim("-- --- .-- .- --- ...") + "\n");
  return 0;
}
