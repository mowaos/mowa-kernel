/**
 * Migration approvals (docs/migration.md, sections 4.3–4.5; since 0.15): every migration
 * step carries one approval, a person's signature for that case or an operator's signed
 * batch of cases. The kernel never checks an approval; the verifier does, against keys it
 * trusts (`--people`, `--operators`), never keys from the bundle.
 */
import { fromHex, inclusionPath, leafHash, toHex, treeRoot, verifyInclusion } from "./anchor.js";
import { isIdentifier, MIGRATION_REF, parseMigrationRef } from "./context-refs.js";
import { checkSignature, readKey, type KeyMaterial } from "./keys.js";
import {
  OLD_PERSON_KEY_REF,
  OLD_PERSON_SIG_REF,
  PERSON_ID_PREFIX,
  PERSON_KEY_REF,
  PERSON_SIG_REF,
  type PersonKey,
} from "./person.js";
import { canon, migrationLeafContent, migrationSignatureContent, sha256Hex } from "./spec-hash.js";

export const MIGRATION_SIGNATURE_TYPE = "mowa.migration-signature/1";
export const MIGRATION_BATCH_TYPE = "mowa.migration-batch/1";
/** A tool SHOULD warn above this many cases in one batch (migration.md, section 4.6). */
export const LARGE_BATCH = 10_000;

const utf8 = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;
const BASE64 = /^(?=.)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BATCH_FIELDS = new Set(["type", "operatorId", "mappingHash", "fromFormat", "toFormat", "root", "size", "notAfter"]);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A key the verifier trusts for one operator (`--operators`). Never taken from the bundle. */
export interface OperatorKey extends KeyMaterial {
  /** The operator, as a batch's `operatorId` names it. */
  operatorId: string;
}

/** Trust `publicKey` (`[<algorithm>:]<base64>`) for the operator `operatorId`. */
export async function operatorKey(operatorId: string, publicKey: string): Promise<OperatorKey> {
  if (!isIdentifier(operatorId)) throw new Error(`An operator key needs an operator id that matches the identifier rule, got '${operatorId}'.`);
  return { operatorId, ...(await readKey(operatorId, publicKey)) };
}

/** An operator batch: what the operator signs (migration.md, section 4.4). */
export interface MigrationBatch {
  type: typeof MIGRATION_BATCH_TYPE;
  operatorId: string;
  mappingHash: string;
  fromFormat: string;
  toFormat: string;
  root: string;
  size: number;
  notAfter?: number;
}

/** The bytes a person signs to approve one migration (migration.md, section 4.3). */
export function migrationSignatureMessage(m: {
  event: Record<string, unknown>;
  mappingHash: string;
  sessionId: string;
  prevResultHash: string | null;
}): Uint8Array {
  return utf8.encode(canon(migrationSignatureContent(m)));
}

/** The bytes an operator signs: the batch's canonical JSON. */
export function migrationBatchMessage(batch: MigrationBatch): Uint8Array {
  return utf8.encode(canon(batch));
}

/** The bytes of one batch leaf: a case, at the result hash of its latest step. */
export function migrationLeafBytes(sessionId: string, prevResultHash: string): Uint8Array {
  return utf8.encode(canon(migrationLeafContent(sessionId, prevResultHash)));
}

/** One case for a batch: the session, at the result hash of its latest step. */
export interface BatchCase {
  sessionId: string;
  prevResultHash: string;
}

/** An unsigned batch, ready for the operator to sign `message`. */
export interface BuiltBatch {
  batch: MigrationBatch;
  /** `H(batch)`: its key in a bundle's `migrationBatches`. */
  hash: string;
  /** The bytes the operator signs. */
  message: Uint8Array;
  /** Each case's `mowa.migration` value, by session id. */
  refs: Record<string, string>;
}

/**
 * Build an operator batch over `cases` (migration.md, section 4.4), in the order given,
 * for the operator to sign. Throws on an empty or duplicated case list, or a malformed batch.
 */
