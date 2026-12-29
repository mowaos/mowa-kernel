# @mowaos/mcp

An MCP server that puts the **MO·WA OS** kernel in front of an AI agent. The agent
proposes, the flow decides, and a person approves.

Your agent (in any MCP client: a coding assistant, a desktop app, your own agent) gets five tools for working on cases
in a workflow you define. It can propose moves. It cannot approve them, confirm their
effects, supply the facts they depend on, or pick who it is. Every step is recorded
with SHA-256 hashes, and the record can be checked offline with
`npx @mowaos/mcp verify` or the standalone `npx @mowaos/verify`.

## Try it (from 0.6.0)

```bash
npx @mowaos/mcp try
```

No setup, about a second (Node 22.13 or later). A scripted agent works on a case through
MCP. The kernel blocks one move on a policy fact, refuses two the agent may not make, and
a person approves the call. The record is then checked offline: PASS as written, FAIL at
step 1 once one fact in a copy is edited. `--full` also replays and branches the record,
then re-runs it under two edited flows to show which recorded steps would have gone
differently ([replay diff](../../docs/replay-diff.md)).
Everything goes in a temporary folder.

To put your own agent on the same flow, add this to your MCP client:

```json
{ "mcpServers": { "mowa": { "command": "npx", "args": ["-y", "@mowaos/mcp", "serve", "--example"] } } }
```

`--example` uses the bundled flow, and its facts (all checks PASS) unless
`~/.mowa/facts.json` or `--facts` is given.

## Quick start with your own flow

1. **Write a flow:** the states, the moves, who may make each one, and which facts they
   depend on. [`examples/tool-guardrail.flow.json`](examples/tool-guardrail.flow.json) is
   a complete example: the agent proposes a tool call, policy checks run, and a person
   approves. The format is in the [flow specification](../../docs/flow-spec.md).
2. **Write the facts the host supplies**, as JSON, for example
   `{ "policy:allowlist": "PASS", "policy:budget": "FAIL" }`. They are read on every
   decision, so you can change them while the agent works.
3. **Add the server to your MCP client**, running as an OS user the agent is not (here
   `mowa`, which owns the flow, the facts file and the database):

   ```json
   {
     "mcpServers": {
       "mowa": {
         "command": "sudo",
         "args": ["-u", "mowa", "npx", "-y", "@mowaos/mcp", "serve", "--flow", "/srv/mowa/flow.json", "--facts", "/srv/mowa/facts.json", "--db", "/srv/mowa/mcp.db"]
       }
     }
   }
   ```

   Since 0.12.0, `serve` refuses to run when started by the same OS user it runs as, or
   when its database, facts file or people file (or their folders) can be changed by the
   launching user, group or others: an agent with a shell running as the launching user
   could otherwise change them. Running as `mowa` above, owning `/srv/mowa` (`0700` or
   `0755`) and its files (`0600`), starts without `--allow-same-user`. Where the agent has
   no shell (no command-running tool), you can run `serve` as yourself with
   `--allow-same-user`. `serve --example` only warns.

4. **Review and act as a person** in a terminal, on the same cases:

   ```bash
   sudo -u mowa npx @mowaos/mcp cases --db /srv/mowa/mcp.db     # people's commands, as the server's user
   npx @mowaos/mcp show case-1a2b3c4d5e6f
   npx @mowaos/mcp act case-1a2b3c4d5e6f APPROVE_CALL --as HUMAN
   npx @mowaos/mcp confirm <effectId>          # prints a receipt
   npx @mowaos/mcp export case-1a2b3c4d5e6f --out bundle.json
   npx @mowaos/mcp verify bundle.json           # PASS or FAIL first, details below it
   ```

   `mowa-mcp verify` runs the same checks as `npx @mowaos/verify`, which stays a
   separate package for auditors who don't need the server.

   `act` (as a person), `confirm` and `reject` record a person's decision, so since
   0.10.0 they run only in an interactive terminal, and ask you to type the case id
   back. An agent's tool call cannot answer that. Scripts on a machine where no agent
   has a shell can set `MOWA_MCP_UNATTENDED=1`.

**Keep the flow, the facts file and the database (`~/.mowa/mcp.db` by default) where
the agent cannot write.** A coding agent can edit files in its working folder. If it
could edit its own facts, the checks that depend on them would mean nothing. An agent
with a shell that runs as your OS user can also reach files outside that folder, so the
safest setup runs `mowa-mcp serve` as an OS user the agent is not, and gives the agent
only the stdio pipe. `serve` refuses (since 0.12.0) when started by the same OS user, or
when the launching user, group or others can change the database, facts file or people
file, unless you pass `--allow-same-user`, and
each decision records the facts file's SHA-256
(`contextRefs["mowa.facts"]`, as `file:<sha256>`; before 0.13, `factsFile`), so an edited
facts file shows in the record.

