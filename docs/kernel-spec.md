# Kernel specification

The kernel is a pure function. Given a flow, a session, an event, facts and a decision
context, it returns either a **commit** (the new session state, an audit record and the
effects to carry out) or an **error**. It reads no clock, performs no I/O, keeps no
state between calls and never stores anything. Identical inputs always give
byte-identical output.

This document defines that behaviour for record format `mowa.record/1-draft.2`
(kernel 0.14), precisely enough to write a second implementation. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

- Flow format: [flow-spec.md](flow-spec.md).
- Hashes and identifiers: [hashing-spec.md](hashing-spec.md).
- What a host must do with the output: [host-contract.md](host-contract.md).
- Conformance cases: [`vectors/kernel-conformance.json`](vectors/kernel-conformance.json).

## 1. Operations

| Operation | Inputs | Output |
| --- | --- | --- |
| `start` | session id, event, flow, context | A commit creating version 0 of a new session |
| `advance` | session, event, flow, facts, context | A commit moving the session one step |
| `dedupKey` | `START` or `ADVANCE`, session id, event | The duplicate-detection key and intent hash (section 7) |
| `loadFlow` | flow | The flow hash, or the validation errors (flow-spec.md, section 9) |

Planned for 0.15 (record format draft.3, not implemented): a third operation, `migrate`,
that moves an open session to a new flow version by a mapping (section 12).

`start` and `advance` MUST only run on a flow that passed validation.

## 2. Inputs

Every input object rejects fields it does not define (`BAD_REQUEST`). Integers follow
hashing-spec.md, section 2. Times are integers in epoch milliseconds.

### 2.1 Event

The cause of a step: something that happened, proposed by a person, the host, an
integration or an AI model.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | | Unique id of this event, chosen by the host |
| `type` | string | yes | | Event type: the transition key looked up on the current node |
| `source` | string | yes | | Where the event came from (e.g. `ui`, `email-ingest`, `model:x@3`) |
| `caseId` | string | yes | | The case the event belongs to |
| `timestamp` | integer | yes | | When the event occurred, as reported by its source |
| `effectiveAt` | integer or null | no | `null` | Reserved for business effective time; recorded, not interpreted |
| `idempotencyKey` | string | yes | | The sender's retry key (section 7) |
| `actor` | `{type: string, id: string}` | yes | | Who proposed the event (flow-spec.md, section 7) |
| `payload` | object (integers only) | no | `{}` | Extra data. Not read by the kernel; included in the event hash |

The whole event, with defaults applied, is hashed into `eventHash`. The kernel decides
using only `type`, `caseId` and `actor.type`; the event `timestamp` is never used as the
decision time.

**Identifiers** (since 0.13). `type`, `actor.type` and `actor.id` MUST match
`^[A-Za-z0-9._:\-]{1,128}$`, the identifier rule of flow-spec.md, section 2. An event
that breaks it is refused as `BAD_REQUEST`, with reason `BAD_IDENTIFIER` and the
offending `field` and `value`, before the kernel runs. `actor.id` is covered because
verifiers compare it: they match person keys by actor id.

### 2.2 Decision context

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `asOf` | integer | yes | | The decision time, supplied by the host. The kernel has no clock |
| `contextRefs` | object: string → string | no | `{}` | Versions of everything outside the flow the decision relied on, e.g. `{"feed:sanctions": "2026-11-01@<hash>"}` |

`contextRefs` is recorded in the audit and covered by the decision hash, so each
decision records which external data versions applied.

### 2.3 Facts

`{"facts": {name: value, …}}`, default `{"facts": {}}`. Facts are computed by the host.
A value is a string (a status, e.g. `"check:screening": "PASS"`) or, since 0.14, a JSON
integer (e.g. `"case:due_at": 1767225600000`). Any other JSON value (a number with a
fraction or exponent, a boolean, `null`, an array or an object) is `BAD_REQUEST`, and so
is an integer outside the signed 64-bit range. Only facts declared by the flow are used
(section 4, steps 6–7), and each must have the kind the flow declares for it
(flow-spec.md, section 2.1).

A host MUST keep integer facts as integers: `"42"` is a string, and for an integer fact
it is refused with `INVALID_FACT_VALUE`, never converted.

