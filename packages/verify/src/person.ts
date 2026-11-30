/**
 * Person signatures (docs/person-signatures.md): a person signs the step they take with
 * an Ed25519 key, and the host carries the signature in the step's `contextRefs`. The
 * verifier checks it against keys it trusts for that person, never keys from the bundle.
 * Without them, the record says who acted only as the host recorded it.
 */
import { publicKeyProblem, toHex, verifyEd25519 } from "./anchor.js";
import { canon, sha256Hex, withEventDefaults } from "./spec-hash.js";

export const PERSON_SIGNATURE_TYPE = "mowa.person-signature/1";
export const EFFECT_DECISION_TYPE = "mowa.effect-decision/1";
/** The `contextRefs` keys that carry a step's signature. */
export const PERSON_KEY_REF = "personKey";
export const PERSON_SIG_REF = "personSig";
/** Actor ids that name a person; the steps they take are the ones that can be signed. */
export const PERSON_ID_PREFIX = "person:";

const utf8 = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;

/** A key the verifier trusts for one person. Never taken from the bundle. */
export interface PersonKey {
  /** The actor id the key belongs to, such as `person:alice`. */
  actorId: string;
  /** Raw 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
  /** Lowercase hex SHA-256 of `publicKey`. */
  keyId: string;
}

function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

/**
 * Trust `publicKey` (base64, raw 32 bytes) for the person `actorId`. Throws for ids that
 * do not name a person and for keys that must never be trusted.
 */
export async function personKey(actorId: string, publicKey: string): Promise<PersonKey> {
  if (!actorId.startsWith(PERSON_ID_PREFIX) || actorId.length === PERSON_ID_PREFIX.length) {
    throw new Error(`A person key needs the person's actor id (${PERSON_ID_PREFIX}<name>), got '${actorId}'.`);
  }
  const raw = fromBase64(publicKey);
  if (!raw || raw.length !== 32) throw new Error(`The key for '${actorId}' is not a base64 32-byte Ed25519 key.`);
  const problem = publicKeyProblem(raw);
  if (problem) throw new Error(`Refusing to trust the key for '${actorId}': ${problem}.`);
  return { actorId, publicKey: raw, keyId: toHex(await sha256(raw)) };
}

/** The bytes a person signs to take a step: names the event by its `eventHash`. */
export function personSignatureMessage(event: Record<string, unknown>): Uint8Array {
  return utf8.encode(canon({ type: PERSON_SIGNATURE_TYPE, eventHash: sha256Hex(withEventDefaults(event)) }));
}

/**
 * The bytes a person signs to confirm or reject an effect. `transitionId` is the step
 * that decided the effect. Hosts check this signature; the bundle does not carry it.
 */
export function effectDecisionMessage(effectId: string, decision: "CONFIRM" | "REJECT", transitionId: string): Uint8Array {
  return utf8.encode(canon({ type: EFFECT_DECISION_TYPE, effectId, decision, transitionId }));
}

/** True if `signature` (base64) is `key`'s valid, strict Ed25519 signature of `message`. */
export async function checkPersonSignature(key: PersonKey, message: Uint8Array, signature: string): Promise<boolean> {
  const sig = fromBase64(signature);
  return sig !== null && verifyEd25519(key.publicKey, message, sig);
}

export type PersonVerdict = "SIGNED" | "UNSIGNED" | "NOT_CHECKED" | "SIGNATURE_FAIL";

export interface PersonStepResult {
  sessionId: string;
  version: number | null;
  actorId: string;
  /**
   * "OK" (signed by a key trusted for this actor), "MISSING" (no signature), "UNTRUSTED"
   * (signed, but by no key trusted for this actor), "MALFORMED" or "SIGNATURE_INVALID".
   */
  result: "OK" | "MISSING" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID";
  keyId?: string;
}

export interface PersonOptions {
  /** Keys to trust, each for one person. Nothing else is trusted. */
  people?: PersonKey[];
  /** Fail unless every step by a person is signed by a key trusted for them. */
  requirePersonSignatures?: boolean;
}

export interface PersonReport {
  verdict: PersonVerdict;
  /** Why the verdict is NOT_CHECKED, UNSIGNED or SIGNATURE_FAIL, in words. */
  reason?: string;
  required: boolean;
  /** True when no signature failed and the requirement (if any) is met. */
  ok: boolean;
  /** Steps taken by a person (actor id `person:…`), and steps carrying a signature. */
  steps: PersonStepResult[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The person-signature verdict of a bundle, kept apart from integrity and anchoring. */
export async function evaluatePeople(bundle: Record<string, unknown>, options: PersonOptions = {}): Promise<PersonReport> {
  const people = options.people ?? [];
  const required = options.requirePersonSignatures ?? false;
  const steps: PersonStepResult[] = [];

  for (const s of Array.isArray(bundle.sessions) ? bundle.sessions : []) {
    if (!isObject(s) || typeof s.sessionId !== "string") continue;
    for (const step of Array.isArray(s.steps) ? s.steps : []) {
      if (!isObject(step) || !isObject(step.event)) continue;
      const event = step.event;
      const actor = isObject(event.actor) ? event.actor : {};
      const actorId = typeof actor.id === "string" ? actor.id : "";
      const refs = isObject(step.ctx) && isObject(step.ctx.contextRefs) ? step.ctx.contextRefs : {};
      const keyId = refs[PERSON_KEY_REF];
      const sig = refs[PERSON_SIG_REF];
      const signed = keyId !== undefined || sig !== undefined;
      if (!signed && !actorId.startsWith(PERSON_ID_PREFIX)) continue;
      const commit = isObject(step.commit) && isObject(step.commit.newSession) ? step.commit.newSession : {};
      const version = typeof commit.version === "number" ? commit.version : null;
      const at = { sessionId: s.sessionId, version, actorId };
      if (!signed) {
        steps.push({ ...at, result: "MISSING" });
      } else if (typeof keyId !== "string" || !HEX64.test(keyId) || typeof sig !== "string") {
        steps.push({ ...at, result: "MALFORMED" });
      } else {
        const key = people.find((k) => k.keyId === keyId && k.actorId === actorId);
        if (!key) steps.push({ ...at, result: "UNTRUSTED", keyId });
        else {
          const ok = await checkPersonSignature(key, personSignatureMessage(event), sig);
          steps.push({ ...at, result: ok ? "OK" : "SIGNATURE_INVALID", keyId });
        }
      }
    }
  }

  const bad = steps.filter((r) => r.result === "MALFORMED" || r.result === "SIGNATURE_INVALID");
  const unsigned = steps.filter((r) => r.result === "MISSING" || r.result === "UNTRUSTED");
  if (bad.length > 0) {
    return { verdict: "SIGNATURE_FAIL", reason: `${bad.length} person signature(s) do not verify.`, required, ok: false, steps };
  }
  if (people.length === 0) {
    const reason = "no person keys given (--people), so who acted is as the host recorded it.";
    return { verdict: "NOT_CHECKED", reason, required, ok: !required, steps };
  }
  if (unsigned.length > 0) {
    const reason = `${unsigned.length} step(s) by people not signed by a key trusted for them.`;
    return { verdict: required ? "SIGNATURE_FAIL" : "UNSIGNED", reason, required, ok: !required, steps };
  }
  return { verdict: "SIGNED", required, ok: true, steps };
}
