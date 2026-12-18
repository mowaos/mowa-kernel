# Migration

**Draft.** This document sets the rules for moving open cases to a new version of their
flow. Two parts:
- **The migration preview** (section 5) is in `@mowaos/verify` (`mowa-verify
  migrate-preview`, and `previewMigration` for scripts and browsers). It records nothing:
  from 0.15 it is a dry run of the kernel's `migrate`; with an older kernel, a simulation.
- **The recorded migration step** (sections 2–4) is planned for 0.15. Section 4 is its
  draft design: a third kernel operation next to `start` and `advance`, record format
  `mowa.record/1-draft.3`, and approval by a person or an operator batch. Until then, a
  session stays on the flow it started with.

The mapping and report are draft formats and may change before 1.0. Like hashing-spec.md,
this document uses MUST, SHOULD and MAY as in RFC 2119.

## 1. Why

A session is pinned to its flow by `flowHash`, and `advance` refuses any other flow
([kernel-spec.md](kernel-spec.md), section 9: `FLOW_HASH_MISMATCH`, `WORKFLOW_MISMATCH`).
That keeps every step replayable. But a fixed or improved flow then only reaches new
cases. Migration moves open cases to the new flow as a **recorded step**, so the change is
in the record and the verifier can check it.

The [replay diff](replay-diff.md) answers a different question: what would the new flow
have done with cases already recorded, re-run from `start`. The preview answers: if these
open cases move now, where do they land, and what can happen next?

## 2. Rules

A migration:

1. **Stays within one workflow.** The new flow MUST have the same `id`. A different id is
   a new workflow, not a migration.
2. **Moves open cases only.** A case in a terminal state stays where it is.
3. **Uses an explicit state mapping** (section 3). A case whose state isn't listed MUST
   NOT move.
4. **Never moves a case into a terminal state.** Closing a case takes an event with an
   actor.
5. **Keeps `stateEnteredAt`.** Time guards (`state_age`) keep counting from when the case
   really entered its state, so an upgrade can't silently extend or reset a clock.
6. **Sends no entry effects.** The target state's `onEnter` effects are not emitted: a
   migration moves a case, it never sends or calls anything.
7. **Copies `variables` unchanged.**
8. **Is a normal step in the chain:** `version` + 1, chained on the previous result hash.
   A case that moved on since the migration was approved therefore can't be migrated by
   that approval.

## 3. The mapping

```json
{
  "type": "mowa.migration-mapping/1-draft",
  "from": { "flowHash": "<old flow hash>", "format": "mowa.record/1-draft.2" },
  "to":   { "flowHash": "<new flow hash>" },
  "states": { "waiting": "waiting", "proposed": "awaiting_review" }
}
```

| Field | Rule |
| --- | --- |
| `type` | MUST be `mowa.migration-mapping/1-draft` |
| `from.flowHash`, `to.flowHash` | 64-character lowercase hex. MUST differ. `to.flowHash` MUST be the new flow's hash |
| `from.format`, `to.format` | Optional. When `from.format` is given, only sessions of that record format move |
| `states` | Old state → new state. Non-empty. Every key MUST be a non-terminal state of the old flow. Same names are not implied: list `"waiting": "waiting"` to keep a state |

No other field is allowed. The same mapping is what the preview reads and what the
recorded step will approve, so a person previews exactly what they approve.

## 4. The recorded step (0.15)

**Draft.** The kernel operation (section 4.2) is in the 0.15 kernel and specified in
kernel-spec.md, section 12; `@mowaos/verify` 0.15 replays migration steps and checks
their approvals (section 4.5); `@mowaos/host-browser` has `migrateSession`, and
`mowa-mcp migrate` signs per case or by batch. This section may change until 0.15 ships.

### 4.1 Overview

Release 0.15 adds a third kernel operation, `migrate`, and record format
`mowa.record/1-draft.3` (hashing-spec.md, sections 4.8 and 9.1). `migrate` moves one open
session to a new flow by a mapping, as a normal chained step, and enforces rules 1–8
itself, so a verifier's replay enforces them too. The kernel never checks an approval: the
approval travels in the step's `contextRefs`, which `decisionHash` covers, and the
verifier checks it (section 4.5).

A draft.3 kernel's `migrate` also accepts a **draft.2** session: that is how an open
draft.2 case reaches a fixed flow, and draft.3, in one step. Nothing else of draft.2 is
read by a draft.3 kernel; `advance` stays strict (kernel-spec.md, section 4, check 0).

### 4.2 The operation

`migrate(session, event, oldFlow, newFlow, mapping, ctx)`; kernel-spec.md, section 12,
gives the checks, their order and the commit. In short:

- **The event** is a normal event (kernel-spec.md, section 2.1) of type `mowa.migrate`.
  Its actor is the person or operator who approved; actor types `AI` and `SYSTEM` are
  refused (`MIGRATION_ACTOR`): agents propose, they never migrate. The kernel reads no
  payload.