## Anchors (since 0.7.0)

An anchor from an issuer proves a case's record existed, unchanged, up to one step, no
later than a given time ([docs/anchoring.md](../../docs/anchoring.md)). Store the anchors
you receive, and exports carry them:

```bash
npx @mowaos/mcp anchors import anchors.json --trust example.org/log-1=<base64 key>
npx @mowaos/mcp anchors list case-1a2b3c4d5e6f
npx @mowaos/mcp export case-1a2b3c4d5e6f --out bundle.json
npx @mowaos/mcp verify bundle.json --trust example.org/log-1=<base64 key> --require-anchor=final
```

`anchors import` takes a JSON array of anchors, or a bundle with an `anchors` block. It
checks each anchor before storing any: its session and step exist with the same
`resultHash`, its inclusion path leads to the signed root, and with `--trust`, its
signature is valid. `verify` takes the same anchor options as `npx @mowaos/verify`
(`--trust`, `--require-anchor[=final]`, `--max-anchor-age`) and prints the same report.
Agents never see anchors: there is no anchor tool.

## Person keys (since 0.10.1)

Typing the case id back at a terminal raises the bar for an agent with a shell; it does
not prove a person. A person key does: each person signs what they do, with a key whose
passphrase only they know ([docs/person-signatures.md](../../docs/person-signatures.md)).

```bash
npx @mowaos/mcp person-key create --id alice      # asks for a passphrase; prints person:alice=<key>
echo 'person:alice=<key>' >> ~/.mowa/people.keys   # the host's list of who may sign
npx @mowaos/mcp act case-1a2b3c4d5e6f APPROVE_CALL --as HUMAN --key ~/.mowa/person-key.json
npx @mowaos/mcp confirm <effectId> --key ~/.mowa/person-key.json
npx @mowaos/mcp verify bundle.json --people people.keys --require-person-signatures
```

- With a people file (`serve --people <file>`, default `~/.mowa/people.keys` if present),
  `act` as a person, `confirm` and `reject` are refused unless signed by a key listed for
  that person. The actor id comes from the key. `serve` records the file; people's
  commands use it and refuse a `--people` of their own (since 0.11.0).
- Since 0.11.0 a signature covers the step and the case state it was given in (the
  session and its previous result hash), so it cannot be recorded later in another state.
- The key file is encrypted under the passphrase (scrypt, then AES-256-GCM) and readable
  only by its owner. An agent that can read it still cannot sign.
- Keep the people file where the agent cannot write, like the facts file: `serve` refuses
  when it can. Verifiers use their own copy of the keys, so a host's list is not what
  they rely on.
- The signature is in the step's `contextRefs`, inside the hash chain. Every confirm and
  reject is kept, signed or not, and exported in the bundle's `effectDecisions` alongside
  each effect's status (`effectStatuses`, since 0.12.0), so a verifier with
  `--require-person-signatures` checks those decisions and catches an omitted decision.
- For scripts where no agent has a shell, `MOWA_MCP_UNATTENDED=1` reads the passphrase
  from `MOWA_PERSON_KEY_PASSPHRASE`.

## Migrations (draft, since 0.15)

People move open cases to a new version of their flow, by an explicit mapping
([docs/migration.md](../../docs/migration.md)). Preview first, then migrate:

```bash
npx @mowaos/verify migrate-preview --flow v2.flow.json --map mapping.json bundle.json
npx @mowaos/mcp migrate case-1a2b3c4d5e6f --flow v2.flow.json --map mapping.json --as HUMAN --key ~/.mowa/person-key.json
npx @mowaos/mcp migrate case-1… case-2… --flow v2.flow.json --map mapping.json --as HUMAN --key ops.json --batch
npx @mowaos/mcp verify bundle.json --people people.keys --operators operators.keys --require-migration-approval
```

- Without `--batch`, the key's owner signs each case. With `--batch`, they sign one batch
  over all the cases, as its operator; a verifier trusts that key with `--operators`.
  `--not-after <epoch ms>` ends the batch's approval at a known time.
- The kernel enforces the rules of migration: the same workflow, a new version, open
  cases only, every state mapped, no terminal target, the case's clock kept, no entry
  effects. A refused case does not stop the others.
- There is no migrate tool for agents, and the command asks for the case ids at a
  terminal, as `act` does. With a people file, a migration must be signed.

## What the agent sees

| Tool | What it does |
| --- | --- |
| `mowa_list_cases` | Recent cases and their states |
| `mowa_start_case` | Starts a case and returns its id |
| `mowa_list_actions` | The case's state, the moves the agent may propose now, the moves waiting for a person, effects waiting for confirmation, and an `expect` value |
| `mowa_propose` | Proposes a move. The kernel records it or refuses it (a refusal records nothing). Data goes in `payload`, which is recorded and hashed with the step |
| `mowa_get_case` | The case's full history and every effect with its status |

