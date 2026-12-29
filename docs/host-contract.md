# Host contract

The kernel decides; the **host** does everything else. A host is any program that runs
the kernel for real cases: the browser host in this repository
([`@mowaos/host-browser`](../packages/host-browser)), a server, or a customer's own
installation. This document says what every host MUST do so that decisions stay
correct, never happen twice, and can be verified later.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

| Responsibility | Kernel | Host |
| --- | --- | --- |
| Deciding a step | Yes | |
| Knowing who the actor is, and mapping people to actor types | | Yes |
| The decision time (`asOf`) | | Yes |
| Computing facts from real data | | Yes |
| Storing sessions, audit records and effects, atomically | | Yes |
| Preventing two writers from changing a session at once | | Yes |
| Detecting duplicate requests | Computes the keys | Yes |
| Carrying out effects | | Yes |
| Keeping what is needed to verify decisions | | Yes |

## 1. Calling the kernel

The kernel ships as WebAssembly with a JSON interface: each function takes one JSON
string and returns one JSON string. It never throws for bad input; every failure is a
JSON response.

| Function | Request | Success response |
| --- | --- | --- |
| `loadFlowJson` | A flow (flow-spec.md) | `{status: "OK", flowHandle, flowHash}` |
| `startJson` | `{sessionId, event, flow, ctx}` | `{status: "OK", commit}` |
| `advanceJson` | `{session, event, flow, facts?, ctx}` | `{status: "OK", commit}` |
| `dedupKeyJson` | `{op: "START" \| "ADVANCE", sessionId, event}` | `{status: "OK", dedupKey, intentHash}` |
| `kernelVersion` | (none) | The version as a plain string, e.g. `"0.14.0"` |
| `recordFormat` | (none) | The record format this kernel writes, as a plain string, e.g. `"mowa.record/1-draft.3"` (since 0.13) |

Request and response objects follow kernel-spec.md (events, context, facts, sessions,
commits) and reject unknown fields.

Failure responses:

| `status` | Fields | Meaning |
| --- | --- | --- |
| `BAD_REQUEST` | `reason` | The request JSON could not be read: syntax, a missing or unknown field, a wrong type, a non-integer number |
| `FLOW_INVALID` | `errors` | The flow failed validation (flow-spec.md, section 9) |
| `FLOW_HANDLE_NOT_FOUND` | `handle` | The flow handle is not (or no longer) in the cache |
| `KERNEL_ERROR` | `error: {code, …}` | The kernel refused the step (kernel-spec.md, section 9) |
| `INTERNAL_ERROR` | | The response could not be produced. Not expected; treat as a bug |

**Flow handles.** In `startJson` and `advanceJson`, `flow` is either a full flow or a
`flowHandle` returned by `loadFlowJson`. A handle avoids re-reading, re-validating and
re-hashing the flow on every call. Handles are opaque strings, valid only inside the
WebAssembly instance that issued them, and the cache keeps the 32 most recently used
flows. On `FLOW_HANDLE_NOT_FOUND` the host loads the flow again and retries; the browser
host does this automatically.

## 2. Inputs the host supplies

- **Actors.** The host MUST authenticate whoever submits an event and set
  `actor.type` from that identity, never from the client's own claim. The kernel only
  checks that the type is allowed (flow-spec.md, section 7).
- **Time.** `ctx.asOf` MUST come from the host's clock, not from the event. It MUST NOT
  go backwards for a session (the kernel refuses with `TIME_REGRESSED`). Since 0.14
  the kernel compares times itself (flow-spec.md, section 5.1): "at most two hours in
  this state" is a `state_age` guard, and "past the due date" an `asof_compare` against
  an integer fact. A host SHOULD express such rules in the flow rather than measure the
  time itself and supply a status: the kernel's comparison is replayed from the record,
  while a status the host computed is only its claim.
- **Events.** Event `id`s SHOULD be unique. `idempotencyKey` SHOULD be chosen by the
  sender and reused when the same request is retried (section 4).
