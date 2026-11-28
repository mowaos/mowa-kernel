# Anchoring

> **Draft for review.** Nothing here is implemented yet. The format may change before it
> ships.

A verification bundle proves that its steps are consistent. Every step replays on the
kernel to the recorded commit, and every hash and chain link checks out
([hashing-spec.md](hashing-spec.md), section 6). It does not prove that the bundle is
**complete**. Someone holding it can drop its latest steps, or build a whole new history
from scratch, and it still verifies.

An anchor closes that gap for one point in time. An issuer collects the latest
`resultHash` of many sessions, builds a Merkle tree over them, and signs the tree's root
once. Each session then gets an anchor: its own leaf, the path from that leaf to the
root, and the signed root. Anyone holding the issuer's public key can check the anchor
offline.

Like hashing-spec.md, this document uses MUST, SHOULD and MAY as in RFC 2119.

## 1. What an anchor proves, and what it doesn't

**It proves:** issuer *K* was shown this session's history up to version *N*, with this
`resultHash`, no later than time *T*. Because `resultHash` chains every earlier step,
the bundle's steps 0 to *N* are the ones *K* was shown. A bundle that changes, drops or
re-creates any of them fails the anchor.

**It doesn't prove:**

- **That the facts were true.** As with the bundle itself, the anchor covers what the
  host recorded, not whether the host told the truth.
- **That nothing happened after *N*.** Steps after the anchored version are not covered
  until a later anchor covers them. A verifier reports them as not anchored (section 6).
- **That *T* is right, beyond the issuer's word.** *T* is the issuer's own clock. A
  witness co-signature or an RFC 3161 timestamp can back it later (section 9).

**Anchors can be removed.** Without its `anchors` block, a bundle is still valid, just
not anchored. So an anchor protects only a verifier that *requires* one, with
`--require-anchor`. The same goes for an old anchor kept on a bundle that has been cut
back to it. If you need to know that a bundle is complete *now*, require an anchor at its
final version, or a recent one (section 6).

## 2. Leaves

A leaf records one session at one version:

```json
{ "type": "mowa.anchor-leaf/1", "sessionId": "case-alpha", "version": 4, "resultHash": "<64 hex>" }
```

The leaf's bytes are its canonical JSON (hashing-spec.md, section 2). `type` separates
these bytes from every other structure that is hashed.

**Why `sessionId` and `version`, not just `resultHash`:** an issuer MUST NOT accept a
second, different `resultHash` for a `(sessionId, version)` it has already anchored for
the same host. Without that rule, a host could anchor two histories of one case and
show each party a different one. A leaf that names the session and version lets the
issuer enforce the rule, and lets anyone holding two anchors see the conflict.

A leaf hides other sessions' data. An inclusion path holds only the hashes of other
subtrees. The `resultHash` in each leaf is unpredictable, so those hashes reveal nothing
about the other sessions.

## 3. The tree

The tree follows RFC 9162, section 2.1, the Certificate Transparency tree. With
`SHA-256` and `||` for concatenation:

```
MTH({})       = SHA-256()
MTH({d0})     = SHA-256(0x00 || d0)                              leaf hash
MTH(D[n])     = SHA-256(0x01 || MTH(D[0:k]) || MTH(D[k:n]))      k = largest power of 2 < n
```

Here `d` is a leaf's canonical JSON bytes. The `0x00` and `0x01` prefixes keep a leaf from
ever being read as an inner node. Inclusion paths, and their verification, follow
RFC 9162, sections 2.1.3.1 and 2.1.3.2. The tree also supports consistency proofs (RFC
9162, section 2.1.4), which a later version will use to show that a log only ever grew.

Leaf order is the issuer's choice, and the leaf index records it. A tree MAY hold leaves
from many hosts and tenants.

## 4. Checkpoints

The issuer signs one checkpoint per tree:

```json
{
  "type": "mowa.anchor-checkpoint/1",
  "origin": "anchor-test.mowa.invalid/log-1",
  "treeSize": 5,
  "rootHash": "<64 hex>",
  "time": 1796292000000
}
```

- `origin` names the log. A trusted key is trusted only for the origins it is listed
  with (section 5).
- `time` is the issuer's clock when it signed, in integer milliseconds since the Unix
  epoch.
- The signed bytes are the checkpoint's canonical JSON. The signature is Ed25519
  (RFC 8032), base64-encoded.
- `keyId` is the lowercase hex SHA-256 of the raw 32-byte public key.

A checkpoint MAY carry more than one signature: the issuer's, and later the
co-signatures of witnesses (section 9).

**Relation to C2SP.** The fields mirror the C2SP `tlog-checkpoint` and `signed-note`
formats (origin, tree size, root, one or more signatures), so witnesses built for those
formats can be supported later. This version signs canonical JSON rather than C2SP's
text note, so a verifier needs no second encoding. C2SP checkpoints also carry no time of
their own. Byte compatibility with C2SP is an open item (section 9).

## 5. The `anchors` block in a bundle

`mowa.verification-bundle/1` gains an optional top-level array (host-contract.md,
section 6.1):

```json
"anchors": [
  {
    "type": "mowa.anchor/1",
    "sessionId": "case-alpha",
    "version": 4,
    "resultHash": "<64 hex>",
    "leafIndex": 0,
    "inclusionPath": ["<64 hex>", "…"],
    "checkpoint": { "type": "mowa.anchor-checkpoint/1", "…": "…" },
    "signatures": [{ "keyId": "<64 hex>", "signature": "<base64>" }]
  }
]
```

- The block is outside every hash. No kernel input, commit or hash changes, and the
  format stays `mowa.verification-bundle/1`. A bundle without the block is valid.