### 2.4 Session

A session is the state of one case in one flow. The kernel creates it in `start`,
returns a new version from every `advance`, and the host stores it and passes it back
unchanged.

`stateEnteredAt` is what `state_age` measures from (flow-spec.md, section 5.1). It
differs from `updatedAt` on purpose: a self-loop, such as a reminder that returns to the
same state, updates `updatedAt` but must not reset the time spent in the state. A
session of format draft.1 has no `stateEnteredAt`; it is read as absent and refused at
step 0 of `advance` like any session of another format. A draft.2 session without it is
`BAD_REQUEST`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Session id, chosen by the host |
| `format` | string | The record format the session was started under (hashing-spec.md, section 9), e.g. `mowa.record/1-draft.2`. Never changes |
| `caseId` | string | The case, copied from the start event |
| `workflowId`, `workflowVersion` | string | The flow's `id` and `version` |
| `flowHash` | string | The flow hash the session is pinned to |
| `state` | string | Current node key |
| `variables` | object | Reserved for future use. `start` sets `{}`; `advance` copies it unchanged |
| `version` | integer | 0 after `start`, +1 per `advance` |
| `createdAt` | integer | `asOf` of the `start` |
| `updatedAt` | integer | `asOf` of the latest step |
| `stateEnteredAt` | integer | `asOf` of the step that moved the session into its current `state` (since 0.14, format draft.2). A step that stays in the same state leaves it unchanged |
| `lastResultHash` | string or null | `resultHash` of the commit that produced this version |

## 3. Start

`start(sessionId, event, flow, ctx)` runs these checks in order and returns the first
error:

1. `flow.status` is `ACTIVE`, else `FLOW_NOT_ACTIVE`.
2. `flow.effectiveFrom ≤ ctx.asOf`, and `ctx.asOf < flow.effectiveTo` when
   `effectiveTo` is set, else `OUTSIDE_EFFECTIVE_WINDOW`.
3. `event.actor.type` is in `flow.startActors`, else `START_UNAUTHORIZED`.

Then it builds the commit:

- **Session:** `id` = `sessionId`; `format` = the kernel's record format;
  `caseId` = `event.caseId`; `workflowId`,
  `workflowVersion` and `flowHash` from the flow; `state` = `startNode`;
  `variables` = `{}`; `version` = 0; `createdAt` = `updatedAt` = `stateEnteredAt` =
  `ctx.asOf`.
- **Facts:** none. The facts hash is computed over `{"facts": {}}`.
- **Effects:** the start node's `onEnter` list.
- **Audit:** `fromVersion`, `fromState`, `resolvedKey` and `prevResultHash` are `null`;
  `guardFailed` is `false`.
- **Concurrency predicate:** `expectedSessionVersion` = `null`, meaning the host MUST
  insert the session and fail if one with that id already exists.

The event `type` is recorded but not matched against any transition; by convention it
is a name such as `SESSION_INITIALIZED`.

## 4. Advance

`advance(session, event, flow, facts, ctx)` runs these checks **in this order** and
returns the first error. The order is part of the specification: two implementations
must report the same error for the same inputs.

0. `session.format` is the kernel's record format, else `UNSUPPORTED_FORMAT`. A kernel
   advances sessions of its own format only; a host runs one kernel per format
   (hashing-spec.md, section 9.3).
1. `flow.status` is not `DRAFT`, else `FLOW_NOT_ACTIVE`. (`DEPRECATED` is allowed, and
   the effective window is not checked: running sessions always finish.)
2. `session.workflowId` = `flow.id` and `session.workflowVersion` = `flow.version`, else
   `WORKFLOW_MISMATCH`.
3. `session.flowHash` = the flow's hash, else `FLOW_HASH_MISMATCH`.
4. `event.caseId` = `session.caseId`, else `CASE_MISMATCH`.
5. `ctx.asOf ≥ session.updatedAt`, else `TIME_REGRESSED`. Equal times are allowed.
6. For each supplied fact, in name order, that the flow declares:
   - a status fact's value is a string and one of the declared statuses, else
     `INVALID_FACT_VALUE` with reason `not_string` if it is an integer, and
     `INVALID_FACT_STATUS` if it is a string not in the list;
   - an integer fact's value is an integer, else `INVALID_FACT_VALUE` with reason
     `not_integer`, and from the declared `min` to `max` inclusive, else
     `INVALID_FACT_VALUE` with reason `out_of_range`.

   Undeclared facts are not checked, whatever their value.
