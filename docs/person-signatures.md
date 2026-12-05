# Person signatures

Since 0.10.1. A person signs the steps they take with their own Ed25519 key, and a
verifier checks those signatures against keys it trusts for that person. Since 0.11.0 a
step's signature also binds the case state it was given in (section 2), and people's
confirm and reject decisions travel in the bundle, signed, so verifiers check them too
(section 4). Since 0.12.0 the bundle also carries each produced effect's host-asserted
status (`effectStatuses`), so a confirmed or rejected effect whose decision was left out
of `effectDecisions` is caught.

The kernel records who acted as the host reports it (`event.actor`). Without signatures,
anyone who can write the host's store, or run the host's commands as its OS user, can
record a step "by" a person who never took it. A signature made with a key that only the
person can use closes that gap for the steps they sign.

Nothing in the kernel changes. The signature travels in the step's `contextRefs`, which
are already part of `decisionHash` and so of the hash chain and of any anchor
([anchoring.md](anchoring.md)). A signature cannot be moved to another step, or removed,
without breaking the record.

## 1. Keys

- **Algorithm.** Each trusted key names its algorithm (since 0.13; hashing-spec.md,
  section 11). Today the only one is `ed25519` (RFC 8032): the public key is its raw
  32 bytes, written in base64 (standard alphabet, with padding).
- **keyId.** For Ed25519, the lowercase hex SHA-256 of the raw public key, as for anchor
  keys. For other algorithms, hashing-spec.md, section 11.3.
- **Who a key is for.** Each trusted key is bound to one actor id that names a person:
  `person:<name>`. A key trusted for `person:alice` says nothing about `person:bob`.
- **The people file.** One `<actor id>=[<algorithm>:]<base64 public key>` entry per
  line (hashing-spec.md, section 11.2). Without an algorithm the key is `ed25519`, so
  files written before 0.13 read the same. Blank lines and lines starting with `#` are
  skipped. The actor id ends at the first `=`. An unknown algorithm is a usage error
  (exit code 2).

  ```
  # who may sign on this host
  person:alice=<base64 public key>
  ```

Verifiers trust only the keys they are given (`--people`), never a key carried in a
bundle. Small-order and non-canonical keys are refused, as for anchors.

## 2. Signing a step

The person signs the UTF-8 bytes of this canonical JSON ([hashing-spec.md](hashing-spec.md)):

```json
{"eventHash":"<eventHash of the step's event>","prevResultHash":"<resultHash of the session's previous step, or null>","sessionId":"<session id>","type":"mowa.person-signature/2"}
```

- `eventHash` is the step's event hash (hashing-spec.md), so the signature covers the
  event type, the case, the actor, the time, the idempotency key and the payload.
- `sessionId` and `prevResultHash` name the case state the person acted on: the session,
  and the result hash of its latest step when they signed (the `expect` they saw), or
  `null` for a step that starts a session. A host cannot record the signed step later, in
  another state (after a fact changed, or after other steps): the signature would not fit
  the step before it.

A host takes a signed step only at the version it was signed for (it passes the same
`expect`); a step recorded anywhere else fails verification as `SIGNATURE_INVALID`.

The host computes the message before calling the kernel, and puts two entries in the
step's `ctx.contextRefs`:

| Key | Value |
| --- | --- |
| `mowa.personKey` | The signing key's keyId |
| `mowa.personSig` | The signature, base64, of the length the key's algorithm gives (64 bytes for Ed25519) |

Before 0.13 these were named `personKey` and `personSig`. Verifiers still read the old
names on draft formats and on bundles recorded before formats existed, but a step may
carry the old pair or the new one, not both ([context-refs.md](context-refs.md),
section 7).

Steps by agents (actor type `AI`) are never signed with a person's key.

## 3. What a verifier checks

For each step whose actor id starts with `person:`, and for any step that carries
`mowa.personKey` or `mowa.personSig` (or the names from before 0.13):

| Result | Meaning |
| --- | --- |
| `OK` | Signed by a key trusted for this step's actor id, over the event and the state it was taken in (`/2`), and the signature verifies (strict: canonical `S < L`, `R` not of small order) |
| `EVENT_ONLY` | A valid 0.10.1 signature (`mowa.person-signature/1`, over `{"eventHash", "type"}` alone): it proves the event, not the state it was given in. Not a failure; not enough when signatures are required |
| `MISSING` | A person's step with no signature |
| `UNTRUSTED` | Signed, but by no key trusted for this actor id |
| `MALFORMED` | The key name is not 64 lowercase hex characters, the signature is missing or has the wrong length for the key's algorithm, or the step carries both the old and the new names |
| `SIGNATURE_INVALID` | A trusted key, but the signature does not verify |

The verdict, reported apart from integrity and anchoring:

| Verdict | When | Exit code |
| --- | --- | --- |
| `PEOPLE SIGNED` | Every person's step, and every decision in the bundle, is `OK` | 0 |
| `PEOPLE UNSIGNED` | Some are `MISSING`, `UNDECIDED`, `UNTRUSTED` or `EVENT_ONLY`, none failed | 0, or 1 with `--require-person-signatures` |
| `PEOPLE NOT CHECKED` | No `--people` keys were given | 0 (and `--require-person-signatures` without `--people` is a usage error, exit 2) |
| `PEOPLE FAIL` | A step or decision is `MALFORMED` or `SIGNATURE_INVALID`, a decision or effect status is `NOT_IN_RECORD` or `DUPLICATE`, an effect status contradicts its decision, or a requirement is not met | 1 |

