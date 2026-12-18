# Migration

**Draft.** This document sets the rules for moving open cases to a new version of their
flow. Two parts:
- **The migration preview** (section 5) is in `@mowaos/verify` from the next release
  (`mowa-verify migrate-preview`, and `previewMigration` for scripts and browsers). It is
  simulated: it records nothing.
- **The recorded migration step** (sections 2–4) is planned for a later release. It will
  add a third kernel operation next to `start` and `advance`, and a new record format.
  Until then, a session stays on the flow it started with.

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

## 4. The recorded step (planned)

Not specified yet. It will define the operation's inputs and outputs, the record format
it writes, who may approve a migration (a person per case, or an operator for a batch of
cases), what the approval signs, and the verifier's checks. The rules in section 2 and the
mapping in section 3 are fixed inputs to that design.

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

**How it is simulated.** The kernel keeps no state, so the preview takes a copy of each
case's last session, applies rules 5–8 (new `flowHash` and `workflowVersion`, the mapped
state, `version` + 1, `stateEnteredAt` and `variables` kept) and asks the kernel about the
next events. Nothing is recorded. When the recorded step exists, the preview will run it
as a dry run instead. A format change in `to.format` is noted but not simulated.

The report (`mowa.migration-preview/1-draft`) has `simulated: true`, the old and new flow,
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

- The recorded migration step (section 4).
- Whether `attention` should also cover a target state with fewer allowed actor types.
- A playground view.
