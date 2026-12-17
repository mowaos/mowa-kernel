# Replay diff

**Draft.** In `@mowaos/verify` from the next release (`mowa-verify diff`, and
`diffBundles` for scripts and browsers). The report and the expectations file are draft
formats and may change before 1.0.

A replay diff answers one question: **what would a changed flow have done with the cases
you have already recorded?** It re-runs each recorded case under a *candidate* flow,
using the inputs the record holds, and reports which outcomes would differ. It runs
locally, against verification bundles, and changes no kernel, hash or record format.

Like hashing-spec.md, this document uses MUST, SHOULD and MAY as in RFC 2119.

## 1. What it covers, and what it doesn't

**It covers changes to a flow:**
- states and transitions;
- the actor types allowed on each transition;
- guards and `onGuardFail`;
- declared facts;
- the effects a state emits on entry.

**It doesn't cover:**

- **Attempts that were refused.** A record holds accepted steps only, because a refusal
  records nothing ([kernel-spec.md](kernel-spec.md), section 9). So the diff can show
  where a candidate would refuse or reroute what was accepted. It **can't** show what a
  looser flow would have accepted, since those attempts left no trace.
- **How a host computes its facts.** Facts are inputs, recorded as supplied
  ([host-contract.md](host-contract.md), section 6). The diff re-uses them as they are.
  A change to the host's own rules for computing facts is outside the kernel and outside
  this tool.
- **What happens after the first difference.** Later recorded events were made by
  people and systems reacting to the *old* outcome. After a case first diverges, its
  remaining steps are **not comparable**, and the diff doesn't count them (section 4).
- **People's decisions on effects** (`effectStatuses`). The diff compares the effects a
  step emits, not whether someone later confirmed or rejected them.

## 2. Inputs

- **A corpus:** one or more bundles in the `mowa.verification-bundle/1` format.
- **A candidate flow:** a flow document ([flow-spec.md](flow-spec.md)).
- **Optionally, an expectations file** (section 6).

The tool SHOULD verify every bundle first, as `@mowaos/verify` does, and refuse to diff
a bundle that fails. Without that check, the baseline is only what the file claims. An
option MAY skip verification, and the report then records that it was skipped.

## 3. Re-running a case

A case is a session in the corpus. A session is **in scope** when its flow has the same
`id` as the candidate. Every other session is reported as **not applicable**.

For an in-scope session, the tool re-runs every recorded step, in order, on the current
kernel, using the candidate flow:

1. **`start`.** The recorded session id, event and context, with the candidate flow.
2. **Each `advance`.** The session from the candidate's previous commit, with the
   recorded event, facts and context.

**Rules:**

- **Lifecycle overrides.** The candidate's `status`, `effectiveFrom` and `effectiveTo`
  MAY be overridden for the re-run, so that a `DRAFT` flow can be tested against old
  dates. These fields aren't part of `flowHash` ([flow-spec.md](flow-spec.md), section
  2), so overriding them doesn't change the candidate's hash, and the report names the
  candidate by its real `flowHash`.
- **Inputs are used exactly as recorded.** Nothing is added, dropped or rewritten.
  Facts are passed as supplied, including facts the old flow didn't declare, so a
  candidate that newly declares a fact can read a value the host did supply.
- **The current kernel.** Cases recorded under an earlier record format are re-run under
  the current kernel. That's sound, because no hash is compared.
- **Stop at the first divergence.** The re-run of a case stops at its first step whose
  outcome differs (section 4), or at its first refusal.

## 4. Outcomes

The **outcome** of a step is one of these:

- **accepted:** `toState`, `guardFailed`, `terminal` (whether `toState` is a terminal
  node of the flow), and the list of effects emitted, each as `kind` and `payload`, in
  order;
- **refused:** the kernel's error code.

The recorded outcome is read from the step's commit (`audit.toState`,
`audit.guardFailed`, `outbox[].kind` and `outbox[].payload`), with `terminal` taken from
the recorded flow. The candidate's comes from its re-run commit and the candidate flow.

Every recorded step is accepted. Two outcomes are **equal** when they are both accepted
and these all match:
- `toState`;
- `guardFailed`;
- `terminal`;
- the effect lists, compared as canonical JSON ([hashing-spec.md](hashing-spec.md), section 2).

Hashes, ids and timestamps are never compared, because every flow edit changes them.

Each in-scope case gets exactly one **result**:

| Result | When |
| --- | --- |
| `unchanged` | Every step's outcome is equal |
| `changed` | A step is accepted with a different outcome. The first such step is reported |
| `needs-facts` | A step is refused with `MISSING_REQUIRED_FACT`: the candidate reads a fact that was never supplied |
| `refused` | A step is refused with any other code (for example `UNAUTHORIZED`, `NO_TRANSITION`, `GUARD_NOT_SATISFIED`, `INVALID_FACT_STATUS`) |
| `not-applicable` | The session's flow has a different `id` from the candidate |

For a case that is not `unchanged`, the report gives the **first divergent step**:
- the session id and case id;
- the step's `version`;
- its event type;
- the state it was in (`fromState`);
- the recorded outcome and the candidate's outcome.

## 5. Report

The report groups the first divergent steps by
`(result, fromState, eventType, old toState, new toState or refusal code)`. Each group
has a count and the cases in it.

Human-readable output is free-form. The JSON report (draft) has this shape:

```json
{
  "format": "mowa.diff-report/1-draft",
  "candidate": { "flowId": "…", "version": "…", "flowHash": "…" },
  "kernel": { "version": "…", "format": "…" },
  "baselineVerified": true,
  "ok": true,
  "totals": {
    "cases": 0, "unchanged": 0, "changed": 0, "needsFacts": 0,
    "refused": 0, "notApplicable": 0, "expected": 0, "unexpected": 0
  },
  "groups": [
    {
      "result": "changed",
      "fromState": "…",
      "eventType": "…",
      "was": { "toState": "…" },
      "now": { "toState": "…" },
      "expected": false,
      "count": 0,
      "cases": [{ "sessionId": "…", "caseId": "…", "version": 0 }]
    }
  ],
  "unusedExpectations": []
}
```

- For a `refused` or `needs-facts` group, `now` is `{ "refusal": "<code>" }`.
- `was` and `now` carry the full outcome (section 4). The example shows only `toState`.
- `kernel` is the kernel that re-ran the cases. `ok` is true when no difference is
  unexpected, as exit code 0.
- Groups are sorted by count, largest first, and the cases in each group by session id,
  so the same inputs give the same report.

**Exit codes**, aligned with `mowa-verify`:

| Code | Meaning |
| --- | --- |
| 0 | No unexpected differences |
| 1 | At least one difference not covered by the expectations file |
| 2 | Bad input, or a bundle in the baseline failed verification |

Without an expectations file, every difference is unexpected.

## 6. Expectations file (draft)

The expectations file lists the differences a change was meant to make, so a diff can
run in CI and fail only on the others.

```json
{
  "format": "mowa.diff-expectations/1-draft",
  "expect": [
    { "fromState": "pending", "eventType": "REQUEST_CALL", "was": "approved", "now": "needs_review" },
    { "eventType": "REQUEST_CALL", "refusal": "UNAUTHORIZED" }
  ]
}
```

**Rules:**

- An entry matches a group when every field it gives is equal. A field it leaves out
  matches anything.
- `was` and `now` are `toState` values.
- `refusal` matches a refused or needs-facts group by its code.
- A group that some entry matches is marked `expected`.
- An entry that matches no group is reported as an **unused** expectation, so a stale
  file shows up. It doesn't change the exit code.

## 7. Running it

```bash
npx @mowaos/verify diff --flow candidate.flow.json bundles/ --expect expected.json
```

- Each argument is a bundle, a folder (every `.json` file in it) or `-` for standard
  input.
- `--json` prints the report.
- `--no-verify` skips verifying the bundles first.
- `--wasm` names another kernel.

From JavaScript, in Node or a browser, pass the kernel as with `verifyBundle`:

```js
import { loadKernel } from "@mowaos/kernel";
import { diffBundles } from "@mowaos/verify";
const report = diffBundles(bundles, candidateFlow, await loadKernel(), { expectations, baselineVerified: true });
```

`diffBundles` doesn't verify. Call `verifyBundle` on each bundle first, and pass
`baselineVerified: true` only if all of them passed.

`diffSession(session, bundle.flows, candidateFlow, kernel)` re-runs one session and
returns every step side by side, each `same`, `diverged` or `not-comparable`. The
[playground](https://mowaos.github.io/mowa-kernel/)'s "What if the rules changed?" panel
uses both functions on a seeded history.

## 8. Performance

A diff re-runs each step once. The record already holds the baseline, so the old flow
is never replayed. Verifying the baseline first costs more than the re-run itself.
Published figures will give their conditions: hardware, runtime, steps per case, and
whether verification was included ([benchmarks.md](benchmarks.md)).

## 9. Open items

- **A migration preview:** continue open cases from a mapped state under a new flow,
  instead of re-running them from `start`. To be designed with the recorded migration
  operation.
- **A static flow comparison:** which transitions, guards and effects differ between
  two flows, with no corpus.
- Whether the expectations file should also match on effects.