`UNTRUSTED` is not a failure on its own, as for anchors: a signature by a key you do not
know is simply not evidence. Require signatures when you rely on them.

**Options** (`mowa-verify` and `mowa-mcp verify`): `--people <actor id>=<key>`
(repeatable) or `--people <file>`, and `--require-person-signatures`.

## 4. Confirming and rejecting effects

A person's confirm or reject of an effect (host-contract.md, section 5) is not a step. Its
signature is over the UTF-8 bytes of:

```json
{"decision":"CONFIRM","effectId":"<effect id>","transitionId":"<step that produced the effect>","type":"mowa.effect-decision/1"}
```

with `decision` either `CONFIRM` or `REJECT`. A host that holds person keys checks it
against its people file before it applies the decision, and keeps the decision.

**In the bundle** (since 0.11.0). The host lists the decisions it kept, signed or not, in
the bundle's optional `effectDecisions`:

| Field | Value |
| --- | --- |
| `sessionId`, `effectId`, `transitionId` | The effect, and the step that produced it |
| `decision` | `CONFIRM` or `REJECT` |
| `by` | Who decided, as the host recorded it (a `person:` id), or `null` |
| `at` | When, as the host recorded it |
| `personKey`, `personSig` | keyId and signature, when the decision was signed |

A verifier checks each decision as it checks a step (`OK`, `MISSING`, `UNTRUSTED`,
`MALFORMED`, `SIGNATURE_INVALID`), and also that the effect came from that step in the
record (otherwise `NOT_IN_RECORD`) and has one decision only (otherwise `DUPLICATE`).

**Effect statuses in the bundle** (since 0.12.0). When any step produced outbox effects,
the host also exports `effectStatuses`:

| Field | Value |
| --- | --- |
| `sessionId`, `effectId`, `transitionId` | The effect, and the step that produced it |
| `status` | Host-asserted outbox status (`PENDING`, `AWAIT_CONFIRMATION`, `DISPATCHED`, `FAILED_DLQ`, `REJECTED`) |
| `awaitedConfirmation` | `true` when the effect waited for a person to confirm or reject it |

With `effectStatuses`, an effect that waited for a person and is `DISPATCHED` or
`REJECTED` with no entry in `effectDecisions` is reported as `UNDECIDED` (counted as
unsigned, and a failure under `--require-person-signatures`). Under
`--require-person-signatures`, omitting an effect from `effectStatuses` when it has no
decision is also `UNDECIDED`: a host cannot hide an omitted decision by staying silent; it
would have to state a false status in the bundle, and pending/waiting statuses are printed
as host-asserted in the verifier's report. A status that contradicts its decision (for
example `CONFIRM` with `AWAIT_CONFIRMATION` or `REJECTED`) fails as `MALFORMED`.

## 5. What a signature proves, and what it does not

- It proves that whoever held the key's private half, and its passphrase, approved this
  exact event. It does not prove who that was: that depends on how the key was issued
  and kept.
- It does not prove when the step was taken. The time is in the event, which the host
  sets; an anchor binds the record to a time.
- It does not prove the facts the step was decided on were true.

## 6. In `@mowaos/mcp`

- `mowa-mcp person-key create --id <name> [--out file]` creates a key for
  `person:<name>`, encrypted under a passphrase (scrypt, then AES-256-GCM), in a file
  only its owner can read (default `~/.mowa/person-key.json`). It prints the people-file
  line.
- With a people file, `act` as a person, `confirm` and `reject` must be signed:
  `--key <file>`, and the person types the passphrase in a terminal. An agent with a shell
  can read the key file, but cannot sign without the passphrase. The host refuses a key
  that is not in its people file.
- The people file is the host's setting (since 0.11.0): `serve --people <file>` (default
  `~/.mowa/people.keys` if present) records it with the host's records, and people's
  commands use that file. They refuse `--people`: whoever runs them, an agent with a shell
  included, could otherwise name a file holding a key of its own.
- `serve` refuses to run when started by the same OS user it runs as, or when its
  database, facts file or people file (or their folders) can be changed by the launching
  user, group or others (since 0.12.0), unless given `--allow-same-user`; `serve
  --example` (synthetic data) only warns. Running `serve` as a dedicated OS user (for
  example `sudo -u mowa …`) owning private files (`0600` in a `0700`/`0755` folder) starts
  without `--allow-same-user`. The terminal check on people's commands raises
  the bar; it is not a boundary (a pseudo-terminal passes it). The boundaries are a
  separate OS user for `serve`, and a verifier's own list of keys, with
  `--require-person-signatures`, which is what makes the check independent of the host.
- Every confirm and reject is kept, signed or not, and exported in `effectDecisions`,
  alongside `effectStatuses`.

## 7. Test vectors

[vectors/person-signature.json](vectors/person-signature.json) holds a test key (its seed
is published: TEST ONLY), an event, its `eventHash`, the state it was signed in, the signed
bytes and the signature (`step`, the `/2` form), the same event's 0.10.1 signature
(`stepEventOnly`), and an effect decision.
