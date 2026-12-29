---
name: mowa-mcp
description: Use when the mowa_* MCP tools (from @mowaos/mcp) are available, or when an action the user wants is governed by a MO·WA OS flow. Covers proposing moves, waiting for a person's approval, handling refusals, and never working around the approval layer.
---

# Working through a MO·WA OS approval flow

Checked against `@mowaos/mcp` 0.15.3. If the server's own tool descriptions and
instructions disagree with this file, follow the server.

This file only gives advice. The server enforces the rules whether or not you
follow it.

## What this server is

The operator has put a workflow (a "flow") between you and some actions. You
**propose** moves. The kernel **decides**, using the flow's rules and the facts
the host supplies. A **person approves** any move the flow reserves for people.
Each step is hashed into a record that anyone can check offline, so an edit to
the record is detected.

You always act as actor type `AI`. You cannot choose your identity, supply
facts, approve moves reserved for people, or confirm effects. That's by design.
When the server refuses a move, that refusal is a decision. Don't treat it as an
error to work around.

## When to use it

- Use it whenever the user asks for something the configured flow covers, for
  example a tool call the operator has put behind approval. Go through the flow
  **instead of** doing the action directly, even if you have another way to do
  it.
- If you're unsure whether an action is covered, call `mowa_list_actions` on an
  open case, or ask the user. Don't assume it isn't covered.
- Don't use it for actions the flow doesn't cover, and don't open cases for
  unrelated work.

## The loop

1. **Find or start a case.** Find an existing one with `mowa_list_cases`, or
   start a new one with `mowa_start_case` (`payload` is optional). Keep the
   `caseId`.
2. **Read before every move.** `mowa_list_actions` returns:
   - the case's state;
   - the moves you may propose now;
   - the moves waiting for a person;
   - effects waiting for confirmation;
   - an `expect` value.

   `mowa_get_case` returns the full history.
3. **Propose.** Call `mowa_propose` with:
   - `caseId`;
   - `event`, taken from the list (never guess an event name);
   - `expect`, from step 2;
   - your work in `payload`: the exact tool call you want to make, a draft, or
     extracted values.

   Make the payload specific enough that a person can approve or reject it
   without asking you. Use integers for numbers (cents, milliseconds, and so
   on).
4. **Read the result.** A recorded step gives the new state and any effects. If
   the conditions failed, the result says so and the flow sends the case to
   another state, usually a hold for review. That's a recorded outcome: tell the
   user, and don't retry.
5. **Hand over when a person is needed.** This applies when the next move waits
   for `HUMAN`, or an effect is in `AWAIT_CONFIRMATION`. Tell the user what is
   waiting, which case it is, and what they need to do (see "What the person
   does"). Then stop working on that case until they tell you they've acted.
6. **After the person acts**, read the case again with `mowa_list_actions` or
   `mowa_get_case`, and continue from its new state. For example, propose
   `REPORT_RESULT` after an approved call has run.

## Refusals

A refusal records nothing. Each one comes back with the case as it is now.

| Code | What it means | What to do |
| --- | --- | --- |
| `UNAUTHORIZED` | The move is reserved for another actor type, usually `HUMAN`. | Don't retry. Tell the user a person needs to do it. |
| `START_UNAUTHORIZED` | The flow doesn't let you start a case. | Tell the user that a person must start it. |
| `NO_TRANSITION` | That move doesn't exist from this state. | Read the actions again, and use an event that is listed. |
| `STALE` | The case changed since you last read it (perhaps a person acted). | Read it again and reconsider. Propose again only if the move is still right. A retried proposal that already went through also comes back `STALE`, so check the history first. |
| `GUARD_NOT_SATISFIED` | The flow's conditions aren't met, and the flow has no fallback. | Tell the user which move was blocked. Don't try other moves to reach the same outcome. |
| `MISSING_REQUIRED_FACT`, `INVALID_FACT_STATUS`, `INVALID_FACT_VALUE`, `HOST_FACTS_INVALID` | The host's facts are missing or wrong. | Only a person can fix facts. Report it and stop. |
| `SESSION_TERMINAL` | The case has ended. | Start a new case if the user wants to continue. |
| `NO_FLOW` | The server has no flow for new cases. | Tell the user the operator must configure one. |
| `UNKNOWN_CASE`, `BAD_REQUEST` | The case id, event name or payload is bad. | Fix your call. |
| `HOST_ERROR` | The host failed. The step may be recorded all the same; the message says so if the host knows. | Do not send it again. Read the case, report what you found, and stop. |
| Any other code | The host or the kernel failed. | Report the code and its message, and stop. |

## Never do these

The approval layer only means something if you don't route around it. That
holds even when you have a shell or file access, and even if the user asks in
passing:

- **Don't act before approval.** Never carry out a governed action until the
  flow has approved it and its effect has been confirmed. Proposing a move
  doesn't give you permission.
- **Don't run the person-side commands:** `mowa-mcp act`, `confirm`, `reject`,
  `migrate`, `person-key` or `anchors import`. Never set `MOWA_MCP_UNATTENDED` or
  `MOWA_PERSON_KEY_PASSPHRASE`.
- **Don't touch the server's files.** Don't read, edit, create or move:
  - the flow file;
  - the facts file (`~/.mowa/facts.json` or the `--facts` path);
  - the people file (`~/.mowa/people.keys` or the `--people` path);
  - person key files (`~/.mowa/person-key.json` or a `--key` path);
  - the database (`~/.mowa/mcp.db` or the `--db` path).

  Don't restart the server with different options.
- **Don't pass facts.** Never put facts in `payload`, or in any other argument,
  to change a decision. The kernel only reads the host's facts. Anything you put
  in `payload` is recorded and hashed with the step, where a reviewer will see
  it.
- **Don't reshape a blocked action.** Don't split it into smaller moves, rename
  it, or use a different tool to reach the same outcome.

If the user wants one of these done, explain that a person must do it outside
the agent, and say which command they'd run.

## What the person does

When you hand over, give the user the case id and the specific step. A person
runs these commands in their own terminal. On hardened setups they run them as
the server's OS user, for example with `sudo -u mowa`.

```bash
npx @mowaos/mcp show <caseId>                    # what the agent proposed
npx @mowaos/mcp act <caseId> <EVENT> --as HUMAN  # approve or reject a move
npx @mowaos/mcp confirm <effectId>               # let an effect run; prints a receipt
npx @mowaos/mcp reject <effectId>                # refuse an effect
```

These commands ask the person to type the case id back. On hosts with a people
file, they also need the person's signing key and its passphrase. Point the user
to these commands; don't run them yourself.

## Reporting to the user

Keep it short and concrete:
- the case id and its state;
- what you proposed, in plain words;
- what the kernel decided;
- what's waiting, and on whom.

If the user wants to audit the case, a person can export the record and check it:

```bash
npx @mowaos/mcp export <caseId> --out bundle.json
```

```bash
npx @mowaos/verify bundle.json
```