7. Undeclared facts are removed. Everything that follows, including the facts hash,
   uses only the declared facts. (Hosts may therefore pass one shared pool of facts to
   several flows.)
8. `session.state` is a node of the flow, else `UNKNOWN_STATE`.
9. That node is not terminal, else `SESSION_TERMINAL`.
10. The node has a transition keyed `event.type`, else `NO_TRANSITION`.
11. `event.actor.type` is in the transition's `allowedActors`, else `UNAUTHORIZED`.
12. Every fact the guard refers to is present, else `MISSING_REQUIRED_FACT`
    (section 5.1).
13. The guard decides the target:
    - no guard, or the guard is true: the target is `to`;
    - the guard is false and `onGuardFail` is set: the target is `onGuardFail`, and
      `guardFailed` is `true`;
    - the guard is false and there is no `onGuardFail`: `GUARD_NOT_SATISFIED`.

    Evaluating a comparison can fail with `GUARD_OVERFLOW` (section 5.2); that error
    is returned in place of a target.

Then it builds the commit:

- **Session:** a copy of the input session with `state` = the target, `version` =
  `session.version + 1` (`VERSION_OVERFLOW` if that does not fit in an unsigned 64-bit
  integer), and `updatedAt` = `ctx.asOf`. `stateEnteredAt` = `ctx.asOf` if the target
  differs from `session.state`, and is unchanged if it is the same state (a self-loop,
  or an `onGuardFail` that routes back to the current state). All other fields are
  unchanged.
- **Effects:** the target node's `onEnter` list, in order. A fallback target emits its
  effects like any other.
- **Audit:** `fromVersion` = `session.version`, `fromState` = `session.state`,
  `resolvedKey` = `event.type`, `prevResultHash` = `session.lastResultHash`.
- **Concurrency predicate:** `expectedSessionVersion` = `session.version`, meaning the
  host MUST write the new session only if the stored version still equals it.

A conflict in the facts (say, two documents disagreeing) is **not** an error. Flows
route such cases with a guard and `onGuardFail`, and the result is a normal commit that
records `guardFailed: true`.

## 5. Guard evaluation

### 5.1 Every referenced fact must be present

Before evaluating, the kernel walks the guard depth-first, children in order:

- `status_is`: the fact `target` must be present.
- `none_with_status`: every **declared status** fact whose name starts with `prefix`
  must be present, checked in name order. Integer facts with that prefix are skipped.
- `fact_compare`, `asof_compare`: the fact `target` must be present.
- `state_age`: reads no fact.
- `all_of`, `any_of`, `not`: every child is checked, including children that would not
  change the result.

The first missing fact is reported as `MISSING_REQUIRED_FACT`. A missing fact is never
treated as false: the host must supply a status for everything the rule depends on, so
that a decision can never rest on missing information.

### 5.2 Evaluation

| `op` | Value |
| --- | --- |
| `status_is` | `facts[target] = status` |
| `none_with_status` | No declared status fact with a name starting with `prefix` has status `status` (integer facts are skipped) |
| `fact_compare` | `facts[target] cmp value` |
| `asof_compare` | `ctx.asOf cmp (facts[target] + offsetMs)` |
| `state_age` | `(ctx.asOf − session.stateEnteredAt) cmp ms` |
| `all_of` | Every child is true (true when empty) |
| `any_of` | Some child is true (false when empty) |
| `not` | The child is false |

`cmp` is `lt` (<), `le` (≤), `eq` (=), `ne` (≠), `ge` (≥) or `gt` (>), comparing
signed 64-bit integers. The sum in `asof_compare` and the difference in `state_age` are
computed in signed 64-bit arithmetic with a check: if the result does not fit, the step
fails with `GUARD_OVERFLOW`. It never wraps or saturates.