export async function buildMigrationBatch(
  cases: BatchCase[],
  params: { operatorId: string; mappingHash: string; fromFormat: string; toFormat: string; notAfter?: number }
): Promise<BuiltBatch> {
  if (cases.length === 0) throw new Error("A migration batch needs at least one case.");
  const ids = new Set(cases.map((c) => c.sessionId));
  if (ids.size !== cases.length) throw new Error("A migration batch lists each case once.");
  for (const c of cases) {
    if (!HEX64.test(c.prevResultHash)) throw new Error(`Case '${c.sessionId}': prevResultHash must be 64 lowercase hex.`);
  }
  const leaves = cases.map((c) => migrationLeafBytes(c.sessionId, c.prevResultHash));
  const batch: MigrationBatch = {
    type: MIGRATION_BATCH_TYPE,
    operatorId: params.operatorId,
    mappingHash: params.mappingHash,
    fromFormat: params.fromFormat,
    toFormat: params.toFormat,
    root: toHex(await treeRoot(leaves)),
    size: cases.length,
    ...(params.notAfter === undefined ? {} : { notAfter: params.notAfter }),
  };
  const problem = batchProblem(batch);
  if (problem) throw new Error(`Not a valid batch: ${problem}.`);
  const hash = sha256Hex(batch);
  const refs: Record<string, string> = {};
  for (const [i, c] of cases.entries()) {
    refs[c.sessionId] = `batch=${hash};leaf=${i};path=${(await inclusionPath(i, leaves)).map(toHex).join(".")}`;
  }
  return { batch, hash, message: migrationBatchMessage(batch), refs };
}

/** Why `x` is not a well-formed batch, or null. Unknown fields are refused: the signature would cover them. */
export function batchProblem(x: unknown): string | null {
  if (!isObject(x)) return "the batch is not an object";
  const extra = Object.keys(x).filter((k) => !BATCH_FIELDS.has(k));
  if (extra.length) return `unknown batch field(s): ${extra.join(", ")}`;
  if (x.type !== MIGRATION_BATCH_TYPE) return `type must be ${MIGRATION_BATCH_TYPE}`;
  if (!isIdentifier(x.operatorId)) return "operatorId breaks the identifier rule";
  if (typeof x.mappingHash !== "string" || !HEX64.test(x.mappingHash)) return "mappingHash must be 64 lowercase hex";
  if (typeof x.root !== "string" || !HEX64.test(x.root)) return "root must be 64 lowercase hex";
  if (typeof x.fromFormat !== "string" || typeof x.toFormat !== "string") return "fromFormat and toFormat must be strings";
  if (!Number.isSafeInteger(x.size) || (x.size as number) < 1) return "size must be a whole number of at least 1";
  if (x.notAfter !== undefined && !Number.isSafeInteger(x.notAfter)) return "notAfter must be a whole number of epoch milliseconds";
  return null;
}

export interface MigrationOptions {
  /** Keys to trust, each for one operator. Nothing else is trusted. */
  operators?: OperatorKey[];
  /** Keys to trust for people, as for person signatures (`--people`). */
  people?: PersonKey[];
  /** Fail unless every migration step has a valid approval by a trusted key. */
  requireMigrationApproval?: boolean;
}

export interface MigrationStepResult {
  sessionId: string;
  version: number | null;
  actorId: string;
  /** How the step claims to be approved: by a person, by an operator batch, or not at all. */
  approval: "person" | "batch" | "none";
  /**
   * "OK" (approved by a trusted key), "MISSING" (no approval), "UNTRUSTED" (approved, but
   * the verifier has no key for the signer: not evidence), "EXPIRED" (the batch's
   * `notAfter` is before the step's decision time), "NOT_COVERED" (the batch does not
   * cover this step: another actor, mapping, format or case), "MALFORMED" or
   * "SIGNATURE_INVALID".
   */
  result: "OK" | "MISSING" | "UNTRUSTED" | "EXPIRED" | "NOT_COVERED" | "MALFORMED" | "SIGNATURE_INVALID";
  /** The batch's hash, for a batch approval. */
  batch?: string;
  keyId?: string;
  /** Why, in words, when the result is not OK. */
  reason?: string;
}