- **Facts.** Facts are computed by the host's **fact providers**: categorical statuses
  (for example, checking a party against a sanctions list gives
  `check:sanctions = PASS | HIT`) and, since 0.14, bounded integers such as a due date
  in epoch milliseconds. Integer facts MUST be passed as JSON integers, never as
  strings (`INVALID_FACT_VALUE`). A deadline that needs a calendar (working days, a
  local time zone) is computed by the host and supplied as an integer fact, with its
  source recorded (`mowa.fact.<name>`, context-refs.md). A fact provider SHOULD be a pure function of its
  inputs and of versioned reference data, so its output can be recomputed later. The
  versions of reference data used SHOULD be recorded in `ctx.contextRefs`, e.g.
  `{"feed:sanctions": "2026-11-01@<content hash>"}`. Facts MUST NOT contain personal
  data: they carry the status, not the evidence.
- **Context references.** Names starting with `mowa.` are reserved (since 0.13): the
  policy in force, where the facts came from, what triggered a `SYSTEM` step, how the
  actor was authenticated, and signatures. Their meaning and value grammar are in
  [context-refs.md](context-refs.md); verifiers check them. Every other name belongs to
  the host. The kernel treats all of them as opaque strings.

## 3. Persisting a commit

A successful `start` or `advance` returns a commit. The host MUST write all of it in
one atomic transaction, or nothing:

| Record | Write |
| --- | --- |
| Session | `commit.newSession`, replacing the stored session |
| Audit | `commit.audit`, appended. Audit records MUST NOT be changed or deleted afterwards |
| Duplicate record | `commit.dedupKey` → the commit and the request's intent hash (section 4) |
| Outbox | One record per `commit.outbox` entry, keyed by its `id`, status `PENDING` (section 5) |
| Step | The event, facts and context the kernel was given, with the commit (section 6) |

**Concurrency.** The write is conditional on `commit.expectedSessionVersion`:

- `null` (from `start`): insert the session; fail if a session with that id exists.
- an integer `v` (from `advance`): write only if the stored session's version is still
  `v` (compare-and-swap, e.g. `UPDATE … WHERE id = $id AND version = $v`).

If the condition fails, another step won the race. The host MUST NOT retry the same
commit. It MAY read the session again and call the kernel again with the new version.
A host SHOULD also serialise work per session (the browser host uses a Web Lock named
`session:<id>`; a server can use a database advisory lock), so conflicts are rare.

**The caller's view.** When a caller names the state it acted on (its `expect`, the
session's last `resultHash`), the host MUST compare it under that same serialisation, with
the snapshot the step is decided on. A comparison made earlier leaves a gap in which another
step can be recorded, and a move that returns to its own state is then taken twice. The
browser host does this for the `expectedResultHash` of `advanceSession` and `migrateSession`
(`StaleSessionError`). A person's signature, or a migration batch, names the state it was made
on, so a signed step and every migration need the same check.

**Failures after a commit.** A recorded step stands, whatever fails afterwards. A host MUST
NOT report such a failure as a refusal, or say that nothing was recorded. It says that the step
was recorded, or, if it cannot know, that the outcome is unknown and the case must be read
before anything is sent again.

## 4. Duplicate requests

Before calling `start` or `advance`, the host computes `dedupKey` and `intentHash` with
`dedupKeyJson` (kernel-spec.md, section 7) and looks up the duplicate record:

| Found? | Intent hash | Host does |
| --- | --- | --- |
| No | | Run the step and persist it (section 3) |
| Yes | Same | Return the stored commit. Do not run the step again |
| Yes | Different | Refuse: the key was reused for a different request (the browser host raises `IdempotencyConflictError`) |

The lookup and the write MUST be covered by the same per-session serialisation (or the
compare-and-swap) so that two copies of one request cannot both commit.

## 5. Effects (the outbox)

The kernel lists effects; the host carries them out after the commit, outside the
session lock, from its outbox.

```
              handler SUCCESS
   PENDING ─────────────────────────────► DISPATCHED
    │  ▲  │
    │  │  │ handler AWAIT_CONFIRMATION        operator confirms
    │  │  └──────────────► AWAIT_CONFIRMATION ─────────────────► DISPATCHED
    │  │                          │
    │  │ retry with backoff       │ operator rejects
    │  │ (RETRY or exception)     └──────────────────────────────► REJECTED
    │  │
    │  │ operator requeues
    │  └───────────── FAILED_DLQ ◄─── attempts exhausted, or no handler
    └────────────────────────────────►    within the grace period
```

