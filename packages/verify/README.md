# @mowaos/verify

Independent verification CLI and library for **MO·WA OS** verification bundles (`mowa.verification-bundle/1`).

It verifies exported decision histories using **two independent paths**:

1. **WASM Kernel Replay (`mowa_wasm`):** Re-executes `startJson` and `advanceJson` on every step's saved `{ flow, event, facts, ctx }` and asserts the resulting `Commit` (`newSession`, `audit`, `outbox`, `dedupKey`) is identical to the recorded one, field by field.
2. **Pure-JS Canonical Hash Check (`node:crypto`):** Independently recomputes `flowHash`, `factsHash`, `decisionHash`, `transitionId`, `dedupKey`, effect IDs, and `resultHash` directly from [docs/hashing-spec.md](https://github.com/mowaos/mowa-kernel/blob/main/docs/hashing-spec.md) without sharing any Rust or WASM code.

## What a PASS proves, and what it does not

A PASS proves that every recorded decision follows from its recorded inputs, and that no record in the bundle was changed after it was written.

- **Same record format.** Since 0.13 each step names its record format (`mowa.record/1-draft.3` in 0.15), and the verifier replays it with that format's reference kernel. The package ships the reference kernel of each older format (0.13.0 for `mowa.record/1-draft.1` and 0.14.0 for `mowa.record/1-draft.2`, each checked against its pinned SHA-256), so one verifier reads bundles of every format, even a bundle that mixes them. Any later verifier that supports the format accepts the bundle; `kernelVersion` is information only. A step of a format the verifier does not support fails with an `audit.format` error. In browsers, pass the older kernels yourself: `verifyBundle(bundle, { wasm, referenceKernels })`.
- **Bundles from 0.12.0 and earlier** have no record format. Replay needs the exact kernel version they were recorded with: a bundle with `"kernelVersion": "0.5.0"` verifies with `npx @mowaos/verify@0.5.0 bundle.json` (or pass that release's kernel with `--wasm`).
- **Lifecycle changes are fine.** `status`, `effectiveFrom` and `effectiveTo` are not part of `flowHash`, so a flow deprecated after its sessions ran still verifies.
- **The top line says which.** Since 0.10.1 it reads `PASS (internal consistency only)` when no step is covered by a trusted anchor, `PASS (anchored in part)` when some are, and plain `PASS` only when every step is.
- **Who acted needs signatures.** A step's actor is as the host recorded it, unless the person signed the step and you check it with `--people` (below).
- **Completeness needs an anchor.** A bundle is self-contained. Someone holding it can drop its latest steps, or build a whole new history from scratch, and it will still verify. To prove a bundle is complete and original, check an anchor (below), or compare its final `resultHash` with a copy held elsewhere, such as a signed receipt or the counterparty's record.

## Anchors (since 0.7.0)

An anchor proves that an issuer was shown a session's history up to one step, no later than a given time ([docs/anchoring.md](https://github.com/mowaos/mowa-kernel/blob/main/docs/anchoring.md)). A bundle that was cut short below an anchor, or rebuilt, fails it. Anchoring is reported **separately** from integrity:

```
PASS (anchored in part): 1 session(s), 7 step(s), 1 flow(s) verified (record format mowa.record/1-draft.1, kernel 0.13.0).
  Steps not covered by a trusted anchor show internal consistency only.
  - case-alpha: 7 steps (v6, resultHash …)
ANCHORED
  - case-alpha: complete up to step 4, as of 2026-12-03T10:00:00Z (example.org/log-1); steps 5–6 not anchored yet
```

```bash
# Trust an issuer's Ed25519 key for one log (repeatable), or a file of <origin>=<key> lines
npx @mowaos/verify bundle.json --trust example.org/log-1=<base64 public key>
npx @mowaos/verify bundle.json --trust trusted-keys.txt

# Fail unless every session is anchored; =final: anchored at its last step
npx @mowaos/verify bundle.json --trust trusted-keys.txt --require-anchor=final

# ... and the newest anchor is at most 7 days old
npx @mowaos/verify bundle.json --trust trusted-keys.txt --require-anchor --max-anchor-age 7d
```

- **No key is built in.** Only the keys you pass with `--trust` are trusted; a key carried in the bundle never is. Small-order and non-canonical keys are refused.
- **An anchor can be removed** from a bundle, which then is simply not anchored. Anchoring protects you only when you require it (`--require-anchor`).
- Anchors not signed by a key you trust are listed and ignored. Without `--trust`, anchors are reported as `NOT CHECKED`.
- It proves completeness up to the anchored step. It does not prove that the facts were true.

## Person signatures (since 0.10.1)

A person can sign the steps they take with their own Ed25519 key; the signature travels in the step's `contextRefs` ([docs/person-signatures.md](https://github.com/mowaos/mowa-kernel/blob/main/docs/person-signatures.md)). Give the verifier the keys you trust, each bound to one person:

```bash
# One <actor id>=<base64 key> per line, or repeat --people person:alice=<key>
npx @mowaos/verify bundle.json --people people.keys

# Fail unless every step by a person (actor id person:…) is signed by a key trusted for them
npx @mowaos/verify bundle.json --people people.keys --require-person-signatures
```

The report adds a line: `PEOPLE SIGNED`, `PEOPLE UNSIGNED`, `PEOPLE NOT CHECKED` or `PEOPLE FAIL`. A signature by a key you did not give is not evidence, and not a failure; a signature by a trusted key that does not verify fails the bundle.

**Keys name their algorithm** (since 0.13): `person:alice=ed25519:<base64 key>`. Without an algorithm a key is Ed25519, so files written before 0.13 read the same. An algorithm this verifier does not know is a usage error (exit code 2). The same applies to `--trust` and `--systems`.

## Reserved context references (since 0.13)

Names in a step's `contextRefs` that start with `mowa.` are reserved, with fixed value grammars ([docs/context-refs.md](https://github.com/mowaos/mowa-kernel/blob/main/docs/context-refs.md)): the policy in force (`mowa.policy`), where the facts came from (`mowa.facts`), fact provenance and signatures (`mowa.fact.<name>`), what triggered a `SYSTEM` step (`mowa.trigger`) and how the actor was authenticated (`mowa.auth`). The verifier checks every one:

```bash
# Trust a fact source's key: one <source>=<key> per line, or repeat --systems system:ocr=<key>
npx @mowaos/verify bundle.json --systems systems.keys

# Fail unless every fact from a source in --systems carries a valid signature
npx @mowaos/verify bundle.json --systems systems.keys --require-fact-signatures

# Fail, not flag, a SYSTEM step that names no policy or trigger (since 0.13.1)
npx @mowaos/verify bundle.json --require-references
```

A malformed reserved name, a policy document in `contextData` that does not hash to its name, or a fact signature that does not verify gives `REFERENCES FAIL`. A `SYSTEM` step without `mowa.policy` or `mowa.trigger` gives `REFERENCES FLAGGED`, which does not fail the bundle, unless `--require-references` is given (`requireReferences` in the API). The report lists `SYSTEM` steps by trigger and policies named but not supplied.

## Migrations (draft, from 0.15)

A migration step moves an open case to a new version of its flow by a mapping ([docs/migration.md](https://github.com/mowaos/mowa-kernel/blob/main/docs/migration.md), section 4). The verifier replays it with the kernel's `migrate`, from both flows and the mapping, which the bundle carries (`mappings`). It then checks the step's approval: a person's signature for that case, or an operator's signed batch of cases (`migrationBatches`), against keys you give it:

```bash
# Trust an operator's key: one <operator id>=<key> per line, or repeat --operators operator:ops=<key>
npx @mowaos/verify bundle.json --operators operators.keys --people people.keys

# Fail unless every migration step is approved by a trusted key
npx @mowaos/verify bundle.json --operators operators.keys --require-migration-approval
```

The report adds a line: `MIGRATIONS APPROVED`, `MIGRATIONS NOT APPROVED` or `MIGRATIONS FAIL`, with each batch once, as one decision covering its cases. An approval by a key you did not give, a missing approval and a batch used after its `notAfter` are reported, and fail only under `--require-migration-approval`. An approval that is malformed, does not verify, or names a batch that does not cover the step (another operator, mapping, format or case) fails the bundle.

## CLI Usage

```bash
# Verify a bundle exported from @mowaos/host-browser
npx @mowaos/verify bundle.json

# Read from stdin
cat bundle.json | npx @mowaos/verify -

# Machine-readable JSON report (for CI / audit pipelines)
npx @mowaos/verify bundle.json --json

# Bring your own compiled mowa_wasm.js module
npx @mowaos/verify bundle.json --wasm ./path/to/mowa_wasm.js
```

### Exit Codes

- `0` — All flows, sessions, steps, chain links, and hashes verified, no anchor failed, and any anchor requirement is met.
- `1` — Verification failed (reports exact `sessionId`, step `version`, and mismatch), an anchor, a person signature, a reserved reference or a fact signature failed, or a required anchor or signature is missing.
- `2` — Invalid CLI arguments, unreadable file, or malformed bundle JSON.

## Replay diff (draft, from the next release)

`mowa-verify diff` re-runs the cases in your bundles under a changed flow and reports
which outcomes would differ: a different target state, effect or refusal, by the first
step where each case diverges. It verifies the bundles first, runs locally, and changes
no hash. See [docs/replay-diff.md](../../docs/replay-diff.md).

```bash
mowa-verify diff --flow candidate.flow.json bundles/ --expect expected.json
```

Exit codes: `0` no unexpected differences, `1` unexpected differences, `2` bad input or
a bundle that failed verification. It shows only changes to the flow. A record holds
accepted steps only, so it can't show what a looser flow would have let through.

## Migration preview (draft, simulated, from the next release)

`mowa-verify migrate-preview` shows where the **open** cases in your bundles would land
under a new version of their flow, by an explicit state mapping, and what could happen
next. It flags cases moved into a state with entry effects or a time guard, and refuses
unmapped states and terminal targets. It records nothing: the recorded migration step
comes in a later release. See [docs/migration.md](../../docs/migration.md).

```bash
mowa-verify migrate-preview --flow new.flow.json --map mapping.json bundles/
```

Exit codes: `0` every open case moves, `1` a case is refused or needs attention, `2` bad
input or a bundle that failed verification.

## Programmatic Usage

```ts
import { verifyBundle } from "@mowaos/verify";

const report = await verifyBundle(bundle);
if (!report.ok) {
  console.error(report.errors);
}

// With anchors: trust a key for one log, require an anchor at each session's last step.
import { trustedKey } from "@mowaos/verify";
const anchored = await verifyBundle(bundle, {
  trust: [await trustedKey("example.org/log-1", "<base64 public key>")],
  requireAnchor: "final",
});
anchored.integrityOk;      // replay and hashes, what `ok` meant before 0.7.0
anchored.anchors.verdict;  // "ANCHORED" | "NOT_ANCHORED" | "NOT_CHECKED" | "ANCHOR_FAIL"
anchored.ok;               // both, and the requirement
```

`report.ok` is the overall answer. For a bundle without anchors, checked without anchor options, it means exactly what it did before 0.7.0. `formatReport(report)` returns the CLI's text lines.

### In the browser

Browser support needs `@mowaos/verify` 0.5.2 or later; 0.5.1 runs in Node only.

The same API works in browsers and bundlers (Vite, webpack). Pass the kernel from [`@mowaos/kernel`](https://www.npmjs.com/package/@mowaos/kernel); the hash check uses a built-in SHA-256, so no Node APIs are needed:

```ts
import { loadKernel } from "@mowaos/kernel";
import { verifyBundle } from "@mowaos/verify";

const report = await verifyBundle(bundle, { wasm: await loadKernel() });
```