So that the same inputs give the same error, evaluation **does not short-circuit**: every
node of the guard is evaluated, depth-first, children in order, and the first overflow
in that order is reported, even in a branch that would not change the result. (This
matches section 5.1, which also visits every branch.)

`state_age` is never negative for a session the kernel produced: `stateEnteredAt ≤
updatedAt ≤ ctx.asOf` (step 5). A `start` has no guard, so `state_age` never runs on
one.

Evaluation always terminates (depth ≤ 16) and has no side effects.

## 6. Lifecycle

| | `DRAFT` | `ACTIVE` | `DEPRECATED` |
| --- | --- | --- | --- |
| `start` | `FLOW_NOT_ACTIVE` | Allowed within `[effectiveFrom, effectiveTo)` | `FLOW_NOT_ACTIVE` |
| `advance` | `FLOW_NOT_ACTIVE` | Allowed | Allowed |

Lifecycle fields are outside the flow hash, so deprecating a flow does not change the
hash its sessions are pinned to (flow-spec.md, section 8).

## 7. Duplicate requests

Events can arrive more than once (retries, double clicks, redelivered messages). The
kernel keeps no memory, so detecting duplicates is the host's job, using two values the
kernel computes (hashing-spec.md, sections 4.3 and 4.6):

- **`dedupKey`** = H({op, sessionId, caseId, idempotencyKey}). It depends only on the
  operation, the session, the case and the sender's `idempotencyKey`, so the host can
  compute it **before** calling the kernel, and it stays the same however the facts,
  `asOf` or the event's `id` and `timestamp` differ between deliveries. Every commit
  carries its `dedupKey`.
- **`intentHash`** = H({actor, caseId, effectiveAt, payload, source, type}): what the
  event asks for, without its transport details (`id`, `timestamp`, `idempotencyKey`).

A host uses them as follows (host-contract.md, section 4): if a commit with the same
`dedupKey` exists and its intent hash matches, return that commit instead of running
the step again; if the intent differs, the sender reused a key for a different request,
which is an error.

## 8. The commit

| Field | Meaning |
| --- | --- |
| `newSession` | The session after the step (section 2.4), with `lastResultHash` set |
| `expectedSessionVersion` | `null` from `start` (insert); the previous version from `advance` (compare-and-swap) |
| `audit` | The audit record (below) |
| `kernelVersion` | The version of the kernel that made the commit, e.g. `"0.14.0"`. Information only: outside every hash, since 0.13 (before, it was in the audit record) |
| `dedupKey` | Section 7 |
| `outbox` | Effects to carry out: `[{id, kind, payload}]`, in `onEnter` order |

Audit record fields:

| Field | Meaning |
| --- | --- |
| `transitionId` | Unique id of this step (hashing-spec.md, 4.6) |
| `sessionId`, `caseId` | Session and case |
| `fromVersion` | Version the step applied to; `null` for `start` |
| `eventId`, `eventType` | From the event |
| `resolvedKey` | Transition key taken; `null` for `start` |
| `fromState`, `toState` | Node before (`null` for `start`) and after |
| `guardFailed` | `true` if the `onGuardFail` route was taken |
| `workflowId`, `workflowVersion`, `flowHash` | The flow that decided |
| `format` | The record format, equal to the session's |
| `decisionHash` | What the decision was based on (hashing-spec.md, 4.5) |
| `contextRefs` | From the context |
| `factsHash` | Hash of the declared facts used (hashing-spec.md, 4.4) |
| `actor` | From the event |
| `timestamp` | `ctx.asOf`, the decision time |
| `prevResultHash` | The previous commit's `resultHash`; `null` for `start` |
| `resultHash` | Hash over the whole commit, chaining the audit trail (hashing-spec.md, 4.7) |

The host MUST persist the commit atomically, or not at all (host-contract.md,
section 3). An error produces no commit, and the host writes nothing.

## 9. Errors

Errors are objects with a `code` and the details shown.