- **At least once.** A handler may run more than once (after a crash, or a retry).
  Handlers MUST be idempotent, using the effect `id` as their key with the outside
  system. Effect ids are deterministic (hashing-spec.md, section 4.6), so a retried step
  never produces a different id for the same effect.
- **Human confirmation.** For actions that must not happen automatically (sending an
  email, submitting to a portal), the handler prepares the action and returns
  `AWAIT_CONFIRMATION`; the action happens only when an operator confirms. This is the
  "pre-fill and confirm" pattern.
- **One decision per state** (since 0.10.0). Every status change applies only from the
  status it was decided on: storage compares and sets in one atomic step
  (`updateOutboxStatus(id, status, data, expectedStatus)`, which resolves to `false` and
  writes nothing when the stored status differs). So of a confirm and a reject sent at
  the same moment, exactly one applies, and the other is refused
  (`OutboxStatusConflictError`).
- **Failures.** Retries use exponential backoff. After the attempt limit, or if no
  handler is registered for the effect kind within a grace period, the record moves to
  `FAILED_DLQ` for an operator to inspect and requeue.
- **Outcomes that matter to the case** SHOULD come back into the kernel as events (for
  example, `INVOICE_SENT`, or `APPROVAL_GIVEN` from the confirming operator), so they
  are decided on and recorded in the audit chain. Outbox status changes on their own
  are host records, not audited decisions.

## 6. Keeping what verification needs

hashing-spec.md, section 6, describes three checks: integrity of each record, links in
the chain, and replay of each decision. A host MUST keep, for as long as its records
must be kept:

| What | Needed for |
| --- | --- |
| Every commit, in full: session snapshot, audit record, outbox, `expectedSessionVersion` | Integrity and chain checks (recomputing `resultHash`) |
| Every flow version that any kept commit refers to, by `flowHash` | Replay |
| For each step, the full **event**, the **facts as supplied**, and the **context** | Replay. The audit stores only hashes of these |
| The reference data versions named in `contextRefs` | Checking that the facts were right |
| The record format (in each session and audit record), and access to that format's reference kernel (hashing-spec.md, section 9.2) | Replay |
| The kernel version of each commit (`commit.kernelVersion`) | Information: which release made the step |
| Every policy document named by a `mowa.policy` context reference, by its hash ([context-refs.md](context-refs.md)) | Checking which policy was in force |

Retention periods are set by each customer's obligations (for example, six years for UK
tax records).

Writing the step inputs in the same transaction as the commit (section 3) guarantees
that no decision is ever stored without what is needed to replay it.

### 6.1 Verification bundle

To let a customer, auditor or regulator check decisions without access to the host, a
host SHOULD be able to export everything about a case as one JSON document:

```json
{
  "format": "mowa.verification-bundle/1",
  "kernelVersion": "0.13.0",
  "flows": { "<flowHash>": { "…": "flow definition" } },
  "sessions": [
    {
      "sessionId": "…",
      "steps": [
        { "call": "start", "event": {}, "ctx": {}, "commit": {} },
        { "call": "advance", "event": {}, "facts": {}, "ctx": {}, "commit": {} }
      ]
    }
  ],
  "contextData": { "<contextRefs value>": "the reference data, or how to obtain it" }
}
```

`facts` appears on `advance` steps only, exactly as supplied. Steps are in version
order (0, 1, 2, …), and every session's history must be complete from version 0.

A verifier checks each step with the reference kernel of the step's record format
(`commit.audit.format`): recompute `resultHash`, check the chain, then run the step and
compare the commit. Since 0.13 the top-level `kernelVersion` is information only, and a
verifier does not refuse a bundle because it differs from its own. Steps recorded before
formats existed (0.12.0 and earlier) have no `format`; they replay only with the exact
kernel release that recorded them.

