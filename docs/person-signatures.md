# Person signatures

Since 0.10.1. A person signs the steps they take with their own Ed25519 key, and a
verifier checks those signatures against keys it trusts for that person.

The kernel records who acted as the host reports it (`event.actor`). Without signatures,
anyone who can write the host's store, or run the host's commands as its OS user, can
record a step "by" a person who never took it. A signature made with a key that only the
person can use closes that gap for the steps they sign.

Nothing in the kernel changes. The signature travels in the step's `contextRefs`, which
are already part of `decisionHash` and so of the hash chain and of any anchor
([anchoring.md](anchoring.md)). A signature cannot be moved to another step, or removed,
without breaking the record.

## 1. Keys

- **Algorithm.** Ed25519 (RFC 8032). The public key is its raw 32 bytes, written in
  base64 (standard alphabet, with padding).
- **keyId.** The lowercase hex SHA-256 of the raw public key, as for anchor keys.
- **Who a key is for.** Each trusted key is bound to one actor id that names a person:
  `person:<name>`. A key trusted for `person:alice` says nothing about `person:bob`.
- **The people file.** One `<actor id>=<base64 public key>` entry per line. Blank lines
  and lines starting with `#` are skipped. The actor id ends at the first `=`.

  ```
  # who may sign on this host
  person:alice=<base64 public key>
  ```

Verifiers trust only the keys they are given (`--people`), never a key carried in a
bundle. Small-order and non-canonical keys are refused, as for anchors.

## 2. Signing a step

The person signs the UTF-8 bytes of this canonical JSON ([hashing-spec.md](hashing-spec.md)):

```json
{"eventHash":"<eventHash of the step's event>","type":"mowa.person-signature/1"}
```

`eventHash` is the step's event hash (hashing-spec.md), so the signature covers the event
type, the case, the actor, the time, the idempotency key and the payload. The host
computes it before calling the kernel, and puts two entries in the step's
`ctx.contextRefs`:

| Key | Value |
| --- | --- |
| `personKey` | The signing key's keyId |
| `personSig` | The Ed25519 signature, base64 (64 bytes) |

Steps by agents (actor type `AI`) are never signed with a person's key.

## 3. What a verifier checks

For each step whose actor id starts with `person:`, and for any step that carries
`personKey` or `personSig`:

| Result | Meaning |
| --- | --- |
| `OK` | Signed by a key trusted for this step's actor id, and the signature verifies (strict: canonical `S < L`, `R` not of small order) |
| `MISSING` | A person's step with no signature |
| `UNTRUSTED` | Signed, but by no key trusted for this actor id |
| `MALFORMED` | `personKey` is not 64 lowercase hex characters, or `personSig` is missing |
| `SIGNATURE_INVALID` | A trusted key, but the signature does not verify |

The verdict, reported apart from integrity and anchoring:

| Verdict | When | Exit code |
| --- | --- | --- |
| `PEOPLE SIGNED` | Every person's step is `OK` | 0 |
| `PEOPLE UNSIGNED` | Some are `MISSING` or `UNTRUSTED`, none failed | 0, or 1 with `--require-person-signatures` |
| `PEOPLE NOT CHECKED` | No `--people` keys were given | 0 (and `--require-person-signatures` without `--people` is a usage error, exit 2) |
| `PEOPLE FAIL` | A step is `MALFORMED` or `SIGNATURE_INVALID`, or a requirement is not met | 1 |

`UNTRUSTED` is not a failure on its own, as for anchors: a signature by a key you do not
know is simply not evidence. Require signatures when you rely on them.

**Options** (`mowa-verify` and `mowa-mcp verify`): `--people <actor id>=<key>`
(repeatable) or `--people <file>`, and `--require-person-signatures`.

## 4. Confirming and rejecting effects

A person's confirm or reject of an effect (host-contract.md, section 5) is not a step, so
the bundle does not carry it. A host that holds person keys SHOULD still require it to be
signed, over the UTF-8 bytes of:

```json
{"decision":"CONFIRM","effectId":"<effect id>","transitionId":"<step that decided the effect>","type":"mowa.effect-decision/1"}
```

with `decision` either `CONFIRM` or `REJECT`. The host checks the signature against its
people file before it applies the decision, and keeps it with the effect.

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
- With a people file (`--people`, default `~/.mowa/people.keys` if present), `act` as a
  person, `confirm` and `reject` must be signed: `--key <file>`, and the person types the
  passphrase in a terminal. An agent with a shell can read the key file, but cannot sign
  without the passphrase. The host refuses a key that is not in its people file.
- Keep the people file where the agent cannot write it: an agent that can add its own key
  to the host's list can sign as that person on that host. A verifier's own list is what
  makes the check independent of the host.

## 7. Test vectors

[vectors/person-signature.json](vectors/person-signature.json) holds a test key (its seed
is published: TEST ONLY), an event, its `eventHash`, the signed bytes and the signature,
and the same for an effect decision.
