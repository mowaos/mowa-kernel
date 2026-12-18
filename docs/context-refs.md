# Context references

Since 0.13. A step's `ctx.contextRefs` is a map of strings the host supplies: what the
decision relied on outside the flow (kernel-spec.md, section 2.2). It is covered by
`decisionHash`, so it is part of the hash chain and of any anchor
([anchoring.md](anchoring.md)). The kernel treats every name and value as an opaque
string.

Until 0.12.0 every host chose its own names, so a verifier could check nothing in them
except the person-signature keys. This document reserves the names that start with
`mowa.` and defines their values, so verifiers can check them. Every other name belongs
to the host.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Reserved names

| Name | Value | Use |
| --- | --- | --- |
| `mowa.policy` | 64 lowercase hex: `H(policy document)` | The host policy in force for this step (section 3) |
| `mowa.facts` | `file:<sha256>` or `log:<seq>:<sha256>` | Where the step's facts came from (section 4) |
| `mowa.fact.<name>` | `src=<source>;v=<logic version>[;sig=<signature>]` | Provenance of the declared fact `<name>`, and its signature when the source is a system (section 5) |
| `mowa.trigger` | `timer:<rule>`, `auto:<rule>` or `system:<source>` | What caused a `SYSTEM` step (section 6) |
| `mowa.auth` | `token`, `link=<prefix>;by=<actor id>`, `terminal` or `signature` | How the host authenticated the actor (section 6) |
| `mowa.personKey`, `mowa.personSig` | As [person-signatures.md](person-signatures.md), section 2 | A person's signature on the step |
| `mowa.migration` | `batch=<hash>;leaf=<index>;path=<hashes joined by .>`, empty path for a batch of one. Since 0.15 (section 9) | An operator batch approving this migration step |

A name that starts with `mowa.` and is not in this table is `MALFORMED`. So is a
reserved name whose value breaks its grammar.

## 2. Values

- **ASCII only.** Every value of a reserved name is ASCII.
- **Tokens and fields.** A value is either one token (`token`, `file:<sha256>`,
  `timer:<rule>`), or fields separated by `;`, each written `key=value` and split at its
  first `=`.
- **No escaping.** `<source>`, `<logic version>`, `<rule>`, `<prefix>` and `<actor id>`
  MUST match the identifier rule (`^[A-Za-z0-9._:\-]{1,128}$`, flow-spec.md, section 2),
  so they never contain `;` or `=`.
- **Hashes** are 64 lowercase hex characters, with no algorithm prefix (hashing-spec.md,
  section 10).
- **Numbers** (`<seq>`) are decimal, with no sign and no leading zeros.
- **Signatures** are base64, standard alphabet, with padding. Their length is the length
  of the signing key's algorithm (hashing-spec.md, section 11).

## 3. The policy in force

`mowa.policy` records which host policy applied to the step: for example which
automatic rules were switched on. Its value is `H(policy)`, the SHA-256 of the policy
document's canonical JSON (hashing-spec.md, section 2). A host SHOULD put it on every
step, and MUST put it on every `SYSTEM` step.

A hash only proves which policy was in force if the verifier can see the policy:

- A host SHOULD carry each policy document in the bundle's `contextData`, keyed by its
  hash (host-contract.md, section 6.1). The verifier then checks that the document
  hashes to the value.
- Without the document, the verifier reports the policy as **named but not supplied**:
  the host asserts it, and nothing checks it.
- A host MUST keep every policy document as long as it keeps any record that names it
  (host-contract.md, section 6).

This release fixes how a policy is named, not what a policy document contains. A later
release defines a policy document format, so a verifier can check, for example, that
the rule that took a `SYSTEM` step was switched on.

## 4. Where the facts came from

`mowa.facts` says which source supplied the step's facts:

- `file:<sha256>`: a facts file, by the SHA-256 of its bytes;
- `log:<seq>:<sha256>`: an entry in a host's fact log, by its sequence number and the
  hash of that entry.

The sequence number lets a host find the entry; the hash lets a verifier check it. A
bundle MAY carry the entry, or the log up to it, in `contextData`, keyed by the full
value of `mowa.facts`.

## 5. Fact provenance and signatures

`mowa.fact.<name>` records where one declared fact came from: `src`, the source that
produced it (a person, a rule, an integration), and `v`, the version of the logic that
produced it. When the source is a system, the value SHOULD carry `sig`, a signature
over this structure, in canonical JSON:

