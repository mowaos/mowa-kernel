# Hashing and audit specification

This document defines every hash and identifier the MO·WA kernel produces, precisely
enough that anyone can recompute them without using this code. It is the contract
behind the kernel's main claim: **given the same inputs, anyone gets the same
result and the same hashes**.

The rules here are checked in CI. [`packages/verify/src/spec-hash.ts`](../packages/verify/src/spec-hash.ts),
the hasher `@mowaos/verify` ships, implements them in plain TypeScript, with no kernel
code. Through [`js-smoke/spec-lib.mjs`](../js-smoke/spec-lib.mjs) it recomputes every hash in
[`docs/vectors/basic-approval.json`](vectors/basic-approval.json) and in every
successful step of [`docs/vectors/kernel-conformance.json`](vectors/kernel-conformance.json).
The flow format and the kernel's behaviour are specified in [flow-spec.md](flow-spec.md)
and [kernel-spec.md](kernel-spec.md).

Applies to record format `mowa.record/1-draft.3` (kernel 0.15). Where draft.1
(kernel 0.13) or draft.2 (kernel 0.14) differs, the difference is stated; section 9.1
lists them. Any change to a formula
in this document is a new record format (section 9), never a change within one.

## 1. Notation

- `H(x)` = SHA-256 of the UTF-8 bytes of `canon(x)`, written as 64 lowercase hex characters.
- `canon(x)` = the canonical JSON text of `x` (section 2).
- `short(h)` = the first 32 hex characters of `h`.
- `{a, b}` = a JSON object with exactly those keys. Key order in this document is
  irrelevant because `canon` sorts keys.
- Field names are camelCase, exactly as they appear in the kernel's JSON.

## 2. Canonical JSON