- **No facts.** The step's facts hash is that of `{"facts": {}}`, as for `start`.
- **The commit:** the session moves to the new flow (`flowHash`, `workflowVersion`), the
  mapped state and the kernel's format, with `version` + 1 and `stateEnteredAt` and
  `variables` kept. The outbox is empty. The audit record names the old flow
  (`fromFlowHash`) and the mapping (`mappingHash`); `resultHash` covers both.

**The mapping hash** is the SHA-256 of the mapping's canonical JSON, exactly as supplied:
optional fields that are left out stay out (hashing-spec.md, section 4.8).

### 4.3 Approval

Every migration step carries exactly one approval, in `ctx.contextRefs`:

| Approval | References | Signed structure |
| --- | --- | --- |
| A person, for one case | `mowa.personKey`, `mowa.personSig` ([person-signatures.md](person-signatures.md)) | `mowa.migration-signature/1`, below |
| An operator, for a batch of cases | `mowa.migration` ([context-refs.md](context-refs.md), section 9) | `mowa.migration-batch/1`, section 4.4 |

A step that carries both, or neither, has no valid approval. A step that carries both is
`MALFORMED`.

**A person's approval** signs, in canonical JSON:

```json
{"eventHash":"<eventHash>","mappingHash":"<mappingHash>","prevResultHash":"<resultHash of the previous step>","sessionId":"<session id>","type":"mowa.migration-signature/1"}
```

It is `mowa.person-signature/2` with the mapping added: an event payload holds integers
only, so the event hash cannot name the mapping, and without `mappingHash` a host could
apply a signed migration with another mapping. Keys, `keyId` and the `person:` actor rule
are as for person signatures, from `--people`.

### 4.4 Operator batches

An operator approves many cases with one signature. The batch, in canonical JSON:

```json
{"fromFormat":"mowa.record/1-draft.2","mappingHash":"<64 hex>","notAfter":1767225600000,"operatorId":"operator:ops","root":"<64 hex>","size":3,"toFormat":"mowa.record/1-draft.3","type":"mowa.migration-batch/1"}
```

| Field | Rule |
| --- | --- |
| `operatorId` | The operator, by the identifier rule (flow-spec.md, section 2). The verifier looks up its key by this id, so the id is covered by the signature. Each migration step's `event.actor.id` MUST equal it |
| `mappingHash` | The mapping every case in the batch moves by |
| `fromFormat`, `toFormat` | The record format of the cases before and after |
| `root`, `size` | The root and leaf count of the tree over the cases. `size` ≥ 1 |
| `notAfter` | Optional, epoch milliseconds. A migration step whose decision time (`audit.timestamp`) is later does not count as approved by the batch |

**Leaves.** One per case, in canonical JSON:
`{"prevResultHash":"<64 hex>","sessionId":"<session id>","type":"mowa.migration-leaf/1"}`.
`prevResultHash` is the result hash of the case's latest step when the batch was built, so
a case that moved on since cannot use the batch (rule 8). The tree is the one anchors use
(RFC 9162, section 2.1; [anchoring.md](anchoring.md), section 3): leaf hash
`SHA-256(0x00 ‖ leaf bytes)`, node hash `SHA-256(0x01 ‖ left ‖ right)`. Leaf order is the
operator's choice.

**In the bundle.** The verification bundle carries the batches its steps name, keyed by
`H(batch)` (host-contract.md, section 6.1):

```json
"migrationBatches": { "<H(batch)>": { "batch": {"…": "as above"}, "keyId": "<64 hex>", "sig": "<base64>" } }
```

`sig` signs the batch's canonical JSON, with the key's algorithm (hashing-spec.md,
section 11). Each step names its batch, its leaf and the inclusion path in `mowa.migration`
(context-refs.md, section 9). For a batch of one the path is empty.

**`notAfter`.** Without it, a batch stays usable for every case it lists until that case
takes another step. With it, the approval ends at a known time. `audit.timestamp` is the
host's decision time, which the kernel only requires not to go backwards; an anchor over
the step bounds it from outside (anchoring.md).

### 4.5 What a verifier checks

For each step whose audit record has a non-null `fromFlowHash`:

1. **Replay.** The bundle holds both flows (`flows`) and the mapping (`mappings`, keyed by
   `mappingHash`). The mapping hashes to the audit's `mappingHash`. The step replays with
   `migrate` on the reference kernel of draft.3, and the commit matches.
2. **The approval** (section 4.3):
   - **person:** the signature over `mowa.migration-signature/1` verifies with the key
     `--people` trusts for the actor id;
   - **operator batch:** the batch is in `migrationBatches`; its signature verifies with
     the key `--operators` trusts for `operatorId` and `keyId`; `event.actor.id` equals
     `operatorId`; the batch's `mappingHash` equals the audit's; `fromFormat` equals the
     previous step's format and `toFormat` the step's; the leaf built from the step's
     `sessionId` and `prevResultHash` is at `leaf` in the tree by `path`, with the batch's
     `root` and `size`; `notAfter`, if set, is not before `audit.timestamp`.