export interface MigrationBatchResult {
  /** `H(batch)`: its key in the bundle's `migrationBatches`. */
  hash: string;
  operatorId: string | null;
  keyId: string | null;
  /** How many cases the operator approved, of which `cases` are in this bundle. */
  size: number | null;
  mappingHash: string | null;
  notAfter: number | null;
  /** "OK", "UNTRUSTED" (no key for the operator), "MALFORMED" or "SIGNATURE_INVALID". */
  result: "OK" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID";
  /** The sessions in this bundle whose migration names the batch. */
  cases: string[];
  reason?: string;
}

export type MigrationVerdict = "NONE" | "APPROVED" | "UNAPPROVED" | "FAIL";

export interface MigrationReport {
  /**
   * NONE: no migration step. APPROVED: every migration step has a valid approval by a
   * trusted key. UNAPPROVED: some step has none, or none the verifier can check (FAIL under
   * `requireMigrationApproval`). FAIL: an approval is malformed, does not verify, or claims
   * a batch that does not cover the step.
   */
  verdict: MigrationVerdict;
  ok: boolean;
  required: boolean;
  reason?: string;
  steps: MigrationStepResult[];
  batches: MigrationBatchResult[];
  /** Batches over 10,000 cases (migration.md, section 4.6): allowed, worth a warning. */
  largeBatches: string[];
}