```json
{"fact":"<name>","prevResultHash":"<resultHash of the previous step, or null>","sessionId":"<session id>","src":"<source>","status":"<status>","type":"mowa.fact-signature/1","v":"<logic version>"}
```

- `status` is the status the step was given for that fact. A signature over another
  status is `SIGNATURE_INVALID`.
- `sessionId` and `prevResultHash` bind the signature to the case and the state it was
  given in, as for person signatures. A signed fact cannot be reused for another case,
  or for a later step of the same case.
- The `type` tag keeps fact signatures apart from every other signed structure.

**Keys.** A verifier checks fact signatures only against keys it is given, never keys in
the bundle: `--systems <file>`, one `<source>=[<algorithm>:]<base64 public key>` entry
per line (hashing-spec.md, section 11.2), or `--systems <source>=<key>` (repeatable).

**Who signs matters.** The signature binds the fact to the case state, so the signer
must be told `sessionId` and `prevResultHash` when the step is taken. It is worth most
when **the source signs at its own boundary**, with a key the host never holds. If the
host holds a source's key, a host that has been taken over can sign anything with it,
and the signature proves only that the host vouched for the fact.

## 6. Triggers and authentication

**`mowa.trigger`** is required on every step whose actor type is `SYSTEM`, and names
what caused it:

- `timer:<rule>`: a timer rule that fired;
- `auto:<rule>`: an automatic rule that ran when its inputs were ready;
- `system:<source>`: an integration, by the same `<source>` as in `mowa.fact.<name>`.

`<rule>` names the rule in the host's policy (section 3), so a verifier can relate each
`SYSTEM` step to the rule that took it.

A host that keeps the reference host's checks (`@mowaos/host-browser`) can refuse a
`SYSTEM` step that names no `mowa.policy` or `mowa.trigger` before the kernel runs, with
the option `requireSystemReferences` (since 0.13.1). It was off by default in 0.13,
and is on by default since 0.14; a host opts out with `requireSystemReferences: false`.

**`mowa.auth`** records how the host authenticated the actor:

- `token`: an API token;
- `link=<prefix>;by=<actor id>`: a one-time link, by a prefix of its id, issued by the
  named actor;
- `terminal`: a local session on the host's own machine;
- `signature`: the step is signed by the actor (`mowa.personSig`).

## 7. Names from before 0.13

On draft formats (`mowa.record/1-draft.<n>`) and on bundles recorded before formats
existed, a verifier also reads the 0.10.1 names `personKey` and `personSig`. A step MAY
carry either the old pair or the new one, not both: a step that carries both is
`MALFORMED`. From `mowa.record/1` on, only the reserved names count.

## 8. What a verifier checks

For every step:

1. Every `mowa.*` name is in section 1, and its value follows its grammar. If not:
   `MALFORMED`.
2. A `SYSTEM` step carries `mowa.policy` and `mowa.trigger`. If not, it is flagged; under
   `--require-references` (since 0.13.1) it fails.
3. A `mowa.policy` whose document is in `contextData` hashes to the value, else
   `MALFORMED`. One without its document is listed as named but not supplied.
4. Each `mowa.fact.<name>` names a fact the step was given. If it carries `sig`, and the
   verifier has a key for `src`, the signature verifies, else `SIGNATURE_INVALID`. A
   signature by a source the verifier has no key for is `UNTRUSTED`: not a failure, and
   not evidence.

The report summarises `SYSTEM` steps by trigger and rule, and lists policies named but
not supplied. Under `--require-fact-signatures`, every fact whose source has a key in
`--systems` must carry a valid signature, or the verdict fails.

## 9. Migration batches (since 0.15)

**Draft** ([migration.md](migration.md), section 4.4). On a migration step
approved by an operator, `mowa.migration` names the batch and proves the case is in it:

```
mowa.migration = batch=<H(batch)>;leaf=<index>;path=<hash>.<hash>…
```

- `batch` is the key of the batch in the bundle's `migrationBatches`.
- `leaf` is the case's leaf index, decimal (section 2).
- `path` is the inclusion path from that leaf to the root (RFC 9162, section 2.1.3.1), each
  64 lowercase hex, joined by `.`. For a batch of one it is empty: `path=`.

All three fields are required, in this order. A path holds at most 64 hashes. A step
carries `mowa.migration` or a person's signature, never both (`MALFORMED`), and only a
migration step carries it. Verifiers before 0.15 treat `mowa.migration` as `MALFORMED` on
any step.
