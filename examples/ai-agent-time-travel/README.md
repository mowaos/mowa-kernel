# An AI agent, blocked, approved, and replayed

A single run that shows what [`@mowaos/mcp`](../../packages/mcp) does for an AI agent.
Anyone can run it, with nothing installed but Node 22.13 or later:

```bash
npx @mowaos/mcp try --full
```

From this checkout (paced for a screen recording):

```bash
npm test                                         # once: builds the kernel and packages
npm run demo:agent                               # or: node examples/ai-agent-time-travel/demo.mjs --slow
```

```
mowa-mcp try: an AI agent, a policy, a person, and a record anyone can check

agent   starts case-cd5a951faf34
agent   proposes a tool call: web_search "quarterly figures"
kernel  blocked: the host's budget check says FAIL → blocked
agent   tries to clear the block itself
kernel  refused UNAUTHORIZED: only a person may dismiss. Nothing recorded.
person  raises the budget and dismisses the flag
agent   proposes again → proposed, waiting for a person
agent   tries to approve its own call
kernel  refused UNAUTHORIZED: an agent can propose, never approve.
person  approves and confirms the tool call; receipt d8b54513…

The record, checked offline

audit   0. CASE_STARTED      AI:ai:mowa-try-agent start    → waiting   13b58f13…
audit   1. PROPOSE_TOOL_CALL AI:ai:mowa-try-agent waiting  → blocked   1e0b13d1…
…
audit   PASS: 5 steps replayed on the kernel, every hash recomputed independently
audit   edit one fact in the file (step 1: budget FAIL → PASS): FAIL at step 1, 5 mismatch(es)

Time travel, from the bundle alone

audit   rewind to step 1 and replay it: → blocked, same decision f191356a… ✓
audit   branch: "what if the budget had passed?" → proposed, decision df765924… (a different history)
```
## What happens

1. **The run.** A short script plays the agent. It sends MCP tool calls to the same
   server `mowa-mcp serve` runs, as a model-driven agent would, so the run needs no API
   key and is the same every time. The flow is
   [`tool-guardrail.flow.json`](../../packages/mcp/examples/tool-guardrail.flow.json):
   the agent may propose a tool call; host policy facts decide whether it goes ahead or
   is blocked for review; only a person can clear a block or approve the call; and the
   approved call waits in the outbox until a person confirms it. The person's moves
   are what `mowa-mcp act` and `confirm` do, on the same database.
2. **The record.** The case is exported as a `mowa.verification-bundle/1` and checked
   by `@mowaos/verify`: every step replayed on the kernel, every hash recomputed from
   the [hashing specification](../../docs/hashing-spec.md) by separate code. Then one
   fact in a copy of the file is edited, claiming the budget passed at step 1, and
   verification fails at that step.
3. **Time travel** (`--full`). Using only the bundle, the script replays step 1 and gets
   the same decision. It then branches: with the budget passing, the same proposal takes
   another path, with a different decision hash.

The point of the last step: the record says what the host knew when the agent acted.
Nobody, the agent included, can change that afterwards without it showing.

## Check the record yourself

The script prints where it wrote the bundle:

```bash
npx @mowaos/mcp verify /tmp/mowa-try-…/bundle.json          # PASS
npx @mowaos/mcp verify /tmp/mowa-try-…/bundle-edited.json   # FAIL at step 1
npx @mowaos/verify /tmp/mowa-try-…/bundle.json              # the standalone verifier, same checks
```