Resources: `mowa://case/{caseId}` (the case as the agent sees it) and
`mowa://case/{caseId}/bundle` (the full verification bundle, for people and tools
rather than the model's context; tool results link to it).

Refusals come back as tool errors the model can act on (`UNAUTHORIZED`,
`NO_TRANSITION`, `STALE`, `MISSING_REQUIRED_FACT`, …), each with the case as it is now.

### A skill for the agent

[`skill/SKILL.md`](skill/SKILL.md) is an Agent Skill that tells the agent how to work
through the flow: read, propose with `expect`, hand over to a person, handle each
refusal, and never work around the approval layer. It ships in this package, so copy
it from `node_modules/@mowaos/mcp/skill/` into your agent's skills folder. It only
gives advice; the server enforces the rules either way. A test keeps its tool names,
refusal codes and commands in step with the server.

## The rules it enforces

These are the host contract's rules for AI agents
([host-contract.md, section 7](../../docs/host-contract.md)):

- **The host sets the actor.** Every agent call is actor type `AI`. The flow decides
  what `AI` may do; moves reserved for people are refused with `UNAUTHORIZED`.
- **The host supplies the facts**, from your file. The agent cannot send facts; any it
  tries to pass are ignored. Put what the agent found or wrote in `payload` instead.
- **The host supplies the time** for every decision.
- **Effects wait for a person.** An effect is something the flow asks the outside world
  to do. It stays in `AWAIT_CONFIRMATION` until someone runs `mowa-mcp confirm`, which
  returns a receipt (`decisionHash`, `resultHash`, `transitionId`) for whatever carries
  the effect out. As a library, you can register handlers that run effects instead.
- **Acting on a stale view is refused.** Pass the `expect` value from your last read to
  `mowa_propose`. If anything changed in between, including a person acting, the move is
  refused as `STALE`, and the current case is returned. This also makes retries safe:
  a retried proposal that already went through comes back `STALE` rather than recorded
  twice.
- **`HOST_ERROR` is not a refusal.** The host failed, perhaps after recording the step. If
  it knows the step was recorded, `details` has `recorded: true`, the `caseId`, `version` and
  `resultHash`. Read the case before sending anything again. The cause is in the host's log.

## Protocol

- MCP **2026-07-28** (per-request metadata, `server/discover`), and the earlier
  `initialize`-based revisions **2025-11-25**, **2025-06-18** and **2025-03-26** on the
  same process, as the specification's "dual-era" servers do.
- stdio transport. The protocol is implemented directly, with no SDK.
- W3C `traceparent` / `tracestate` in a request's `_meta` are stored with the step, next
  to who acted. They are not hashed. `mowa-mcp show` and `mowa_get_case` display them.

## Storage

SQLite, through Node's built-in `node:sqlite` (Node 22.13 or later; no npm
dependencies outside `@mowaos`). The server and the review commands can run at the same time: each
commit is one transaction that checks the case version, so two writers can never fork
a case.

## As a library

```js
import { DatabaseSync } from "node:sqlite";
import { loadKernel } from "@mowaos/kernel";
import { AgentHost, McpServer, serveStdio } from "@mowaos/mcp";

const host = await AgentHost.open({
  db: new DatabaseSync("/var/lib/mowa/mcp.db"),
  kernel: await loadKernel(),
  flow,
  factsPath: "/etc/mowa/facts.json",
  effects: {
    // Runs when a call_tool effect is due; the receipt proves the kernel decided it.
    call_tool: async (record, receipt) => (await runTool(record.effect.payload, receipt)) ? "SUCCESS" : "RETRY",
  },
});
await serveStdio(new McpServer(host, { name: "my-server", version: "1.0.0" }));
```

## Remote hosts (since 0.9.0)

`McpServer` works with any host that implements `McpHost` (`listCases`, `getCase`,
`startCase`, `propose`, `history`, `exportBundle`). `AgentHost` is the local one, on SQLite.

A remote host fixes the actor from the caller's credential, so a client can't choose its
identity by naming itself:

```js
new McpServer(host, { name: "my-server", version: "1.0.0" }, { actor: { type: "AI", id: "ai:agent-1" } });
```

The actor must be of type `AI`. Without the option, the actor is `ai:<client name>`, as
before.

**Conformance:** `@mowaos/mcp/conformance` runs the protocol and the host contract's rules
for agents over any transport. `mowa-mcp serve` passes it over stdio. Run it under
`node --test`:

```js
import { mcpSuite, EXAMPLE_FLOW } from "@mowaos/mcp/conformance";

mcpSuite("my server over HTTP", { connect, agentId: "ai:agent-1", setFacts, personAct, personConfirm, exportBundle });
```

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
