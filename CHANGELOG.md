# Changelog

All notable changes are listed here, newest first. The project follows
[Semantic Versioning](https://semver.org/); before 1.0, a minor version may change
the JSON contract or a hash formula, and the entry will say so.

## 0.15.3 (unreleased)

Fixes within record format `mowa.record/1-draft.3`: no hash, record format, flow or kernel
decision changes, and the kernel code is unchanged. Bundles recorded by 0.15.0 to 0.15.2
verify unchanged. Every crate and package moves to 0.15.3, as all share one version; the
changes are in `@mowaos/host-browser` and `@mowaos/mcp`.

### Fixed

- `mowa-mcp migrate` records a migration only on the state it was approved for. A step taken
  after the cases were read used to go unnoticed: the migration was recorded, and with a
  signature or a batch the record then failed verification for good. Such a case is now refused
  as `STALE`; the others go on. `migrateSession` takes an `expectedResultHash` for this, compared
  under the session lock.
- `@mowaos/mcp`: when the host fails after recording a step, the answer says that the step was
  recorded and must not be sent again, with the case id, version and result hash in `details`.
  Before, the agent got a bare protocol error. If the outcome is not known, the answer says
  that. The code is still `HOST_ERROR`, and the cause goes to the host's log, not to the agent.
- A storage failure while effects are dispatched in the background, after a step, no longer ends
  the host process. The effects stay pending and the next pass tries them again.
- A confirm or reject that was applied says so when saving its signature or reading its
  receipt fails.

## 0.15.2 (2026-12-29)

A packaging fix within record format `mowa.record/1-draft.3`: no hash, record format, flow or
kernel decision changes, and the kernel code is unchanged. Bundles recorded by 0.15.0 and
0.15.1 verify unchanged. Every crate and package moves to 0.15.2, as all share one version.

### Fixed

- `@mowaos/verify` ships the released kernel binary again. The `.wasm` in 0.15.1 was a local
  build: same source and same results, but other embedded file paths, so its SHA-256
  (`ba6fb514…`) is not the one in the release's `SHA256SUMS` (`1c084206…`).
- The WASM build gives the same binary with and without Rust's `rust-src` component, and
  no longer packages an earlier build when Cargo is configured to build outside `target/`.

### Added

- `npm publish` of `@mowaos/kernel` and `@mowaos/verify` stops unless the package's `.wasm`
  is the one in the GitHub Release.

## 0.15.1 (2026-12-29)

A fix within record format `mowa.record/1-draft.3`: no hash, record format, flow or kernel
decision changes, and the kernel code is unchanged. Bundles recorded by 0.15.0 verify
unchanged. Every crate and package moves to 0.15.1, as all share one version; the changes
are in `@mowaos/mcp` and `@mowaos/host-browser`.

### Fixed

- **`expect` holds under concurrency** (`@mowaos/mcp`): `AgentHost.propose` compared it
  before taking the case's lock, so two proposals sent at once with the same `expect` could
  both be recorded when the move was also possible from the state it led to. One is now
  recorded, and the other is refused as `STALE`, also across processes on one database.
- A person's signed step is recorded only on the state its signature covers. Before, a step
  recorded at the same moment could come between, and the signature then failed verification.
- A `STALE` refusal after a race returns the case as it is now, not as it was before.

### Added

- `@mowaos/host-browser`: `advanceSession` takes an optional `expectedResultHash`, compared
  under the session lock, and throws the new `StaleSessionError` when it no longer holds.
- Host conformance test 24 covers this for every storage adapter. The MCP conformance suite
  also sends two proposals at once.

## 0.15.0 (2026-12-18)

Record format `mowa.record/1-draft.3`: a new format, so every `resultHash` differs from
draft.2 for the same inputs. The flow, facts and decision hashes, ids and dedup keys of
`start` and `advance` steps are unchanged, and so is every flow hash.

### Added

- **`migrate`, the recorded migration step** (kernel-spec.md, section 12): a third kernel
  operation that moves an open session to a new version of its flow by an explicit
  mapping, as a normal chained step. The kernel enforces the rules of migration.md: the
  same workflow, open cases only, an explicit mapping, no terminal target,
  `stateEnteredAt` and `variables` kept, no entry effects, and no `AI` or `SYSTEM` actor.
  New error codes `MIGRATION_ACTOR`, `MAPPING_MISMATCH`, `MAPPING_INVALID`,
  `STATE_NOT_MAPPED` and `MIGRATION_TARGET`. WASM: `migrateJson`; `dedupKeyJson` takes
  `MIGRATE`. A draft.3 kernel's `migrate` also takes a draft.2 session, and moves it to
  draft.3.
- The audit record of every draft.3 step has `fromFlowHash` and `mappingHash`, `null`
  except on a migration (hashing-spec.md, section 4.8).
- `@mowaos/kernel` ships the latest draft.2 kernel (0.14.2) next to the draft.1 kernel;
  `loadKernels()` returns three kernels. `MowaKernel.migrateJson` is optional: only the
  newest kernel has it.
- Vectors: the draft.2 set moves to `docs/vectors/draft.2/` and keeps replaying under
  the 0.14.0 reference kernel. The top-level set is draft.3, with 34 new conformance
  cases covering each migration check and its order.

- `@mowaos/verify` replays migration steps (`call: "migrate"`) from both flows and the
  mapping in the bundle's `mappings`, by the kernel and by the pure-JS hasher, and checks
  each step's approval (migration.md, section 4.5): a person's signature over
  `mowa.migration-signature/1`, or an operator's signed batch in `migrationBatches`,
  named by `mowa.migration` and proven by an inclusion path. New report section
  `migrations` (`APPROVED`, `UNAPPROVED`, `FAIL`, or `NONE`), with each batch once. CLI:
  `--operators <id>=<key> | <file>` and `--require-migration-approval`; a warning above
  10,000 cases in one batch. `mowa.migration` has its grammar (context-refs.md,
  section 9) in the verifier and the browser host.
- `spec-hash.ts`: `mappingHashOf`, `migrationSignatureContent`, `migrationLeafContent`.

- `@mowaos/host-browser`: `migrateSession` records a migration step on the host's main
  kernel, keeping the mapping and any signed batch with the step; exports carry
  `mappings` and `migrationBatches`.
- `@mowaos/verify`: `buildMigrationBatch` builds an operator batch (tree, leaves, each
  case's `mowa.migration` value) for the operator to sign. `migrate-preview` is now a dry
  run of the kernel's `migrate` (`simulated: false`); a case it refuses for another reason
  is `refused-kernel`, with the kernel's code. With an older kernel it still simulates.
- `@mowaos/mcp`: `mowa-mcp migrate <caseId>... --flow --map --as [--key] [--batch]
  [--not-after]`, for people at a terminal; signed per case, or by one operator batch.
  `mowa-mcp verify` takes `--operators` and `--require-migration-approval`. The Agent
  Skill lists `migrate` among the commands an agent never runs.

### Changed

- `mowa-mcp try` ends with a dim sign-off line, `-- --- .-- .- --- ...`, only when its
  output is a terminal and `NO_COLOR` is unset. Piped output and `serve` are unchanged.
- Specs: the draft design of the recorded migration step, planned for 0.15 and not
  implemented. It covers the `migrate` operation and its checks (kernel-spec.md,
  section 12), record format `mowa.record/1-draft.3` and its hashes (hashing-spec.md,
  sections 4.8 and 9.1), approval by a person or a signed operator batch, the
  `mowa.migration` reference (context-refs.md, section 9) and the verifier's checks
  (migration.md, section 4). No code changes.
- Playground: while the badge says "Loading…", it pulses slowly. The pulse runs only
  under `prefers-reduced-motion: no-preference`, and stops once the badge shows a result;
  the self-test checks both.

## 0.14.2 (2026-12-18)

Additions within record format `mowa.record/1-draft.2`: no decision, hash or formula
changes, and the kernel code is unchanged. Bundles recorded by 0.14.0 and 0.14.1 verify
unchanged. Every crate and package moves to 0.14.2, as all share one version; the changes
are in `@mowaos/verify` and `@mowaos/mcp`.

### Added

- **Replay diff** (draft, [docs/replay-diff.md](docs/replay-diff.md)). It re-runs
  recorded cases under a changed flow and reports which outcomes would differ.
  - **`mowa-verify diff --flow <candidate> <bundles…>`:**
    - verifies the bundles first;
    - re-runs each case from `start` on the current kernel;
    - compares outcomes (target state, `guardFailed`, terminal, effects), never hashes;
    - stops each case at its first divergence;
    - groups the results as `changed`, `refused`, `needs-facts` and `not-applicable`.

    An expectations file marks the changes you meant to make. Exit codes: 0, 1 when
    something unexpected changed, 2 for bad input.
  - **`diffBundles`, `diffSession` and `formatDiffReport`** for scripts, and for
    browsers, where the kernel is passed in. `diffSession` returns one case's steps side
    by side: the same up to the first divergence, then not comparable.
  - **Playground: "What if the rules changed?"** It re-runs 200 past cases of an AI
    tool-call flow with a cost limit under the limit or approver you choose, or a flow
    you edit, and shows:
    - the outcome groups;
    - each case's recorded path next to the changed one.

    The history is generated from a fixed seed and verified in the page. A what-if link
    (`#w=…`) carries the rule change, so it reproduces the same result in anyone's
    browser. The existing presets and replay links are unchanged.
  - **`mowa-mcp try --full`** ends with a third act. It re-runs the recorded case under
    two edited flows:
    - only a SUPERVISOR may approve: step 4 would be refused;
    - the budget check dropped: step 1 would go to `proposed` instead of `blocked`.
  - The report (`mowa.diff-report/1-draft`) and the expectations file
    (`mowa.diff-expectations/1-draft`) are draft formats.
  - **What it can't show:** it covers flow changes only. A record holds accepted steps
    only, so it can't show what a looser flow would have let through.
  - No kernel, hash or format change.

- **Migration rules and a simulated preview** (draft, [docs/migration.md](docs/migration.md)).
  - **The rules** for moving open cases to a new version of their flow:
    - same workflow id, by an explicit state mapping, never into a terminal state;
    - `stateEnteredAt` and `variables` kept, no entry effects, a normal chained step.

    The recorded migration step comes in a later release, with a new record format.
  - **`mowa-verify migrate-preview --flow <new> --map <mapping> <bundles…>`** and
    `previewMigration` / `formatMigrationPreview`, in Node and browsers. For each open
    case it reports `moves`, `moves-changed`, `attention` or a refusal, with the next
    moves before and after on the last recorded facts. A case needs attention when moving
    it to another state skips moves it was waiting for, leaves entry effects unsent or
    carries a time guard's clock over. A renamed state is not reported as a change. It is
    simulated and records nothing.
  - The mapping format is `mowa.migration-mapping/1-draft`, and the report format is
    `mowa.migration-preview/1-draft`.
- **An Agent Skill for `@mowaos/mcp`** ([packages/mcp/skill/SKILL.md](packages/mcp/skill/SKILL.md)).
  It tells an agent how to work through a flow:
  - read the case, then propose with `expect`;
  - hand over to a person and stop when a move or an effect waits for them;
  - what to do about each refusal;
  - what never to do: run people's commands, touch the server's files, pass facts, or
    split a blocked action.

  It ships in the npm package from the next release. It only gives advice; the server
  enforces the rules either way. A new test (`packages/mcp/tests/skill.test.mjs`) checks
  its tool names, refusal codes, commands, environment variables, options, default paths
  and version against the source, so a release that changes any of them must update the
  skill.

### Tests

- **One independent hasher.** `js-smoke/spec-lib.mjs` no longer keeps its own copy of
  the hashing spec: it imports `@mowaos/verify`'s spec hasher
  (`packages/verify/src/spec-hash.ts`), so the spec and conformance vectors test the
  hasher the verifier ships. The two copies had drifted, which is how the 0.14.0
  `offsetMs` bug passed CI. With that bug put back, three vectors now fail. `npm run
  build:spec-hasher` compiles it; `test:wasm` and `test:reference` run it first. No code
  that ships changes.

## 0.14.1 (2026-12-16)

A patch within record format `mowa.record/1-draft.2`: no decision, hash or formula
changes, and the kernel code is unchanged. Bundles recorded by 0.14.0 verify unchanged.
Every crate and package moves to 0.14.1, as all share one version; only
`@mowaos/verify` changes.

### Fixed

- **`@mowaos/verify` now applies the `offsetMs` default.** The kernel hashes an
  `asof_compare` guard with `offsetMs` present, `0` when absent
  ([hashing-spec.md](docs/hashing-spec.md), section 4.1). The verifier's pure-JS hasher
  copied guards as written. So, for any flow with an `asof_compare` that left out
  `offsetMs`, at any depth inside `all_of`, `any_of` or `not`, the 0.14.0 verifier
  reported a false FAIL: a `flowHash` mismatch on the flow and a `flowHash` and
  `decisionHash` mismatch on every step. The kernel's hashes were right; the records
  were never wrong. `flowContent`, `flowHashOf` and `expectedHashes` now apply the
  default, and the playground's hash matrix, which uses them, shows matching hashes.
  Workaround for 0.14.0: write `"offsetMs": 0` explicitly. That flow hashes the same as
  one without it, so a flow changed this way keeps its `flowHash`.

### Dependencies

- **`serde_json` 1.0.157** (from 1.0.150) in `Cargo.lock`, for
  [RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649). The kernel
  does not use serde_json's `RawValue` (the `raw_value` feature is off), so it was not
  affected; the bump keeps the advisory check green. The WASM build therefore differs
  from 0.14.0's, with the same behaviour and hashes.

### Tests

- **New flow-validation vectors** (`docs/vectors/flow-validation.json`): an
  `asof_compare` without `offsetMs`, at top level and nested inside `all_of`, `any_of`
  and `not`, each with its twin that writes `"offsetMs": 0`. Each pair carries the
  same expected `flowHash`, which the Rust, WASM and JS conformance tests check.
- **The verifier's hasher runs the vectors.** `@mowaos/verify`'s tests now check
  `flowHashOf` against the kernel on every valid flow-validation vector, and verify a
  bundle whose guards omit `offsetMs`. Before, only the test suite's own spec hasher
  (`js-smoke/spec-lib.mjs`) ran the vectors, and it already applied the default, so CI
  never ran the verifier's own hasher on them.

## 0.14.0 (2026-12-06)

**Time-based decisions are replayed, not asserted.** A flow can now say "at most two
hours in this state" or "at or past the due date" itself, and the kernel computes it from
values in the record: the step's `asOf`, the session's new `stateEnteredAt` and declared
integer facts. Before, a host measured the time and supplied a status, which the record
could only report as the host's claim.

This is the **first new record format**: 0.14 writes `mowa.record/1-draft.2`. Sessions
started under draft.1 finish on the draft.1 kernel, which ships in the same package.

### Changes that need action

- **Load both kernels.** A host with open draft.1 sessions MUST load one kernel per
  format (`loadKernels()`), or those sessions stop with `UNSUPPORTED_FORMAT` until it
  does ([host-contract.md](docs/host-contract.md), section 6.2).
- **`requireSystemReferences` is on by default** in `@mowaos/host-browser`: a `SYSTEM`
  step without `mowa.policy` and `mowa.trigger` is refused before the kernel runs. Opt
  out with `requireSystemReferences: false`.
- **Use the 0.14 verifier.** The 0.13 verifier does not read draft.2 bundles (an
  `audit.format` error). The 0.14 verifier reads both formats.
- **Integer facts are integers.** For a fact declared as an integer, the string `"42"` is
  refused (`INVALID_FACT_VALUE`), never converted.
- **A draft.2 session must carry `stateEnteredAt`.** Hosts store sessions as the kernel
  returns them; one written by hand without it is `BAD_REQUEST`.

### Record format `mowa.record/1-draft.2`

- **`stateEnteredAt`** on the session ([kernel-spec.md](docs/kernel-spec.md), sections
  2.4, 3 and 4): the `asOf` of the step that moved the session into its current state.
  `start` sets it; `advance` sets it when the target differs from the current state, and
  leaves it unchanged on a self-loop or an `onGuardFail` back to the same state. It is in
  the session, so in `resultHash`.
- **Integer facts** ([flow-spec.md](docs/flow-spec.md), section 2.1): a `declaredFacts`
  entry is either an array of statuses, as before, or `{"type": "int", "min", "max"}`.
  A supplied integer fact must be a JSON integer within its bounds (`INVALID_FACT_VALUE`
  otherwise). A malformed type object is the validation error `BAD_FACT_TYPE`. Times are
  integer facts in epoch milliseconds; there is no date type.
- **Three comparison guards** ([flow-spec.md](docs/flow-spec.md), section 5.1), each one
  comparison with `cmp` one of `lt`, `le`, `eq`, `ne`, `ge`, `gt`:
  - `fact_compare`: an integer fact against a constant;
  - `asof_compare`: `asOf` against an integer fact plus a constant `offsetMs`;
  - `state_age`: `asOf − stateEnteredAt` against a constant.

  Arithmetic is checked: a sum or difference outside signed 64-bit is `GUARD_OVERFLOW`,
  never a wrap. Evaluation visits every branch, so the same inputs give the same error.
  A guard that reads a fact of the wrong kind is the validation error
  `FACT_KIND_MISMATCH`. `none_with_status` skips integer facts.
- **Unchanged:** a flow that uses only status facts and the five existing ops has the
  same flow hash, and status-only facts have the same facts hash, as under draft.1.
  `resultHash` changes for every step, because the session and both records change.

### Packages

- `@mowaos/kernel`: ships the latest draft.1 kernel next to its own, each checked
  against a pinned SHA-256. `loadKernels()` returns one kernel per format, newest first;
  `loadKernel()` returns the newest, as before.
- `@mowaos/verify`: ships the reference kernel of each format (0.13.0 for draft.1) and
  replays every step on the reference kernel of its format.
- `@mowaos/host-browser`: `requireSystemReferences` on by default; integer facts accepted
  (safe integers); `stateEnteredAt` in the session type. The shared conformance suite opts
  its other tests out with `requireSystemReferences: false`, and test 23 checks the
  default.
- `@mowaos/mcp`: loads both kernels, so cases already in its database finish on their
  format; a facts file may hold integers.

### Vectors and checks

- The draft.1 vector set moves to `docs/vectors/draft.1/` and keeps replaying under the
  draft.1 reference kernel (`vectors` in `reference-kernels.json`; `MOWA_VECTORS_DIR`
  for the JS runners). The top-level set is draft.2: the same cases, plus cases for
  `stateEnteredAt` (a self-loop, an `onGuardFail` back to the same state), every
  comparator, the offset, `state_age` at and past its limit, every `INVALID_FACT_VALUE`
  reason, `GUARD_OVERFLOW` (also in a branch that cannot change the result), and every
  `BAD_FACT_TYPE` reason.
- The independent hasher (`js-smoke/spec-lib.mjs`) applies the `offsetMs` default and
  checks the `stateEnteredAt` rule on every successful step.
- The corpus scenario gains a draft.2 case using all three comparison guards and a
  self-loop. Until 0.14.0 is published and pinned, draft.2 has no reference kernel, so the
  "same record as the reference" check skips it.

Not in 0.14: moving a running case to a new format or flow version, and a schema for the
policy document. Both are planned for 0.15.

## 0.13.1 (2026-12-06)

A patch within record format `mowa.record/1-draft.1`: no hash and no decision changes,
and bundles recorded by 0.13.0 verify unchanged.

**The patch rule is now checked on every commit** (hashing-spec.md, section 9.2):

- **Version independence:** `scripts/check-version-independence.sh` (`npm run
  test:version-independence`) builds the same source under another package version and
  checks that every vector still holds, so no hash depends on the version number.
- **Reference replay:** `docs/vectors/reference-kernels.json` pins each format's
  reference kernel. For draft.1 that is 0.13.0, WASM SHA-256
  `7df49226b49c704e8095b3bce4a805a8ecc338c77b61332755c0aa25dc2ba5e1`.
  `scripts/reference-kernels.mjs --replay` (`npm run test:reference`) fetches it from
  npm, checks the hash, and runs the spec and conformance vectors on it.
- **Recorded corpus:** `docs/vectors/corpus/` holds a bundle recorded by each release.
  Each must verify with the current build and under the reference kernel, and the current
  build must record the same scenario exactly as the reference kernel does, apart from
  `kernelVersion`.

**Requiring the references of SYSTEM steps** (context-refs.md, sections 6 and 8):

- `@mowaos/host-browser`: the option `requireSystemReferences` refuses a `SYSTEM` step
  without `mowa.policy` or `mowa.trigger` (`ValidationError`) before the kernel runs. Off
  by default; planned to be on by default in 0.14. Conformance test 23.
- `@mowaos/verify`: `--require-references` (`requireReferences` in the API) fails such a
  step instead of flagging it.


**A release no longer changes evidence.** Up to 0.12.0 the audit record held
`kernelVersion`, so every release, patches included, changed every `resultHash`, and a
bundle verified only with the release that recorded it. From 0.13 on, sessions and audit
records carry a **record format** instead, and `kernelVersion` moves outside every hash.
A bundle verifies with any later verifier that supports its format.

This is a contract change to sessions, audit records, commits, flows, events and
verification (a minor version before 1.0). Every `resultHash` changes once more, because
the audit record and the session change shape. It is the last time a release changes
hashes without changing the format.

- **Record formats** ([hashing-spec.md](docs/hashing-spec.md), section 9). Sessions and
  audit records carry `format`, `mowa.record/1-draft.1` in this release. A session keeps
  its format for life. `advance` refuses a session of another format
  (`UNSUPPORTED_FORMAT`). Within a format, later releases may only refuse more, never
  decide differently, and verifiers replay each format with its reference kernel, the
  first release that writes it. Hosts run one kernel per format they hold sessions for
  ([host-contract.md](docs/host-contract.md), section 6.2). `mowa.record/1` is frozen at
  1.0.
- **`kernelVersion` moves to the commit** (`commit.kernelVersion`), outside every hash.
  The kernel interface gains `recordFormat()`.
- **Algorithm suite and signature algorithms** (hashing-spec.md, sections 10 and 11).
  A format fixes SHA-256, canonical JSON and 128-bit short identifiers. Signature
  algorithms belong to trusted keys instead: key files may name an algorithm
  (`person:alice=ed25519:<key>`; without one, Ed25519 as before), and `keyId` is defined
  for keys other than Ed25519. Existing key files and keyIds are unchanged.
- **ASCII identifiers** ([flow-spec.md](docs/flow-spec.md), section 2). Flow ids and
  versions, node keys, event types, actor types, fact names and statuses, and effect
  kinds must match `^[A-Za-z0-9._:\-]{1,128}$` (`BAD_IDENTIFIER` in flow validation). So
  must an event's `type`, `actor.type` and `actor.id` (`BAD_REQUEST`, reason
  `BAD_IDENTIFIER`).
- **Reserved context references** ([context-refs.md](docs/context-refs.md)). Names
  starting with `mowa.` are reserved, with fixed value grammars: `mowa.policy`,
  `mowa.facts`, `mowa.fact.<name>` (with signed facts, `mowa.fact-signature/1`),
  `mowa.trigger`, `mowa.auth`, `mowa.personKey` and `mowa.personSig`. Verifiers check
  them, and gain `--systems` and `--require-fact-signatures`.
- **Hosts.** `@mowaos/host-browser` refuses events whose identifiers break the rule, and
  reserved names whose values break their grammar, before the kernel runs. It takes
  kernels of older formats (`olderKernels`) and advances each session with the kernel of
  its format; a session of a format it has no kernel for is `UnsupportedFormatError`.
  The host conformance suite tests both. `@mowaos/mcp` records the facts file as
  `mowa.facts` (`file:<sha256>`; it was `factsFile`, `sha256:<hex>`) and signatures as
  `mowa.personKey` and `mowa.personSig`.
- **Verifier.** Steps are accepted by `format` and replayed with that format's reference
  kernel (`referenceKernels` for other formats); the report gains `recordFormats` and a
  `references` section (`REFERENCES FAIL` or `REFERENCES FLAGGED`). A kernel from before
  formats, passed with `--wasm`, keeps the exact-version rule.
- **Vectors.** New `docs/vectors/record-format.json` (key entries, `keyId`) and
  `docs/vectors/context-refs.json` (the reserved-name grammar, and a signed fact). The
  kernel conformance and flow validation vectors gain the format and identifier cases.
  `basic-approval.json` leaves out `kernelVersion`: every release of the format must
  reproduce it exactly.

**Changes that need action:**

- Hosts read `commit.kernelVersion`, not `audit.kernelVersion`.
- Hosts write the reserved `mowa.*` names, with `mowa.policy` and `mowa.trigger` on
  every `SYSTEM` step, and carry policy documents in the bundle's `contextData`. Person
  signatures move to `mowa.personKey` and `mowa.personSig`.
- Identifiers, actor ids included, are ASCII. Check your flows and actor ids against the
  rule above.
- Sessions started by 0.12.0 or earlier have no `format`, and finish on the release that
  started them. Bundles recorded by 0.12.0 or earlier verify with the release that
  recorded them, as before.

## 0.12.0 (2026-12-05)

Omitted decisions on effects are caught from the bundle, and the local MCP server's
OS-user isolation check allows the separated-user setup cleanly. Decisions are unchanged:
every `flowHash`, `decisionHash`, `factsHash`, identifier and outbox entry in the spec
vector is the same as in 0.11.0. As on every release, `kernelVersion` in audit records
changes (to `0.12.0`), and with it each `resultHash`. Bundles recorded with 0.11.0 verify
with `npx @mowaos/verify@0.11.0`.

This is a contract change to verification bundles and person-signature verification (a
minor version before 1.0):

- **Effect statuses travel in the bundle, and omitted decisions are caught.** When any
  step produced outbox effects, `exportVerificationBundle` in `@mowaos/host-browser`
  includes `effectStatuses` (`BundleEffectStatus`: `sessionId`, `effectId`,
  `transitionId`, `status`, and `awaitedConfirmation: true` once an effect has entered
  `AWAIT_CONFIRMATION`). Storage implementations (`MemoryStorage`, `IndexedDbStorage`,
  `SqliteStorage`) retain `awaitedConfirmation` on `OutboxRecord` across later status
  updates, with conformance test 20 covering all adapters.
- **`@mowaos/verify`:**
  - Checks `effectStatuses` against the effects each step produced (`NOT_IN_RECORD`,
    `DUPLICATE`) and against `effectDecisions` (contradictory statuses fail as
    `MALFORMED`).
  - An effect that waited for a person and is `DISPATCHED` or `REJECTED` with no entry in
    `effectDecisions` is reported as `UNDECIDED` (unsigned, and a failure under
    `--require-person-signatures`). Under `--require-person-signatures`, omitting an
    effect from `effectStatuses` when it has no decision is also `UNDECIDED`, so a host
    cannot hide an omitted decision by staying silent.
  - Effects still waiting or pending without a person decision are summarised on
    `PersonReport.hostEffects` and printed as host-asserted in `formatReport`.
- **`@mowaos/mcp`:**
  - `mowa-mcp serve` checks the OS user that launched it (`SUDO_UID` or parent process
    UID) rather than refusing whenever the serving user owns its own SQLite database: a
    dedicated OS user (such as `sudo -u mowa …` or a `systemd` unit) owning private files
    (`0600` in a `0700`/`0755` folder) starts without `--allow-same-user`, while same-user
    launches and files/folders writable by the launching user, group or others are refused
    before touching the database unless `--allow-same-user` is given (`--example` warns).
  - `AgentHost.exportBundle` marks effects without a custom host handler as
    `awaitedConfirmation: true` in `effectStatuses`.

## 0.11.0 (2026-12-01)

People's signatures bind the case state, and people's decisions on effects can be checked
from the bundle. Decisions are unchanged: every `flowHash`, `decisionHash`, `factsHash`,
identifier and outbox entry in the spec vector is the same as in 0.10.1. As on every
release, `kernelVersion` in audit records changes (to `0.11.0`), and with it each
`resultHash`. Bundles recorded with 0.10.1 verify with `npx @mowaos/verify@0.10.1`.

This is a contract change to person signatures (a minor version before 1.0):

- **A step's signature binds the state it was given in.** `mowa.person-signature/2` signs
  the event and the case state the person acted on: the session id and the previous
  step's `resultHash` (their `expect`). A host can no longer record a signed step later,
  in another state; it then fails as `SIGNATURE_INVALID`. A 0.10.1 signature
  (`mowa.person-signature/1`, over the event alone) still checks, reported as
  `EVENT_ONLY`: not a failure, but not enough for `--require-person-signatures`.
  `personSignatureMessage(event, { sessionId, prevResultHash })`; without the second
  argument, the 0.10.1 form.
- **Confirm and reject decisions travel in the bundle.** A bundle may carry
  `effectDecisions` (effect, step, decision, who, when, and the signature when signed).
  `@mowaos/verify` checks each as it checks a step, and that the effect came from that
  step and has one decision only (`NOT_IN_RECORD`, `DUPLICATE`); with
  `--require-person-signatures`, every listed decision must be signed. A host can still
  leave a decision out: the verifier then sees an effect with no decision, not a forged
  one. The report's `people` gains `decisions`.
- **`@mowaos/mcp`:**
  - `serve` refuses to run when its own OS user can change the database, the facts file or
    the people file, unless given `--allow-same-user`; `serve --example` only warns. The
    terminal check on people's commands raises the bar; a pseudo-terminal passes it, so it
    is not a boundary.
  - The people file is the host's setting: `serve --people` records it with the host's
    records, and people's commands use it, refusing a `--people` of their own.
  - People sign in the `/2` form; every confirm and reject is kept, signed or not, and
    exported in `effectDecisions`.
- `@mowaos/host-browser`: `VerificationBundle` gains the optional `effectDecisions`
  (`BundleEffectDecision`).
- Spec vector `docs/vectors/person-signature.json`: `step` is now the `/2` form (with its
  `sessionId` and `prevResultHash`); `stepEventOnly` keeps the 0.10.1 signature.

## 0.10.1 (2026-11-30)

Who acted, and what a PASS shows. Decisions are unchanged: every `flowHash`,
`decisionHash`, `factsHash`, identifier and outbox entry in the spec vector is the same as
in 0.10.0. As on every release, `kernelVersion` in audit records changes (to `0.10.1`), and
with it each `resultHash`. Bundles recorded with 0.10.0 verify with
`npx @mowaos/verify@0.10.0`.

**Person signatures** ([docs/person-signatures.md](docs/person-signatures.md)). A person
can sign the steps they take with an Ed25519 key. The signature travels in the step's
`contextRefs` (`personKey`, `personSig`), inside `decisionHash`, so it is covered by the
chain and by anchors. The kernel itself does not change.

- `@mowaos/verify`: `--people <id>=<key> | <file>` and `--require-person-signatures`
  (also in `mowa-mcp verify`). The report has a separate `people` verdict: `SIGNED`,
  `UNSIGNED`, `NOT_CHECKED` or `SIGNATURE_FAIL`. Library: `evaluatePeople`, `personKey`,
  `personSignatureMessage`, `effectDecisionMessage`, `checkPersonSignature`,
  `parsePeopleFile`.
- `@mowaos/mcp`: `mowa-mcp person-key create | show` makes a key encrypted under a
  passphrase (scrypt, AES-256-GCM). With a people file (`--people`, default
  `~/.mowa/people.keys`), `act` as a person, `confirm` and `reject` must be signed with a
  listed key, and the passphrase is typed at a terminal. Signed confirms and rejects are
  kept with the effect (`effect_signatures`).
- Spec vector: `docs/vectors/person-signature.json`, with a published test key.

**Dependencies:** `mowa-anchor`'s optional `ed25519` feature moves to `ed25519-dalek` 3.0.0,
and so to `curve25519-dalek` 5.1.0, which fixes RUSTSEC-2026-0620 (an AVX-512 backend
bug; our stable builds never selected that backend). The lockfile keeps `sha2` at 0.11.0,
the last release that supports Rust 1.85. The WASM kernel is unchanged byte for byte.

**Changes that need action:**

- **The verifier's top line** now says what a PASS shows: `PASS (internal consistency
  only)` when no step is covered by a trusted anchor, `PASS (anchored in part)` when some
  are, and `PASS` only when every step is. Scripts that match `^PASS:` on unanchored
  bundles should match `^PASS` instead, or check the exit code (unchanged) or `--json`.
- **`VerifyReport`** has a new `people` field, and `ok` also requires it to pass.
- **`mowa-mcp`** with a people file refuses unsigned people's commands. Without one,
  nothing changes.

## 0.10.0 (2026-11-29)

Hardening at the edges of the kernel: who can change an effect's status, a stored flow, or
a person's decision. Decisions are unchanged: every `flowHash`, `decisionHash`,
`factsHash`, identifier and outbox entry in the spec vector is the same as in 0.9.0. As on
every release, `kernelVersion` in audit records changes (to `0.10.0`), and with it each
`resultHash`. Bundles recorded with 0.9.0 verify with `npx @mowaos/verify@0.9.0`.

**Changes that need action:**

- **Storage adapters:** `MowaStorage.updateOutboxStatus(id, status, data, expectedStatus?)`
  now takes the status the change is decided from, and resolves to `true` if it applied,
  `false` if the record is missing or its status differs (then nothing is written). It
  must be one atomic compare-and-set. The host conformance suite checks this (test 18).
- **Rust:** `mowa_core::ids::intent_hash` returns `Result<String, CanonError>`. It used to
  hash an actor or payload it could not serialise as `null`; validated events never hit
  that case.
- **Flows given as text** that name a key twice (two transitions with one event name, two
  nodes with one id) are refused with `BAD_REQUEST`: `loadFlowJson`, and flows inline in a
  `start` or `advance` request (flow-spec.md, section 9).
- **`mowa-mcp act` (as a person), `confirm` and `reject`** run only in an interactive
  terminal, after the case id is typed back. Scripts on a machine where no agent has a shell
  can set `MOWA_MCP_UNATTENDED=1`.
- **Local MCP actor ids:** a client's self-declared name is reduced to `A-Z a-z 0-9 . _ -`
  (other characters become `-`), so `ai:My Agent` is now recorded as
  `ai:My-Agent`.

**Also:**

- `OutboxDispatcher` makes every status change a compare-and-set, so of a confirm and a
  reject at the same moment exactly one applies; the other gets
  `OutboxStatusConflictError`.
- `MowaBrowserHost` refuses a flow read back from storage that does not hash to its key
  (`FlowHashMismatchError`), rather than run a substituted flow (conformance test 19, with
  an optional `tamperFlow` hook). The playground's headless-Chrome self-test checks both on
  `IndexedDbStorage`.
- `mowa-mcp serve` warns when its own OS user can change the database or the facts file,
  and refuses a flow file with a duplicate key. Each local decision records the facts
  file's SHA-256 in `contextRefs.factsFile`. Printed histories escape control characters.
  host-contract.md, section 7, describes running the server as an OS user the agent is not.
- `@mowaos/mcp/conformance` takes `agentBundles: false` for hosts that keep full bundles for
  people; the suite then checks that the agent's bundle read is refused.

## 0.9.0 (2026-11-29)

What a remote MCP host needs. Decisions are unchanged: every `flowHash`, `decisionHash`,
`factsHash`, identifier and outbox entry is the same as in 0.8.1. As on every release,
`kernelVersion` in audit records changes (to `0.9.0`), and with it each `resultHash`.
Bundles recorded with 0.8.1 verify with `npx @mowaos/verify@0.8.1`.

- **`McpHost`** in `@mowaos/mcp`: the interface `McpServer` uses (`listCases`, `getCase`,
  `startCase`, `propose`, `history`, `exportBundle`), so a host on other storage can serve
  MCP. `AgentHost` implements it unchanged. `McpServer` now awaits `listCases`, which a
  networked store can't answer synchronously.
- **A fixed actor:** `new McpServer(host, info, { actor })` records that actor for every
  call, and ignores the name the client gives itself. A remote server takes it from the
  caller's credential. It must be of type `AI`. Without the option, the actor is
  `ai:<client name>`, as before.
- **`@mowaos/mcp/conformance`:** the protocol tests and the agent rules
  (host-contract.md, section 7), published to run over any transport through a
  `send(message)` connection. Hooks let a person act and confirm outside MCP.
  `mowa-mcp serve` runs it over stdio.

## 0.8.1 (2026-11-29)

A fix in `@mowaos/host-browser`. Decisions are unchanged: every `flowHash`,
`decisionHash`, `factsHash`, identifier and outbox entry is the same as in 0.8.0. As on
every release, `kernelVersion` in audit records changes (to `0.8.1`), and with it each
`resultHash`. Bundles recorded with 0.8.0 verify with `npx @mowaos/verify@0.8.0`.

- **Fixed: `OutboxDispatcher.dispatchPending()` could return without dispatching.** The
  host starts a pass after every commit and doesn't wait for it. A `dispatchPending()`
  call made while that pass was running returned at once, with nothing processed. It
  now waits for the running pass and then drains again, so it never returns before the
  records due when it was called have been tried. With in-memory storage and SQLite the
  background pass is usually done in time, so this showed first with Postgres, through
  the published conformance suite.
- **New: `OutboxDispatcher.idle()`,** which resolves once no pass is running, for
  checking settled effect statuses after a commit.
- **Conformance suite:** the outbox tests wait for `idle()` before checking state, so they
  don't depend on storage speed. New test 17 slows storage down to reproduce the bug,
  and fails against 0.8.0.

## 0.8.0 (2026-11-29)

Two additions for code built on the packages. Decisions are unchanged: every `flowHash`,
`decisionHash`, `factsHash`, identifier and outbox entry is the same as in 0.7.0, and the
anchor format is unchanged. As on every release, `kernelVersion` in audit records changes
(to `0.8.0`), and with it each `resultHash`. Bundles recorded with 0.7.0 verify with
`npx @mowaos/verify@0.7.0`.

- **`@mowaos/host-browser/conformance`:** the shared host conformance suite is now
  published, with TypeScript types. A storage adapter outside this repository runs
  exactly the tests that `MemoryStorage` and `SqliteStorage` pass:
  `hostSuite(name, { lib, wasmPkg, makeStorage, clearSteps })` under `node --test`.
  `@mowaos/mcp`'s tests now import it by package name.
- **`inclusionPath(index, leaves)`** in `@mowaos/verify`: the inclusion path of a leaf
  (RFC 9162, section 2.1.3.1), for anchor issuers. With `leafBytes`, `leafHash` and
  `treeRoot`, everything an issuer needs besides signing comes from the one JavaScript
  implementation. It reproduces every path in `docs/vectors/anchor.json`.

## 0.7.0 (2026-11-29)

Anchors: proof that a bundle is complete up to a point in time
([docs/anchoring.md](docs/anchoring.md)). Decisions are unchanged: every `flowHash`,
`decisionHash`, `factsHash`, identifier and outbox entry is the same as in 0.6.0, and no
hash formula changed. Anchors sit outside every hash, and the bundle format stays
`mowa.verification-bundle/1`. As on every release, `kernelVersion` in audit records
changes (to `0.7.0`), and with it each `resultHash`. Bundles recorded with 0.6.0 verify
with `npx @mowaos/verify@0.6.0`.

- **New crate `mowa-anchor`:** leaves, the RFC 9162 Merkle tree, inclusion proofs and
  signed checkpoints. Pure: no clock, no I/O, no signing. Ed25519 checks
  (`verify_strict`, small-order keys refused) are behind the `ed25519` feature, off by
  default. The kernel crates don't depend on it.
- **`@mowaos/verify` checks anchors,** with a separate verdict: `ANCHORED`,
  `NOT ANCHORED`, `NOT CHECKED` or `ANCHOR FAIL`. New options: `--trust
  <origin>=<key>` (or a file of them; no key is built in), `--require-anchor[=final]` and
  `--max-anchor-age`. Ed25519 inputs that some runtimes accept (non-canonical
  signatures, small-order keys) are rejected before WebCrypto is asked. Anchors signed by
  no trusted key are listed and ignored.
- **Report change in `@mowaos/verify`:** `report.ok` is now the overall verdict
  (integrity, no failed anchor, any anchor requirement met). The new
  `report.integrityOk` holds what `ok` meant before. For a bundle without anchors,
  checked without anchor options, `ok` is unchanged. `formatReport` returns the CLI's
  text.
- **Hosts store and export anchors.** `MowaBrowserHost.importAnchors`, and the optional
  `saveAnchor` and `getAnchors` methods on `MowaStorage` (storage without them exports no
  anchors). `IndexedDbStorage` moves to schema version 4 (an `anchors` store); existing
  databases upgrade on first open. `SqliteStorage` adds an `anchors` table.
  `exportVerificationBundle` adds `anchors` only when there are any.
- **`mowa-mcp anchors import` and `anchors list`,** for people; no agent tool touches
  anchors. `mowa-mcp verify` takes the anchor options and prints the same report as
  `mowa-verify`, which also adds the `flow=` field its error lines lacked.
- **Fixed:** `mowa-mcp` no longer prints an EPIPE stack trace when its reader closes
  early (`mowa-mcp … | head`).
- **Tests:** `docs/vectors/anchor.json` (the RFC 6962 reference roots, a test-only key,
  five anchors, eleven negative cases, two Ed25519 edge cases), run against both
  implementations; an anchors case in the shared host suite; and `IndexedDbStorage` in
  headless Chrome for the first time, through the playground's self-test.
- **Repository:** CI lints with `--all-features` and tests `mowa-anchor` with and
  without `ed25519`. The public gate also scans new, untracked files for secrets and
  private terms.

## 0.6.0 (2026-11-28)

New commands in `@mowaos/mcp`, and more tests; decisions are unchanged. Every
`flowHash`, `decisionHash`, `factsHash`, identifier and outbox entry is the same as in
0.5.2. As on every release, `kernelVersion` in audit records changes (to `0.6.0`), and
with it each `resultHash`. Bundles recorded with 0.5.2 verify with
`npx @mowaos/verify@0.5.2`.

- **`npx @mowaos/mcp try`:** a scripted first run with no setup, in about a second. An
  agent works on a case through MCP; the kernel blocks one move on a host fact and
  refuses two the agent may not make; a person approves; the record verifies (PASS), and
  a copy with one fact edited fails at that step (FAIL). `--full` also replays and
  branches the record. Everything goes in a temporary folder. The repository's
  `npm run demo:agent` now runs this command.
- **`mowa-mcp verify <bundle.json>`:** the checks of `@mowaos/verify`, which `@mowaos/mcp`
  now depends on, with the same report and exit codes. `@mowaos/verify` stays a separate
  package for auditors.
- **`mowa-mcp serve --example`:** serves the flow `try` uses, so an MCP client can be
  pointed at it with no files. It is never the default: `serve` without `--flow` or
  `--example` still refuses to start, so an agent cannot end up on the example by
  accident.
- **The spec vectors also run against the native build.** `cargo test` now runs
  `docs/vectors/` through the same JSON entry points the WASM build exports
  (`crates/mowa-wasm/tests/vectors.rs`), so a host that links the Rust crates directly
  is held to the same decisions.
- **One host conformance suite for every storage adapter.** The browser host's tests
  are now a shared suite (`packages/host-browser/tests/host-suite.mjs`) that runs on
  `MemoryStorage` and on `@mowaos/mcp`'s `SqliteStorage`. New cases: a commit decided on
  a stale session version is refused and writes nothing; on SQLite, a commit that fails
  part-way rolls back completely, and a reopened database carries on where it stopped.

## 0.5.2 (2026-11-26)

New packages and tools; decisions are unchanged. Every `flowHash`, `decisionHash`,
`factsHash`, identifier and outbox entry is the same as in 0.5.1. As on every release,
`kernelVersion` in audit records changes (to `0.5.2`), and with it each `resultHash`.
Bundles recorded with 0.5.1 verify with `npx @mowaos/verify@0.5.1`.

- **New package `@mowaos/mcp`:** an MCP server that puts the kernel in front of an AI
  agent, following the host contract's rules for agents (section 7). The agent gets
  five tools (`mowa_list_cases`, `mowa_start_case`, `mowa_list_actions`,
  `mowa_propose`, `mowa_get_case`) and always acts as actor type `AI`. It cannot
  approve, confirm effects, supply facts or choose its actor. Facts come from a file
  the host controls; effects wait in `AWAIT_CONFIRMATION` until a person confirms them
  with `mowa-mcp confirm`, which returns a receipt. `mowa_propose` takes an `expect`
  token (the case's latest `resultHash`): a move on a stale view, or a retried one, is
  refused as `STALE`. People review and act from the same CLI (`cases`, `show`, `act`,
  `confirm`, `reject`, `export`). Read-only resources serve each case and its
  verification bundle. W3C `traceparent` from the request is stored with the step,
  outside the hashes. Storage is SQLite through `node:sqlite`, safe for the server and
  review commands to share. The protocol is implemented without an SDK and is
  dual-era: MCP 2026-07-28 (`server/discover`, per-request metadata) plus the
  `initialize` handshake of 2025-11-25, 2025-06-18 and 2025-03-26 clients. Needs
  Node 22.13 or later. Tested over real stdio, with a person acting from a second
  process and the exported bundle checked by `@mowaos/verify`, and checked against the
  official MCP Inspector.
- **Example `examples/ai-agent-time-travel`** (`npm run demo:agent`, about 15 s): a
  scripted agent works through `@mowaos/mcp`, is blocked by a host fact and refused
  twice, a person clears and approves, and the exported record verifies. Then, from the
  bundle alone, it replays a step to the same decision, branches with a different fact,
  and shows that rewriting history fails verification. CI runs it on every change.
- The public gate now also checks `@mowaos/mcp`'s version and that npm packages pin
  `@mowaos/*` dependencies to the release version exactly.
- **`@mowaos/verify` runs in browsers.** The same `verifyBundle` API works in Vite,
  webpack and plain browsers; pass the kernel with
  `{ wasm: await loadKernel() }` from `@mowaos/kernel`. In Node, hashing still uses
  `node:crypto`. Elsewhere it uses a built-in SHA-256, tested against `node:crypto`,
  chosen through the package's `imports` map. No Node APIs remain in the shared code.
  The CLI and the Node API are unchanged.
- **Playground** (`playground/`, deployed to GitHub Pages): three example flows on the
  real kernel, host and verifier, in the browser. It has a state graph, time travel
  (rewinding replays the kept steps to identical hashes), a per-step table of WASM
  against pure-JS hashes, a live PASS badge over the whole history, a tamper button,
  the outbox with `AWAIT_CONFIRMATION`, and bundle download. It needs no bundler and
  no dependencies: an import map loads the packages' built `dist` folders.
  `npm run playground` serves it locally. CI runs every preset in Node and drives the
  page in headless Chrome.
- **Playground replay links:** the address bar always holds the current run
  (`#r=…`, about 130 characters), refused attempts and any tampering included. Anyone
  who opens it gets the same session and the same final `resultHash`, computed in their
  own browser; nothing is uploaded. Links are size-capped and validated against the
  preset before anything runs. Also: a copy-receipt button, link previews, `?preset=`
  deep links, and a line under the hash table explaining what a mismatch means.
- **Playground guide for newcomers:** each preset walks through its path one step at a
  time, saying what to try and then what just happened, with a "Do it for me" button.
  It notices when you leave the path and offers a restart; at the end it points to
  tamper, rewind and the replay link. Every panel has a one-sentence "?" explanation.
  The guide text lives with each preset's demo steps, and the Chrome self-test walks
  every preset through the guide, so the text cannot drift from the flows.

## 0.5.1 (2026-11-25)

A performance release. Decisions are unchanged: every `flowHash`, `decisionHash`,
`factsHash`, identifier and outbox entry is the same as in 0.5.0. As on every release,
`kernelVersion` in audit records changes (to `0.5.1`), and with it each `resultHash`.

- **Calls with a flow handle no longer slow down with flow size.** Cached flows are
  shared instead of copied on every call. `advance` with a handle on a 200-node flow
  went from 298 to 62 µs in Chrome.
- **The release build is optimised for speed** (`opt-level = 3`, was `"s"`): 41% faster
  in WASM. The binary is 8% smaller raw and 4% larger gzipped (182 kB).
- **Benchmarks:** `npm run bench` (Node and native Rust) and `npm run bench:browser`
  (headless Chrome) time the same requests in each runtime. Method and results for
  0.5.0 and 0.5.1 are in [docs/benchmarks.md](docs/benchmarks.md).
- **All packages move to 0.5.1:** the crates, `@mowaos/kernel`, `@mowaos/host-browser`
  (no code changes) and `@mowaos/verify`, which now bundles the 0.5.1 kernel. Bundles
  recorded with 0.5.0 verify with `npx @mowaos/verify@0.5.0`.
- `docs/vectors/basic-approval.json` and the worked example in the hashing
  specification carry the 0.5.1 result hashes.

## `@mowaos/kernel` 0.5.0 (2026-11-25)

Published to npm from commit `20b316c` (signed tag `kernel-v0.5.0`). Kernel, crates
and the other npm packages are unchanged.

- **New npm package `@mowaos/kernel` (0.5.0):** the kernel for Node and browsers
  without a Rust toolchain or `wasm-bindgen`. `await loadKernel()` returns the JSON
  boundary that `@mowaos/host-browser` and `@mowaos/verify` already accept. It ships
  one `mowa_wasm_bg.wasm`, the same binary as the 0.5.0 release asset, used by both
  the Node and browser entry points. No kernel, hash or contract changes.

## `@mowaos/verify` 0.5.0 (2026-11-25)

Published to npm from commit `afbf244` (signed tag `verify-v0.5.0`). Kernel, crates
and `@mowaos/host-browser` stay at 0.5.0, unchanged.

- **New npm package `@mowaos/verify` (0.5.0):** a CLI (`mowa-verify`) and library that
  check a `mowa.verification-bundle/1` offline in two independent ways. It replays
  every step on the bundled 0.5.0 kernel (the same binary as the release asset), and
  it recomputes every hash from the hashing specification in plain JavaScript. It
  verifies sessions whose flow was later deprecated. It rejects empty bundles,
  duplicate sessions and a kernel version mismatch. No kernel, hash or contract
  changes.
- Test fixtures in `host-browser` and `mowa-flow` now use domain-neutral names.

## 0.5.0 (2026-11-24)

First public release, from the private 0.4.3 source. The minor version bump marks the
rename below; the release date is set when the tag is pushed.

- **Renamed (breaking for anyone using the private builds):** crates `fsm-canon`,
  `fsm-flow`, `fsm-core` and `fsm-wasm` are now `mowa-canon`, `mowa-flow`,
  `mowa-core` and `mowa-wasm`; the WASM files are now `mowa_wasm*`; the npm package
  is now `@mowaos/host-browser`. New `mowa-kernel` crate re-exports the kernel as one
  dependency. No hash formula, id or JSON contract changes. Only `kernelVersion` in audit records
  changes (to `0.5.0`), and with it each `resultHash`, as it does on every release.
- **Specifications:** new [flow specification](docs/flow-spec.md) with a
  [JSON Schema](docs/schemas/flow.schema.json), [kernel specification](docs/kernel-spec.md)
  and [host contract](docs/host-contract.md). New conformance cases
  (`docs/vectors/kernel-conformance.json`, `docs/vectors/flow-validation.json`) run in CI
  against the kernel, an independent JavaScript implementation of the hashing rules, and
  the schema.
- **AI agents:** the host contract (section 7) sets the rules for hosts that let AI
  agents act: the host sets the actor, facts and time; agents only propose events;
  effects with outside consequences need a person's step. The flow specification
  (section 12) adds the pattern "AI proposes, a person approves", with conformance
  cases.
- **Flows: unknown fields inside a guard are now rejected** (`BAD_REQUEST`), like
  everywhere else in a flow. Before, they were silently dropped from the flow hash.
  Flows without extra guard fields are unaffected, and no hash changes.
- **Browser host keeps what replay needs (breaking for custom storage):** every commit
  now also stores the step's event, facts and context, in the same transaction. New
  `MowaStorage.getSteps(sessionId)`; `atomicCommit` now takes
  `{intentHash, inputs}` instead of `intentHash`. New
  `MowaBrowserHost.exportVerificationBundle(sessionIds)` exports cases in the
  verification bundle format (host contract, section 6.1). IndexedDB database version 3
  adds a `steps` store; 0.4 databases upgrade automatically, but sessions committed
  before the upgrade cannot be exported: the export throws
  `IncompleteStepHistoryError` (with `sessionId`, `stepCount` and `sessionVersion`).
- **Browser host works from a snapshot of its inputs:** the host validates, decides on
  and stores a JSON snapshot of each event, facts, context and flow, not the caller's
  objects. Before, changing an object while a commit was in progress, or passing a
  getter, could store step inputs that no longer replayed to the same commit. Inputs
  that JSON cannot represent (for example circular objects) now fail with
  `ValidationError`.
- **Release build:** absolute build paths are stripped from the WASM binary, so the
  release build is byte-identical wherever it is built (and contains no local paths).
- **Docs:** README, [hashing specification](docs/hashing-spec.md) with a test vector
  that CI recomputes without kernel code.
- **Packaging:** Apache-2.0 `LICENSE` and `NOTICE`, shipped inside every crate and the npm
  package; crate and npm metadata, CI and release workflows, and a weekly RustSec
  advisory check.
  Built WASM is no longer committed; it is attached to each release with `SHA256SUMS`.

## 0.4.3 (2026-11-17)

- `getOutboxByStatus` returns records in the same order from every storage driver:
  `createdAt` ascending, then `outboxId`, before `limit` is applied.

## 0.4.2 (2026-11-17)

- Added `getOutboxByStatus(status, limit)` to `MowaStorage` and `MowaBrowserHost`.
- Added a `--target web` build (`pkg-web/`) for browser use without a bundler.

## 0.4.1 (2026-11-17)

- Undeclared facts are dropped before guard evaluation and before `factsHash` is computed.
- Requeuing an effect clears `unhandledSince` and `lastError`.

## 0.4.0 (2026-11-17)

- Audit hash chain (`prevResultHash`), strict fact ingestion, and an LRU flow cache in WASM.
- Outbox: exponential backoff, `AWAIT_CONFIRMATION` for human approval, and intent-hash
  conflict detection.

## 0.3.0 (2026-11-17)

- Domain-neutral baseline: Rust kernel, WASM bindings and TypeScript browser host.