3. **Report:** each batch once, as one decision covering `size` cases, with the cases this
   bundle holds; each person-approved migration as a signed step.
4. **Verdict:** a migration step without an approval (`MISSING`), with one by a key the
   verifier was not given (`UNTRUSTED`: not evidence), or approved by a batch whose
   `notAfter` is before its decision time (`EXPIRED`) is reported, and fails only under
   `--require-migration-approval`. An approval that is malformed, does not verify
   (`SIGNATURE_INVALID`), or names a batch that does not cover the step (`NOT_COVERED`:
   another operator, mapping, format or case, or a case that moved on) always fails, as
   a person signature that does not verify does. A step that carries `mowa.migration` but
   is not a migration is `MALFORMED`, and so is a migration signed with the person names
   from before 0.13 (`personKey`, `personSig`).
5. **Batches** are checked whole: the batch hashes to its key in `migrationBatches`, it
   has exactly the fields of section 4.4 (an unknown field is `MALFORMED`: the signature
   would cover it), and `keyId` and `sig` are well formed. A tool SHOULD warn above
   10,000 cases (section 4.6); `mowa-verify` prints a warning on stderr.

Operator keys come only from the verifier's own configuration: `--operators <file>`, one
`<operatorId>=[<algorithm>:]<base64 public key>` per line (hashing-spec.md, section 11.2),
or `--operators <id>=<key>` (repeatable). They are a separate list from `--people`: an
operator approving a batch is a different trust decision from a person acting on a case.

### 4.6 Limits

- A command-line tool SHOULD warn above 10,000 cases in one batch, to keep paths short;
  the format sets no limit.
- No agent tool migrates. A read-only preview tool may come later.
- `stateEnteredAt` carries over by rule 5, so a time guard may be due at once after a
  migration. The preview flags these cases (section 5).

## 5. The preview

`previewMigration(bundles, newFlow, mapping, kernel, options)` takes verification bundles,
the new flow and a mapping, and reports for each **open** case on the mapping's old flow:

| Result | Meaning |
| --- | --- |
| `moves` | Mapped; the next moves from the new state are the same as from the old one |
| `moves-changed` | Mapped; the next moves differ: an event gone or new, other actors, or another outcome |
| `attention` | Mapped into a **different** state, and that skips moves the case was waiting for (they're no longer possible), sends no entry effects the state has (rule 6), or carries a time guard's clock over (rule 5). A person should look before approving |
| `refused-unmapped` | Its state isn't in the mapping. It stays |
| `refused-target` | The target is missing from the new flow or is terminal. It stays |

Closed cases and cases on another flow are counted and left out.

**Next moves.** For each transition out of the state, the preview asks the kernel what
the event would do, with the first allowed actor type, the case's **last recorded facts**
and a chosen time (`asOf`; default: the latest recorded time in the bundles). These are
hints: a real step uses the facts the host supplies at the time.

**Renamed states.** A mapped state that the new flow no longer has counts as renamed: a
move into it before compares equal to a move into its mapped state after, so a rename
alone is not a change. A state both flows have is compared as it is, even when the mapping
moves open cases out of it. The report lists the renamed states (`renamed`).

**A dry run (since 0.15).** The kernel keeps no state, so the preview runs the kernel's
own `migrate` on each case's last session, with a preview event and no approval, and
asks the kernel about the next events from the session it returns. Nothing is recorded,
and approvals are not checked. A case the kernel's `migrate` refuses for a reason the
mapping checks above don't cover (another format, workflow or flow, for example) is
`refused-kernel`, with the kernel's code. With a kernel before 0.15, which has no
`migrate`, the preview simulates the move instead: it takes a copy of the session and
applies rules 5–8 (new `flowHash` and `workflowVersion`, the mapped state, `version` + 1,
`stateEnteredAt` and `variables` kept), and a format change in `to.format` is noted but not
simulated.

The report (`mowa.migration-preview/1-draft`) has `simulated` (false for a dry run), the old and new flow,
the kernel, `asOf`, `ok` (false when any case is refused or needs attention), totals,
groups of cases with the same result, states and reasons, the renamed states, and every
case with its moves before and after.

### Command line

```bash
npx @mowaos/verify migrate-preview --flow new.flow.json --map mapping.json bundles/
```

The bundles are verified first (`--no-verify` skips it). `--as-of` takes milliseconds or
an ISO time. `--json` prints the report. Exit codes: 0 every open case moves, 1 a case is
refused or needs attention, 2 bad input or a bundle failed verification.

## 6. What a preview shows, and what it doesn't

- It shows where open cases would land and what the new flow would allow next.
- It decides nothing, records nothing and can't be signed.
- Its guard results use the last recorded facts; live facts may differ.
- Like the diff, it can't see attempts that were refused, because they aren't recorded.

## 7. Open items

- Implementing the recorded migration step (section 4), in 0.15.
- Whether flows should be barred from using event types that start with `mowa.`, which
  the migration event uses.
- Whether `attention` should also cover a target state with fewer allowed actor types.
- A playground view.