`contextData` MAY also carry the policy documents that steps name in `mowa.policy`,
keyed by that hash ([context-refs.md](context-refs.md), section 3). A host SHOULD
include them, so a verifier can check which policy was in force.

**Migrations (since 0.15, draft, [migration.md](migration.md), section 4).** A bundle
whose steps include a migration carries `mappings` (each mapping, keyed by its hash)
and, for operator-approved steps, `migrationBatches` (each signed batch, keyed by its
hash, as `{batch, keyId, sig}`). A migration step's `call` is `migrate`; it has no
`facts`. A step whose `call` is not `migrate` must have `fromFlowHash` and `mappingHash`
null. `@mowaos/host-browser` records one with `migrateSession`, which keeps the mapping
and any signed batch with the step, so its exports carry them.

**Anchors (since 0.7.0, [anchoring.md](anchoring.md)).** A bundle MAY carry an `anchors`
array. Each anchor proves that an issuer was shown a session's history up to one version,
no later than a given time, so a bundle that has been cut short or rebuilt fails. The
array is outside every hash, and the format stays `mowa.verification-bundle/1`. A host
that holds anchors for an exported session SHOULD include them, and SHOULD leave the
field out when it has none. Before storing an anchor, a host SHOULD check that its
session and step exist with the same `resultHash` (`importAnchors` does). Storage
adapters MAY support anchors with the optional `saveAnchor` and `getAnchors` methods of
`MowaStorage`; adapters without them export no anchors. Verifiers report anchors
separately from integrity, and require them only when asked (`--require-anchor`). The browser
host produces this format (`exportVerificationBundle`, section 8). The format is
version 1 and may still change before 1.0; a standalone verification tool will follow.

### 6.2 One kernel per record format

A session is pinned to the record format it started under, as it is to its flow, and
a kernel advances only sessions of its own format (kernel-spec.md, section 4, check 0).
When a release introduces a new format, a host keeps its running cases where they are:

- it runs one kernel per format it holds sessions for, and picks the kernel by
  `session.format`;
- for each format it uses the **latest** release that writes that format, so security
  fixes reach every format. Later releases only narrow what a format accepts
  (hashing-spec.md, section 9.2), so their commits still replay on the reference kernel;
- it starts new sessions on the newest format;
- sessions with no `format` (kernel 0.12.0 and earlier) finish on the release that
  started them.

Moving a running case to a new format, like moving it to a new flow version, is a
recorded step of its own, planned for 0.15 ([migration.md](migration.md), section 4):
a draft.3 kernel's `migrate` moves a draft.2 session to draft.3 and a new flow in one
step. Until then a case finishes on the format it started under.

**In practice, from 0.15.** `@mowaos/kernel` ships the latest draft.2 kernel (0.14.2)
and the latest draft.1 kernel (0.13.1) next to its own draft.3 kernel, each checked
against a SHA-256 pinned in the package; `loadKernels()` returns all three, newest
first. Only the draft.3 kernel has `migrateJson`. A host with open draft.2 sessions
either keeps advancing them on the draft.2 kernel or moves them to draft.3 and a new
flow version with `migrate`. Draft.1 sessions can't be migrated: they finish on the
draft.1 kernel.

**From 0.14.** `@mowaos/kernel` ships the latest draft.1 kernel next to
its own draft.2 kernel, each checked against a SHA-256 pinned in the package.
`loadKernels()` returns one kernel per format, newest first; `loadKernel()` still
returns the newest only, for hosts with no older sessions. A host that upgrades to 0.14
with open draft.1 sessions MUST load both, or those sessions stop with
`UNSUPPORTED_FORMAT` until it does. Flows are unaffected: a flow that uses a 0.14 guard
cannot be pinned by a draft.1 session, so the draft.1 kernel never needs to read one.

A host that measured time itself for draft.1 flows (section 2) keeps doing so for its
draft.1 sessions, which finish under the rules they started with. New flow versions,
run on draft.2, use the comparison guards instead; once no draft.1 session is open, the
host can drop its own measurement.

## 7. AI agents