Canonical JSON is [RFC 8785 (JCS)](https://www.rfc-editor.org/rfc/rfc8785) restricted
to a float-free subset:

1. **Numbers** must be integers in the range ±(2^53 − 1). Inputs containing a float
   (`1.5`, `1.0`, `1e3`) or a larger integer are rejected, not rounded. Integers are
   written in plain decimal.
2. **Object keys** are sorted by their UTF-16 code units, as JCS requires. This differs
   from UTF-8 byte order only for characters outside the Basic Multilingual Plane.
3. **Strings** use the JCS escape set: `\"`, `\\`, `\b`, `\t`, `\n`, `\f`, `\r`, and
   `\u00xx` (lowercase hex) for other control characters below U+0020. Every other
   character is written as literal UTF-8.
4. **No whitespace** between tokens.

Duplicate keys in input JSON are resolved last-wins by the parser. Hosts that need to
reject duplicates must do so before calling the kernel.

## 3. Serialisation rules that affect hashes

These rules describe how kernel structures become JSON before hashing:

- **Optional fields are always present.** An absent value is written as `null`, never
  omitted. For example, an event without `effectiveAt` hashes as `"effectiveAt": null`.
- **Defaults are applied before hashing.** A missing `payload` is `{}`, a missing
  `terminal` is `false`, and so on (section 4.1).
- **Sets are sorted arrays.** `startActors` and `allowedActors` are serialised as arrays
  sorted ascending by UTF-8 bytes, without duplicates, whatever order they arrived in.
- **Lists keep their order.** The allowed statuses in `declaredFacts` and the entries
  in `onEnter` are hashed in the order given.
- **Versions inside identifiers are decimal strings.** In `transitionId` and `effectId`,
  `fromVersion` and `index` are strings such as `"0"`. Everywhere else (sessions,
  audit records, `resultHash`) versions are JSON integers.

## 4. Hashes

### 4.1 Flow hash

```
flowHash = H({id, version, startNode, startActors, description, declaredFacts, nodes})
```

Lifecycle fields (`status`, `effectiveFrom`, `effectiveTo`) are excluded on purpose:
deprecating a flow or changing its effective dates must not change the hash that
running sessions are pinned to.

Each node is hashed with every field present and defaults applied:

| Field | Default when absent |
| --- | --- |
| `id`, `type`, `tier` | required |
| `terminal` | `false` |
| `transitions` | `{}` |
| `onEnter` | `[]` |

Each transition is `{to, allowedActors, guard, onGuardFail}`, with `guard` and
`onGuardFail` defaulting to `null`. Each `onEnter` entry is `{kind, payload}`, with
`payload` defaulting to `null`. `description` defaults to `null` and `declaredFacts`
to `{}`.

A guard is a tagged object whose `op` is one of `all_of`, `any_of`, `not`,
`status_is`, `none_with_status`, `fact_compare`, `asof_compare` or `state_age`, with its
fields in camelCase. `asof_compare` is hashed with `offsetMs` present, `0` when absent.

A `declaredFacts` entry is hashed as written: an array of statuses, or an integer type
object `{type, min, max}` (flow-spec.md, section 2.1). A flow that declares only status
facts and uses none of the three comparison ops hashes exactly as under draft.1.

### 4.2 Event hash

```
eventHash = H(event)
event     = {id, type, source, caseId, timestamp, effectiveAt, idempotencyKey, actor, payload}
actor     = {type, id}
```

This covers the whole event, including transport fields such as `id` and `timestamp`.

### 4.3 Intent hash

Returned by `dedupKeyJson`. It identifies the business intent of an event, ignoring
transport fields, so a client retry with new ids maps to the same intent:

```
intentHash = H({actor, caseId, effectiveAt, payload, source, type})
```

Here `effectiveAt` is a decimal string, or `null`.

### 4.4 Facts hash

Before hashing, the kernel **drops every fact the flow does not declare**. Facts the
flow declares are checked against its allowed statuses.

```
factsHash = H({facts: {<declared fact name>: <value>, ...}})
```

A value is the status string, or for an integer fact the JSON integer (section 2), never
its decimal string. Facts that are all statuses hash exactly as under draft.1.

For `start`, which takes no facts, this is `H({facts: {}})`.

### 4.5 Decision hash

Records what a decision was based on:

```
decisionHash = H({caseId, eventHash, workflowVersion, flowHash, contextRefs, factsHash})
```

`contextRefs` is the host-supplied map of external references, such as which version
of a reference list was in force. Recording the version as a context ref is what
makes "which list applied that day" provable.

### 4.6 Identifiers

```
transitionId = "tr_" + short(H({sessionId, fromVersion, eventHash}))
effectId     = short(H({transitionId, index}))
dedupKey     = H({op, sessionId, caseId, idempotencyKey})
```

- `fromVersion` is the session version the step was applied to, as a decimal string,
  or `null` for `start`.
- `index` is the effect's position in the outbox, as a decimal string.
- `op` is `"start"`, `"advance"` or, since draft.3, `"migrate"` (lowercase). The host can compute `dedupKey` before
  calling the kernel.

### 4.7 Result hash

The result hash seals the whole commit:

```
resultHash = H([newSession', audit', outbox, expectedSessionVersion])
```

- `newSession'` is the new session with `lastResultHash` set to `null`. Under draft.2
  it includes `stateEnteredAt` (kernel-spec.md, section 2.4); under draft.1 the session
  has no such field.
- `audit'` is the audit record with `resultHash` set to `""` (empty string).
- `expectedSessionVersion` is a JSON integer, or `null` for `start`.

The kernel then writes the result into both `audit.resultHash` and
`newSession.lastResultHash`.

The session and the audit record carry the record format (`format`, section 9), so it
is covered by `resultHash`. The kernel version is not: it travels next to the audit
record, as `commit.kernelVersion` (kernel-spec.md, section 8), outside every hash. A
release that changes no decision changes no hash. (Up to 0.12.0 the audit record held
`kernelVersion`, so every release changed every `resultHash`.)

### 4.8 Migration (draft.3)

Since 0.15 (kernel-spec.md, section 12; migration.md, section 4). Under draft.3 the
formulas of sections 4.1–4.7 are unchanged, and:

- **The audit record** of every step gains two fields, `fromFlowHash` and `mappingHash`:
  64 lowercase hex on a migration step, `null` on `start` and `advance`. `resultHash`
  covers them through `audit'` (section 4.7).
- **`mappingHash`** = `H(mapping)`, the canonical JSON of the mapping exactly as supplied:
  optional fields left out stay out.
- **`dedupKey`** of a migration takes `op` = `"migrate"` (section 4.6).
- **`decisionHash`** of a migration uses the new flow's `workflowVersion` and `flowHash`,
  and the facts hash of `{"facts": {}}`.

The approval structures are signed, not chained; their bytes are canonical JSON:

```
person approval  {type: "mowa.migration-signature/1", eventHash, mappingHash, prevResultHash, sessionId}
batch            {type: "mowa.migration-batch/1", operatorId, mappingHash, fromFormat, toFormat, root, size, notAfter?}
batch key        H(batch)
leaf             {type: "mowa.migration-leaf/1", sessionId, prevResultHash}
leaf hash        SHA-256(0x00 || leaf bytes)
node hash        SHA-256(0x01 || left || right)
```

`notAfter` is an integer when present and absent otherwise, never `null`. The tree and its
inclusion paths are those of anchors (anchoring.md, section 3; RFC 9162, section 2.1).

## 5. The audit chain

Each commit's audit record points to the one before it:

```
audit.prevResultHash = previousSession.lastResultHash   (null for start)
```

The records of one session therefore form a hash chain from its first commit to its
latest. Changing, removing or reordering any record breaks every link after it.

## 6. How to verify a session

Given the stored audit records of a session, in version order:

1. **Recompute each `resultHash`** with section 4.7, using the stored session snapshot,
   audit record and outbox, and compare with the stored value.
2. **Check the links.** Each `prevResultHash` must equal the previous record's
   `resultHash`, and the first must be `null`.
3. **Replay the decision** (strongest check). Run the reference kernel of the step's
   record format (section 9.2) on the stored flow, event, facts and context. It must
   produce an identical commit, apart from `kernelVersion`, which is outside every hash. Check the flow
   against `flowHash` and the facts against `factsHash` first.

Steps 1 and 2 prove the record was not altered after it was written. Step 3 proves
the decision followed from its inputs.

## 7. Worked example

[`docs/vectors/basic-approval.json`](vectors/basic-approval.json) contains a complete
example (earlier formats' versions are in [`docs/vectors/draft.1/`](vectors/draft.1/basic-approval.json) and [`docs/vectors/draft.2/`](vectors/draft.2/basic-approval.json)): a three-node flow, a `start`, and an `advance` that supplies one declared fact
(`check:screening = PASS`) and one undeclared fact (`other:ignored`), which is dropped.
Selected values from the `advance` commit. Every release that writes the format gives
the same values. Between draft.1 and draft.2 only `resultHash` and `prevResultHash`
differ: the session gains `stateEnteredAt` and both records name the new format. The
same holds between draft.2 and draft.3, where the audit records gain `fromFlowHash` and
`mappingHash`, both `null`.

| Value | Result |
| --- | --- |
| `flowHash` | `d411be2a3130518da01f14b7c9b1a44793ab5f5ec44b042cef87bb064290f373` |
| `factsHash` (undeclared fact dropped) | `28968637ff48e7c4246f9498264fdbb56bc4684244746b7fd791562a09fafc50` |
| `decisionHash` | `4988cbc2ca1244ae55af0fa4a80eb2321c15f3739f96e741c80e9e1ee8735055` |
| `transitionId` | `tr_c5b6503a2a15d6660016a3fd6310fc52` |
| `outbox[0].id` | `04b21541a7a888837f56a882c01cd45b` |
| `dedupKey` | `f289372b7b72bd4a59aa7e85d5c96566e7b5b49c781c2a1122decbb8a4970452` |
| `resultHash`, draft.3 | `95e05caf45083ce529cbd2ce7499c4ec9e8241d9102f3eefbd2e8595ed581ed9` |
| `prevResultHash` (= start's `resultHash`), draft.3 | `6db287d5ebba98724b6fee14ec1a496b6bc013efb23cbc2ee5e9d3606955fc9f` |
| `resultHash`, draft.2 | `0edcdac3b9d462776efae34c94a9372fc05820d2b997d789c28007417c60e10d` |
| `prevResultHash` (= start's `resultHash`), draft.2 | `370af8de3f4a2649169d56420ce9bac563c8c357200786c0a9fe191c061fb0e5` |
| `resultHash`, draft.1 | `5ddd0e3f1bc2e03e00ef504d02a2e2536cf663542f3555ded5a114ce2d887e62` |
| `prevResultHash`, draft.1 | `3ab5f215536e37a14dc4dd61436a71f844666ce2281dad90346010b07a48ee11` |

## 8. Reproducible builds

Replay is only meaningful if verifiers run the same kernel. The release WASM is built
with a pinned Rust toolchain (`rust-toolchain.toml`), a pinned `wasm-bindgen` version
(`Cargo.lock`) and path remapping, so the binary is byte-identical wherever it is built.
CI builds it twice in different directories and fails if the two differ. Each release
publishes the binary's SHA-256 in `SHA256SUMS`.

## 9. Record formats

### 9.1 What a format is

Every session and every audit record names its **record format** in a `format` field,
with the same value. A session keeps the format it started with for its whole life, as
it keeps its flow hash, until a recorded migration moves it (draft.3, section 4.8).

A format fixes everything that decides what the kernel computes: the formulas of this
document, canonical JSON (section 2), the serialisation rules (section 3), the
algorithm suite (section 10) and the meaning of every step (kernel-spec.md). A change to
any of them is a new format, never a change within one.

| Format | Kernel releases | Status |
| --- | --- | --- |
| (none) | 0.5.0 to 0.12.0 | Before formats. The audit record held `kernelVersion`; replay needs that exact release |
| `mowa.record/1-draft.1` | 0.13 | Draft, replaced by draft.2. Open sessions finish on the latest 0.13 release (section 9.3) |
| `mowa.record/1-draft.2` | 0.14 | Draft, replaced by draft.3. Open sessions finish on the latest 0.14 release, or move to draft.3 by a migration |
| `mowa.record/1-draft.3` | 0.15 | Draft. Adds migration (section 4.8). May be replaced before 1.0 |
| `mowa.record/1` | 1.0 | Frozen at 1.0 |

Draft.2 differs from draft.1 in three ways, and in nothing else:

- the session has `stateEnteredAt` (kernel-spec.md, sections 2.4 and 4);
- a declared fact may be an integer, and the facts hash then holds an integer
  (section 4.4);
- a guard may use `fact_compare`, `asof_compare` and `state_age`, which add the errors
  `INVALID_FACT_VALUE` and `GUARD_OVERFLOW` (kernel-spec.md, section 9).

Draft.3 differs from draft.2 in these ways, and in nothing else:

- the audit record has `fromFlowHash` and `mappingHash` on every step (section 4.8);
- the operation `migrate` (kernel-spec.md, section 12), with its error codes;
- a session's `format` changes, from draft.2 or draft.3 to draft.3, by `migrate` only.
  Section 9.3's "a kernel writes exactly one format" still holds: a draft.3 kernel writes
  only draft.3, and reads a draft.2 session only in `migrate`.

Labels follow the `mowa.<thing>/<n>` style of the other typed structures
(`mowa.verification-bundle/1`, `mowa.anchor-leaf/1`). A `-draft.<n>` suffix marks a
format written before 1.0, which a later draft replaces.

### 9.2 Releases within a format

**Within a format, decision output is frozen.** A later release of the kernel that
writes a format MAY *narrow* what it accepts: an input that an earlier release of the
format committed MAY now return an error. It MUST NOT commit anything different: a
different route (including an `onGuardFail` route), state, outbox, audit record or hash
is a different decision, and needs a new format.

Each format has a **reference kernel**: the WASM build of the first release that writes
it, whose SHA-256 is published in that release's `SHA256SUMS`. Verifiers replay every
step of a format with its reference kernel. Because later releases only narrow, every
commit any release of the format made replays identically on the reference kernel.

This repository checks the rule on every commit (since 0.13.1):

- **Version independence.** `scripts/check-version-independence.sh` builds the same
  source under another package version and runs the vector tests, which compare every
  commit apart from `kernelVersion`. No hash may depend on the version number.
- **Reference replay.** `docs/vectors/reference-kernels.json` pins each format's
  reference kernel: its release and the SHA-256 of its WASM, as published in
  `@mowaos/kernel` and the release's `SHA256SUMS`. `scripts/reference-kernels.mjs
  --replay` fetches it, checks the hash, and runs the spec and conformance vectors on it.
- **Recorded corpus.** `docs/vectors/corpus/` holds a bundle recorded by each release of
  a format, from one fixed scenario. Every bundle must verify both with the current
  build and under the format's reference kernel, and the current build must record the
  scenario exactly as the reference kernel does, apart from `kernelVersion`.

A vector added by a later release that refuses an input the reference kernel commits
is a narrowing; such a vector does not replay on the reference kernel, and is marked
with the release that introduced it.

### 9.3 One kernel per format

A kernel writes exactly one format. `start` records it in the new session, and
`advance` refuses a session of any other format (`UNSUPPORTED_FORMAT`, kernel-spec.md,
section 4). A host that holds sessions of several formats runs one kernel per format
and picks it by `session.format`, using the latest release of each
(host-contract.md, section 6.2), so every format gets its security fixes and no
running case is stranded by an upgrade.

## 10. Algorithm suite

`mowa.record/1` and its drafts mean:

- **SHA-256** for every hash (section 1);
- **canonical JSON** as section 2: RFC 8785, integers only;
- **`short(h)`** of 128 bits (32 hex characters).

A different hash function, canonical form or identifier length is a different format.
No hash carries an algorithm prefix: there is nothing to parse and nothing to
downgrade.

Signatures are not part of the format. The kernel never signs or verifies anything:
signatures travel in `contextRefs` (opaque strings to the kernel) or in bundle fields
outside every hash. Their algorithms are defined in section 11.

## 11. Signature algorithms

### 11.1 The trusted key names the algorithm

A verifier checks a signature against a key it was given (`--people`, `--trust`,
`--systems`), never a key carried in a bundle. **Each trusted key names its signature
algorithm**, from the registry below. A record carries only the key's `keyId` and the
signature bytes, never an algorithm name, so a forged record cannot change what a
verifier believes about a key.

A registry entry defines both the primitive and the bytes that are signed. Adding an
entry is a verifier release; it changes no record format, because no decision depends
on a signature.

| Name | Primitive | Signed bytes | Public key | Signature |
| --- | --- | --- | --- | --- |
| `ed25519` | Ed25519 (RFC 8032), strict verification (anchoring.md, section 4) | The UTF-8 bytes of the canonical JSON of the typed structure (for example `mowa.person-signature/2`) | 32 bytes | 64 bytes |

Every signed structure keeps its `type` tag (`mowa.person-signature/2`,
`mowa.effect-decision/1`, `mowa.fact-signature/1`, `mowa.anchor-checkpoint/1`), so a
signature made for one structure cannot be passed off as another.

### 11.2 Key entries

Key files and key options use one entry format:

```
<name>=[<algorithm>:]<base64 public key>
```

- `<name>` is what the key is trusted for: an actor id (`--people`), a log origin
  (`--trust`) or a fact source (`--systems`). It ends at the first `=`.
- `<algorithm>` is a registry name. Without one, the key is `ed25519`, as before 0.13:
  `person:alice=<key>` and `person:alice=ed25519:<key>` are the same key, with the same
  `keyId`. Base64 has no `:`, so the prefix is unambiguous.
- A verifier MUST refuse an entry with an algorithm it does not know. That is a usage
  error (exit code 2), never a skipped key.
- Base64 is the standard alphabet, with padding.

### 11.3 keyId

- For `ed25519`: the lowercase hex SHA-256 of the raw 32-byte public key, as before.
  No existing `keyId` changes.
- For any other algorithm: `keyId = H({"type": "mowa.key/1", "alg": "<name>",
  "publicKey": "<base64 public key>"})`, so keys of different algorithms never share an
  id.

### 11.4 Lengths and composite keys

- A signature value has its algorithm's length. No value grammar may assume 64 bytes.
- An algorithm that combines several primitives in one key (a composite) MUST say so in
  its registry entry. A verifier MUST refuse a key file that lists a composite key and,
  separately, one of its component keys: a component trusted on its own would accept a
  signature stripped of the other components.