| Code | Details | From | Cause |
| --- | --- | --- | --- |
| `UNSUPPORTED_FORMAT` | `session`, `kernel` (formats) | advance | The session was started under another record format |
| `FLOW_NOT_ACTIVE` | `flowId`, `version` | start, advance | Lifecycle (section 6) |
| `OUTSIDE_EFFECTIVE_WINDOW` | `asOf` | start | Outside the effective window |
| `START_UNAUTHORIZED` | `actor` | start | Actor type not in `startActors` |
| `WORKFLOW_MISMATCH` | `session`, `flow` (each `id@version`) | advance | Different flow id or version |
| `FLOW_HASH_MISMATCH` | `session`, `flow` (hashes) | advance | Different flow content |
| `CASE_MISMATCH` | `sessionCase`, `eventCase` | advance | Event for another case |
| `TIME_REGRESSED` | `asOf`, `sessionUpdatedAt` | advance | Decision time earlier than the last step |
| `INVALID_FACT_STATUS` | `fact`, `status` | advance | A declared status fact has a status the flow does not allow |
| `INVALID_FACT_VALUE` | `fact`, `reason` | advance | A declared fact's value has the wrong kind or is out of bounds. `reason` is `not_string`, `not_integer` or `out_of_range` (since 0.14) |
| `UNKNOWN_STATE` | `state` | advance | The session's state is not in the flow |
| `SESSION_TERMINAL` | `state` | advance | The session has ended |
| `NO_TRANSITION` | `state`, `key` | advance | No transition for this event type here |
| `UNAUTHORIZED` | `state`, `key`, `actor` | advance | Actor type not allowed on this transition |
| `MISSING_REQUIRED_FACT` | `fact` | advance | A fact the guard needs was not supplied |
| `GUARD_NOT_SATISFIED` | `state`, `key` | advance | Guard false and no `onGuardFail` |
| `GUARD_OVERFLOW` | `op` | advance | A comparison's sum or difference does not fit in a signed 64-bit integer (since 0.14) |
| `VERSION_OVERFLOW` | | advance | Session version cannot be incremented |
| `SERIALIZATION` | `reason` | start, advance | A value could not be hashed. Not expected for inputs that were read successfully |

Errors about the request itself (unreadable JSON, unknown fields, an invalid flow, an
event identifier that breaks the rule of section 2.1) are reported by the interface, not
the kernel (host-contract.md, section 2). A session without `format`, written by kernel
0.12.0 or earlier, is refused as `BAD_REQUEST` the same way: such sessions finish on
the release that started them (host-contract.md, section 6.2).

## 10. Determinism

The guarantee is: **same inputs, same output, byte for byte, on every platform.** The
implementation enforces it as follows, and a second implementation MUST do the same:

- no clock, no randomness, no I/O, no environment variables;
- no floating-point numbers anywhere, in inputs, outputs or arithmetic;
- maps iterated in sorted key order, never insertion or hash order;
- every hash over canonical JSON (hashing-spec.md, section 2).

No hash depends on the kernel version. `format` is covered by `resultHash`;
`kernelVersion` sits on the commit, outside every hash. Two releases that write the same
format give byte-identical hashes for every step both accept (hashing-spec.md,
section 9.2). Any change to a formula in hashing-spec.md is a new record format and is
announced in the changelog.

## 11. Conformance

An implementation conforms to this specification if it passes every case in
[`vectors/kernel-conformance.json`](vectors/kernel-conformance.json) and
[`vectors/basic-approval.json`](vectors/basic-approval.json). CI runs them on every
change (`js-smoke/verify-conformance.mjs`, `js-smoke/verify-spec.mjs`); for every
successful step it also recomputes each hash with the independent implementation of
hashing-spec.md that `@mowaos/verify` ships (`packages/verify/src/spec-hash.ts`, plain
TypeScript that shares no code with the kernel). The same vectors, with `vectors/flow-validation.json`, also run against the
native build (`crates/mowa-wasm/tests/vectors.rs`, part of `cargo test`), so a host that
links the Rust crates directly reaches the same decisions as one that loads the WASM.

## 12. Migrate (planned for 0.15, format draft.3)

**Draft, not implemented.** No released kernel has this operation. It is specified here
so a kernel and an independent hasher can be built against it; it may change until 0.15
ships. The rules it enforces, the mapping and the approval are in
[migration.md](migration.md); hashes in hashing-spec.md, section 4.8.