/** The migration-approval verdict of a bundle, kept apart from integrity. */
export async function evaluateMigrations(bundle: Record<string, unknown>, options: MigrationOptions = {}): Promise<MigrationReport> {
  const operators = options.operators ?? [];
  const people = options.people ?? [];
  const required = options.requireMigrationApproval ?? false;
  const stored = isObject(bundle.migrationBatches) ? bundle.migrationBatches : {};
  const steps: MigrationStepResult[] = [];
  const batches = new Map<string, MigrationBatchResult & { parsed: MigrationBatch | null }>();

  /** The batch under `hash`, checked once: shape, key, signature. */
  const batchFor = async (hash: string) => {
    const seen = batches.get(hash);
    if (seen) return seen;
    const entry = stored[hash];
    const base = { hash, operatorId: null, keyId: null, size: null, mappingHash: null, notAfter: null, cases: [] as string[], parsed: null };
    let out: MigrationBatchResult & { parsed: MigrationBatch | null };
    if (!isObject(entry)) {
      out = { ...base, result: "MALFORMED", reason: "the bundle's migrationBatches has no such batch" };
    } else {
      const problem = batchProblem(entry.batch);
      if (problem) {
        out = { ...base, result: "MALFORMED", reason: problem };
      } else {
        const batch = entry.batch as unknown as MigrationBatch;
        const info = {
          ...base,
          operatorId: batch.operatorId,
          size: batch.size,
          mappingHash: batch.mappingHash,
          notAfter: batch.notAfter ?? null,
          keyId: typeof entry.keyId === "string" ? entry.keyId : null,
          parsed: batch,
        };
        if (sha256Hex(batch) !== hash) {
          out = { ...info, result: "MALFORMED", reason: `the batch hashes to ${sha256Hex(batch)}, not to its key` };
        } else if (typeof entry.keyId !== "string" || !HEX64.test(entry.keyId) || typeof entry.sig !== "string" || !BASE64.test(entry.sig)) {
          out = { ...info, result: "MALFORMED", reason: "keyId must be 64 lowercase hex and sig base64" };
        } else {
          const key = operators.find((k) => k.operatorId === batch.operatorId && k.keyId === entry.keyId);
          if (!key) {
            out = { ...info, result: "UNTRUSTED", reason: `no key trusted for operator '${batch.operatorId}' (--operators)` };
          } else {
            const checked = await checkSignature(key, migrationBatchMessage(batch), entry.sig);
            out =
              checked === "VALID"
                ? { ...info, result: "OK" }
                : checked === "WRONG_LENGTH"
                  ? { ...info, result: "MALFORMED", reason: "the signature has the wrong length for the key's algorithm" }
                  : { ...info, result: "SIGNATURE_INVALID", reason: `the signature by '${batch.operatorId}' does not verify` };
          }
        }
      }
    }
    batches.set(hash, out);
    return out;
  };

  for (const s of Array.isArray(bundle.sessions) ? bundle.sessions : []) {
    if (!isObject(s) || typeof s.sessionId !== "string") continue;
    const sessionId = s.sessionId;
    let prevResultHash: string | null = null;
    let prevFormat: unknown;
    for (const step of Array.isArray(s.steps) ? s.steps : []) {
      if (!isObject(step)) continue;
      const commit = isObject(step.commit) ? step.commit : {};
      const audit = isObject(commit.audit) ? commit.audit : {};
      const session = isObject(commit.newSession) ? commit.newSession : {};
      const refs = isObject(step.ctx) && isObject(step.ctx.contextRefs) ? step.ctx.contextRefs : {};
      const event = isObject(step.event) ? step.event : {};
      const actor = isObject(event.actor) ? event.actor : {};
      const actorId = typeof actor.id === "string" ? actor.id : "";
      const at = { sessionId, version: typeof session.version === "number" ? session.version : null, actorId };
      const statePrev = prevResultHash;
      const formatPrev = prevFormat;
      prevResultHash = typeof audit.resultHash === "string" ? audit.resultHash : prevResultHash;
      prevFormat = audit.format;

      const isMigration = typeof audit.fromFlowHash === "string";
      const hasBatch = refs[MIGRATION_REF] !== undefined;
      if (!isMigration) {
        if (hasBatch) steps.push({ ...at, approval: "batch", result: "MALFORMED", reason: "mowa.migration on a step that is not a migration" });
        continue;
      }
      const hasPerson = refs[PERSON_KEY_REF] !== undefined || refs[PERSON_SIG_REF] !== undefined;
      const hasOld = refs[OLD_PERSON_KEY_REF] !== undefined || refs[OLD_PERSON_SIG_REF] !== undefined;
      const mappingHash = typeof audit.mappingHash === "string" ? audit.mappingHash : "";

      if (hasOld) {
        steps.push({ ...at, approval: "person", result: "MALFORMED", reason: "a migration is signed with mowa.personKey and mowa.personSig, not the names from before 0.13" });
        continue;
      }
      if (hasBatch && hasPerson) {
        steps.push({ ...at, approval: "batch", result: "MALFORMED", reason: "both a person's signature and an operator batch" });
        continue;
      }
      if (!hasBatch && !hasPerson) {
        steps.push({ ...at, approval: "none", result: "MISSING", reason: "no approval" });
        continue;
      }

      if (hasPerson) {
        const keyId = refs[PERSON_KEY_REF];
        const sig = refs[PERSON_SIG_REF];
        if (typeof keyId !== "string" || !HEX64.test(keyId) || typeof sig !== "string" || !BASE64.test(sig)) {
          steps.push({ ...at, approval: "person", result: "MALFORMED", reason: "mowa.personKey must be 64 lowercase hex and mowa.personSig base64" });
          continue;
        }
        if (!actorId.startsWith(PERSON_ID_PREFIX)) {
          steps.push({ ...at, approval: "person", keyId, result: "NOT_COVERED", reason: `a person's signature on a step by '${actorId}', which is not a person` });
          continue;
        }
        const key = people.find((k) => k.keyId === keyId && k.actorId === actorId);
        if (!key) {
          steps.push({ ...at, approval: "person", keyId, result: "UNTRUSTED", reason: `no key trusted for '${actorId}' (--people)` });
          continue;
        }
        const message = migrationSignatureMessage({ event, mappingHash, sessionId, prevResultHash: statePrev });
        const checked = await checkSignature(key, message, sig);
        steps.push(
          checked === "VALID"
            ? { ...at, approval: "person", keyId, result: "OK" }
            : checked === "WRONG_LENGTH"
              ? { ...at, approval: "person", keyId, result: "MALFORMED", reason: "the signature has the wrong length for the key's algorithm" }
              : { ...at, approval: "person", keyId, result: "SIGNATURE_INVALID", reason: `the signature by '${actorId}' over ${MIGRATION_SIGNATURE_TYPE} does not verify` }
        );
        continue;
      }

      // An operator batch: does it cover this step, then is it signed by a trusted key.
      const ref = typeof refs[MIGRATION_REF] === "string" ? parseMigrationRef(refs[MIGRATION_REF] as string) : null;
      if (!ref) {
        steps.push({ ...at, approval: "batch", result: "MALFORMED", reason: "mowa.migration breaks its grammar (context-refs.md, section 9)" });
        continue;
      }
      const b = await batchFor(ref.batch);
      const atBatch = { ...at, approval: "batch" as const, batch: ref.batch, ...(b.keyId ? { keyId: b.keyId } : {}) };
      if (!b.cases.includes(sessionId)) b.cases.push(sessionId);
      if (!b.parsed || b.result === "MALFORMED") {
        steps.push({ ...atBatch, result: "MALFORMED", reason: `batch ${ref.batch.slice(0, 12)}…: ${b.reason ?? "malformed"}` });
        continue;
      }
      const batch = b.parsed;
      const notCovered = (reason: string) => steps.push({ ...atBatch, result: "NOT_COVERED", reason });
      if (actorId !== batch.operatorId) {
        notCovered(`the step's actor '${actorId}' is not the batch's operator '${batch.operatorId}'`);
        continue;
      }
      if (batch.mappingHash !== mappingHash) {
        notCovered("the batch approves another mapping");
        continue;
      }
      if (batch.fromFormat !== formatPrev || batch.toFormat !== audit.format) {
        notCovered(`the batch moves cases from ${batch.fromFormat} to ${batch.toFormat}, this step from ${String(formatPrev)} to ${String(audit.format)}`);
        continue;
      }
      const included =
        statePrev !== null &&
        ref.leaf < batch.size &&
        (await verifyInclusion(ref.leaf, batch.size, await leafHash(migrationLeafBytes(sessionId, statePrev)), ref.path.map(fromHex), fromHex(batch.root)));
      if (!included) {
        notCovered("the case, at the state it migrated from, is not the batch's leaf at that index");
        continue;
      }
      if (batch.notAfter !== undefined && typeof audit.timestamp === "number" && audit.timestamp > batch.notAfter) {
        steps.push({ ...atBatch, result: "EXPIRED", reason: `decided at ${audit.timestamp}, after the batch's notAfter ${batch.notAfter}` });
        continue;
      }
      if (b.result === "OK") steps.push({ ...atBatch, result: "OK" });
      else steps.push({ ...atBatch, result: b.result, reason: b.reason });
    }
  }

  const batchList: MigrationBatchResult[] = [...batches.values()].map(({ parsed: _, ...rest }) => rest);
  const largeBatches = batchList.filter((b) => (b.size ?? 0) > LARGE_BATCH).map((b) => b.hash);
  const base = { required, steps, batches: batchList, largeBatches };
  if (steps.length === 0) return { verdict: "NONE", ok: true, ...base };
  const bad = steps.filter((r) => r.result === "MALFORMED" || r.result === "SIGNATURE_INVALID" || r.result === "NOT_COVERED");
  if (bad.length > 0) {
    return { verdict: "FAIL", ok: false, reason: `${bad.length} migration step(s) with an approval that is malformed, does not verify, or does not cover the step.`, ...base };
  }
  const unapproved = steps.filter((r) => r.result !== "OK");
  if (unapproved.length > 0) {
    const n = (r: MigrationStepResult["result"]) => unapproved.filter((x) => x.result === r).length;
    const parts = [
      n("MISSING") ? `${n("MISSING")} without an approval` : "",
      n("UNTRUSTED") ? `${n("UNTRUSTED")} approved by a key the verifier was not given (--operators, --people)` : "",
      n("EXPIRED") ? `${n("EXPIRED")} after their batch's notAfter` : "",
    ].filter(Boolean);
    const reason = `${unapproved.length} migration step(s) not approved by a trusted key: ${parts.join(", ")}.`;
    return { verdict: required ? "FAIL" : "UNAPPROVED", ok: !required, reason, ...base };
  }
  return { verdict: "APPROVED", ok: true, ...base };
}