AI agents (a model that reads a case and proposes the next step, for example through an
MCP server) are hosts' most demanding callers: they act fast, they can be wrong, and
the text they read (emails, documents, web pages) can contain instructions written to
manipulate them. The kernel limits what a wrong or manipulated agent can do, but only
if the host keeps the agent to the role of **proposing events**. A host that lets
agents act MUST follow these rules.

1. **The host sets the actor.** The agent's identity comes from how it is connected
   (its credential or MCP session), and the host sets `actor.type` (for example `AI`) and
   `actor.id` (for example `agent:drafter`) from it. An agent MUST NOT be able to choose
   or change its actor.
2. **Agents never supply facts.** Facts come from the host's fact providers, computed
   when the step runs (section 2). An agent proposes only an event type, a payload and an
   idempotency key. If an agent's own findings should influence a flow, the host records
   them as separate facts in their own namespace (for example
   `ai:invoice_extracted = PRESENT`), which a flow can route on without treating them as
   verified.
3. **The host sets the time** (`ctx.asOf`), as for every caller.
4. **Record the model.** The event `source` SHOULD identify the model and the prompt or
   agent version (for example `model:<name>@<version>/prompt:<id>`). It is covered by the
   event hash, so every decision records which model proposed it.
5. **Effects with outside consequences need a person's step.** Sending, paying,
   submitting or deleting MUST NOT be reachable by agent transitions alone. Put a node
   between the agent's proposal and the effect, with a transition only a human actor type
   may take (flow-spec.md, section 12). The approval is then a decision in the audit
   chain, with the approver recorded, not just a status on an outbox record.
6. **Agents cannot approve.** Confirming effects (section 5) and taking approval
   transitions MUST NOT be possible over an agent's connection.
7. **Answer briefly.** Tell an agent its case's current state, the event types its actor
   type may propose there, the names of facts still missing, and the outcome of its last
   proposal. Do not send whole flows or audit logs: they cost context and reveal more than
   the agent needs.

With these rules, an agent that is wrong or manipulated can at most propose a
transition its actor type is allowed to take. That transition must still pass guards on
facts the agent cannot forge, and its effects wait for a person. The damage is bounded
by the flow, not by the model's judgement.

Several agents working on the same cases need one authoritative writer (section 3):
a server host, reached through a remote endpoint. Local single-agent setups can use a
local host.

The kernel supports the record-keeping and human-oversight duties that rules such as
the EU AI Act place on high-risk systems; meeting them is a property of the whole system
that the host and its operator run, not of the kernel alone.


**Remote MCP hosts.** A host that serves MCP over a network MUST take the agent's actor
from the caller's credential, never from what the client calls itself (`McpServer`'s
`actor` option, since 0.9.0). It SHOULD pass `@mowaos/mcp/conformance` over its transport
(with `agentBundles: false` if, as rule 7 advises, it keeps full bundles for people).

**Local MCP hosts.** With a local host (`mowa-mcp serve` over stdio) the human side is
the database, the facts file and the people's commands, so an agent that has a shell and
runs as the same OS user can reach all three. Run the server as an OS user the agent is
not, and give the agent only the stdio pipe. Since 0.10.0, `mowa-mcp` also:

- since 0.12.0, refuses to `serve` when started by the same OS user it runs as, or when
  the database, facts file or people file (or their folders) can be changed by the
  launching user, group or others, unless given `--allow-same-user` (`serve --example`, on
  synthetic data, only warns; a dedicated OS user such as `sudo -u mowa …` owning private
  files starts cleanly); people's commands use the people file `serve` recorded, never one
  they are given;
- runs the commands that record a person's decision (`act` as a person, `confirm`,
  `reject`) only in an interactive terminal, after the person types the case id back
  (`MOWA_MCP_UNATTENDED=1` opts out, for scripts where no agent has a shell). This raises
  the bar; it does not prove a person (a pseudo-terminal passes it). What proves a person
  is their signature, checked by a verifier holding their key (person-signatures.md);
- records in each decision the SHA-256 of the facts file it read
  (`mowa.facts`, as `file:<sha256>`, context-refs.md, section 4), so an edited facts file
  shows in the record;