- A session MAY have several anchors, one per anchored version. Anchors for sessions not
  in the bundle MUST be reported as errors.
- Verifiers before 0.7.0 ignore the block. They report PASS for integrity, as they always
  have, and say nothing about anchors.

## 6. How to verify anchors

A verifier checks integrity first, exactly as today (hashing-spec.md, section 6). Then,
for each anchor, **in this order**, stopping at the first failure:

1. **Trusted checkpoint.** At least one entry in `signatures` has a `keyId` the verifier
   trusts for `checkpoint.origin`. If none does: `NO_TRUSTED_SIGNATURE`. Every signature
   by a trusted key MUST verify over the checkpoint's canonical JSON. If one doesn't:
   `SIGNATURE_INVALID`. A verifier MUST NOT trust a key just because the bundle carries
   it. Trusted keys come from outside the bundle (`--trust`, below).
2. **Inclusion.** `leafIndex` is less than `treeSize`. The leaf is rebuilt from the
   anchor's `sessionId`, `version` and `resultHash`. Its inclusion path leads to
   `checkpoint.rootHash` (RFC 9162, section 2.1.3.2). If not: `INCLUSION_PROOF_INVALID`.
3. **Bundle match.** The bundle holds this session's step at `version`, and that step's
   `commit.audit.resultHash` equals the anchor's `resultHash`. If not:
   `ANCHOR_MISMATCH`. The bundle's history differs from the one the issuer was shown.

**Verdicts.** Integrity and anchoring are reported separately, never merged into one
PASS:

```
PASS     integrity: 7 steps replayed, every hash recomputed
ANCHORED case-alpha complete up to step 5, as of 2026-12-03T10:00:00Z (anchor-test.mowa.invalid/log-1, key b35eec40…)
         steps 6–7 are not anchored yet
```

| Anchor verdict | Meaning | Exit code |
| --- | --- | --- |
| `ANCHORED` | Every anchor passed steps 1–3 | 0 |
| `NOT ANCHORED` | The bundle has no anchors | 0, or 1 with `--require-anchor` |
| `NOT CHECKED` | Anchors present, but no `--trust` key given | 0, or 1 with `--require-anchor` |
| `ANCHOR FAIL` | An anchor failed step 1, 2 or 3 | 1 |

An integrity failure exits 1 whatever the anchors say.

**Options:**

- `--trust <origin>=<base64 public key>` (repeatable), or `--trust <file>` with one such
  line per key. There is no built-in key: a verifier trusts exactly the keys it is given.
- `--require-anchor`: every session must have an `ANCHORED` anchor, or the run exits 1.
- `--require-anchor=final`: as above, and each session's newest anchor must be at its
  final version, which proves the whole bundle complete as of that anchor's time.
- `--max-anchor-age <duration>`: with `--require-anchor`, a session's newest anchor must
  be no older than this, by checkpoint `time` against the verifier's clock. This is the
  only check that reads a clock, and it is never part of replay.

The JSON report (`--json`) gains an `anchors` section with each anchor's result and each
session's highest anchored version.

## 7. Who does what

| Part | Where | Licence |
| --- | --- | --- |
| Leaf, tree, inclusion paths, checkpoint bytes: pure code, no clock, no I/O | A new crate (working name `mowa-anchor`), not part of the kernel crates | Apache-2.0 |
| The same checks, written separately in JavaScript, plus WebCrypto Ed25519 | `@mowaos/verify`, with no new dependencies | Apache-2.0 |
| Test vectors | [`vectors/anchor.json`](vectors/anchor.json), run against both | Apache-2.0 |
| Issuing: batching, signing, key custody and rotation, the append-only log, refusing a second history | An issuing service, not part of this repository | — |

The kernel crates are unchanged. They gain no clock, no signing and no new dependency.
Anyone may run an issuer, since the format is public. Checking anchors never needs an
account.

Ed25519 runs on WebCrypto in Node 22 and in current Chrome, Firefox and Safari, so the
browser build of `@mowaos/verify` can check anchors too.

## 8. Test vectors

[`vectors/anchor.json`](vectors/anchor.json) holds:

- **`rfc6962CrossCheck`:** the RFC 6962 reference test data, eight raw leaves and the
  tree root for each prefix. Run it first: an implementation that doesn't reproduce
  these roots has the tree wrong.
- **A test key.** Its seed is published, so it is for tests only.
- **Five leaves, their leaf hashes, one checkpoint with its exact signed bytes and
  signature, and one anchor per leaf.** Each anchor MUST verify. The tree size, 5, isn't
  a power of two, so the uneven split in section 3 is exercised.
- **Eleven negative cases,** each a single change to one anchor, with the code that steps
  1–2 of section 6 MUST return. Step 3 needs a bundle, so it is tested with bundles in
  `@mowaos/verify`'s own tests.

The leaves use synthetic `resultHash` values, so these vectors don't change when the
kernel version does.

## 9. Open items

- **Byte compatibility with C2SP** `tlog-checkpoint` and `signed-note`, so standard
  witnesses can co-sign. To be checked against the C2SP texts before 1.0.
- **Backing the time:** witness co-signatures first. An RFC 3161 timestamp token is a
  second, optional attestation, added if a customer asks.
- **Consistency proofs** (RFC 9162, section 2.1.4), so a verifier holding two
  checkpoints can prove the log only grew.
- **Key rotation and revocation** for the hosted issuer. A pinned MO·WA issuer key ships
  in `@mowaos/verify` only once this policy exists.
- **How hosts store and export anchors.** The storage interface (`MowaStorage`) and
  `exportVerificationBundle` gain an `anchors` field. Their exact shape is part of the
  implementation work.