`migrate(session, event, oldFlow, newFlow, mapping, ctx)`. `event.type` MUST be
`mowa.migrate`, and `mapping` MUST be a well-formed `mowa.migration-mapping/1-draft`
(migration.md, section 3); otherwise the interface refuses the request as `BAD_REQUEST`
before the kernel runs. There are no facts.

It runs these checks **in this order** and returns the first error:

0. `session.format` is the kernel's record format or the one before it (draft.2 for a
   draft.3 kernel), else `UNSUPPORTED_FORMAT`.
1. `event.actor.type` is neither `AI` nor `SYSTEM`, else `MIGRATION_ACTOR`. This is the
   only place the kernel gives those reserved names a meaning of their own.
2. `oldFlow.status` is not `DRAFT`, and `newFlow.status` is `ACTIVE`, else
   `FLOW_NOT_ACTIVE`. `newFlow.effectiveFrom ≤ ctx.asOf`, and `ctx.asOf < newFlow.effectiveTo`
   when set, else `OUTSIDE_EFFECTIVE_WINDOW`.
3. `session.workflowId` = `oldFlow.id` = `newFlow.id`, `session.workflowVersion` =
   `oldFlow.version`, and `newFlow.version` ≠ `oldFlow.version`, else `WORKFLOW_MISMATCH`.
4. `session.flowHash` = the hash of `oldFlow`, else `FLOW_HASH_MISMATCH`.
5. `mapping.from.flowHash` = `session.flowHash` and `mapping.to.flowHash` = the hash of
   `newFlow`; `mapping.from.format`, when set, = `session.format`; `mapping.to.format`, when
   set, = the kernel's format. Else `MAPPING_MISMATCH`, with the `field` that differs.
6. Every key of `mapping.states` is a non-terminal node of `oldFlow`, else
   `MAPPING_INVALID`, with the `state`.
7. `event.caseId` = `session.caseId`, else `CASE_MISMATCH`.
8. `ctx.asOf ≥ session.updatedAt`, else `TIME_REGRESSED`.
9. `session.state` is a node of `oldFlow`, else `UNKNOWN_STATE`; that node is not
   terminal, else `SESSION_TERMINAL`.
10. `session.state` is a key of `mapping.states`, else `STATE_NOT_MAPPED`.
11. The target, `mapping.states[session.state]`, is a node of `newFlow` and not terminal,
    else `MIGRATION_TARGET`, with `reason` `missing` or `terminal`.

Then it builds the commit:

- **Session:** a copy of the input session with `format` = the kernel's format,
  `workflowVersion` = `newFlow.version`, `flowHash` = the hash of `newFlow`, `state` = the
  target, `version` = `session.version + 1` (`VERSION_OVERFLOW` if that does not fit) and
  `updatedAt` = `ctx.asOf`. `stateEnteredAt` and `variables` are unchanged, even when the
  state's name changes.
- **Facts:** none. The facts hash is computed over `{"facts": {}}`.
- **Effects:** none. The target's `onEnter` list is not emitted.
- **Audit:** as for `advance` (section 8), with `resolvedKey` = `null`, `guardFailed` =
  `false`, `workflowVersion` and `flowHash` of the new flow, `fromFlowHash` = the hash of
  `oldFlow` and `mappingHash` = the mapping's hash. On `start` and `advance` steps of
  draft.3, `fromFlowHash` and `mappingHash` are `null`.
- **Concurrency predicate:** `expectedSessionVersion` = `session.version`.
- **Duplicate key:** `dedupKey` with `op` = `"migrate"` (section 7; the `dedupKey`
  operation takes `MIGRATE`).

New error codes:

| Code | Details | Cause |
| --- | --- | --- |
| `MIGRATION_ACTOR` | `actor` | An `AI` or `SYSTEM` actor tried to migrate |
| `MAPPING_MISMATCH` | `field` | The mapping names other flows or formats than the session and flows given |
| `MAPPING_INVALID` | `state` | A mapping key is not a non-terminal state of the old flow |
| `STATE_NOT_MAPPED` | `state` | The session's state is not in the mapping |
| `MIGRATION_TARGET` | `state`, `reason` | The target state is missing from the new flow (`missing`) or is terminal (`terminal`) |