- reduces a client's self-declared name to `A-Z a-z 0-9 . _ -` before it becomes part of
  the actor id, and escapes control characters in what the commands print.

Since 0.10.1, people can sign what they do ([person-signatures.md](person-signatures.md)).
With a people file, `act` as a person, `confirm` and `reject` need the person's key and
its passphrase, typed in a terminal; the step carries the signature in `contextRefs`, and
verifiers check it with `--people`. This is the proof the terminal check is not.
## 8. The browser host

`@mowaos/host-browser` implements this contract for browsers and browser extensions:

| Section | How |
| --- | --- |
| 1 | `WasmKernelBridge` wraps the WASM functions; flow handles are reloaded on eviction |
| 2 | Since 0.14, `requireSystemReferences` is on by default: a `SYSTEM` step without `mowa.policy` and `mowa.trigger` is refused before the kernel runs. A host opts out with `requireSystemReferences: false` |
| 6.2 | `olderKernels` holds one kernel per older format; each session advances on the kernel of its `format`. New flows are installed in the main kernel; older kernels load stored flows when a session needs them |
| 3 | `IndexedDbStorage.atomicCommit`: one IndexedDB transaction over the `sessions`, `idempotency`, `audit_log`, `outbox` and `steps` stores, with a version check. `MemoryStorage` does the same in memory for tests |
| 3 | `WebLocksSessionLock` serialises each session within a browser profile |
| 4 | Duplicate lookup with intent-hash comparison in `MowaBrowserHost` |
| 5 | `OutboxDispatcher`: handlers per effect kind, backoff with jitter, dead-letter queue, unhandled-kind grace period, `confirmEffect` / `rejectEffect` / `requeueEffect`, each a compare-and-set on the status it was decided from |
| 6 | A flow read back from storage must hash to the key it was stored under; otherwise `FlowHashMismatchError`, and nothing runs (since 0.10.0) |
| 6 | Flows are stored by hash; every step's inputs and commit in the `steps` store (`getSteps`); `exportVerificationBundle` writes section 6.1's format |
| 7 | Not built in: the browser host has no agent connection. Code that lets an agent call it must apply section 7, in particular setting the actor and the facts itself |

Known limits in 0.5.x:

- **Sessions from earlier versions.** IndexedDB databases created by 0.4.x are upgraded
  automatically (database version 3 adds the `steps` store), but sessions committed
  before the upgrade have no step records, so they cannot be exported for replay:
  `exportVerificationBundle` throws `IncompleteStepHistoryError` for them.
- **One browser profile only.** Web Locks serialise work within one profile. Shared
  cases across users or devices need a server host acting as the single writer.
- Confirmations and rejections update the outbox record only; flows that need them in
  the audit chain should model them as events (section 5).

## 9. Conformance

The host's behaviour is tested by one shared suite, published as
`@mowaos/host-browser/conformance` (`packages/host-browser/conformance/host-suite.mjs`): atomic commit, refusal of a commit decided
on a stale session version, serialised concurrent calls, duplicate requests and key
reuse, guard fallback, outbox states and confirmation, unhandled effect kinds, flow
handle reloading, step records, replaying an exported bundle to identical commits,
importing and exporting anchors, compare-and-set status changes (a confirm and a reject
at once: exactly one applies), refusing a flow changed in storage, and recording only one
of two concurrent steps decided on the same result hash. It runs on every storage adapter in this repository: `MemoryStorage`
(`host-browser`) and `SqliteStorage` (`@mowaos/mcp`, which also tests rollback of a
commit that fails part-way and reopening a database). `IndexedDbStorage` is tested in
headless Chrome by the playground's self-test, including the upgrade of a version 3
database to version 4 (the `anchors` store). A new storage adapter SHOULD pass
the suite unchanged: `hostSuite(name, { lib, wasmPkg, makeStorage, clearSteps, tamperFlow? })` registers
its tests with Node's test runner. `tamperFlow(storage, flowHash, flow)` overwrites a
stored flow behind the storage's own rules, as someone with database access could; a
storage that keeps a flow's first content passes without it. A host built some other way SHOULD pass equivalent tests, and MUST
produce commits that verify under hashing-spec.md, section 6.
