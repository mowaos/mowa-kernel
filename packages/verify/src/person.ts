/**
 * Person signatures (docs/person-signatures.md): a person signs the step they take with
 * an Ed25519 key, and the host carries the signature in the step's `contextRefs`. The
 * verifier checks it against keys it trusts for that person, never keys from the bundle.
 * Without them, the record says who acted only as the host recorded it.
 */
import { publicKeyProblem, toHex, verifyEd25519 } from "./anchor.js";
import { canon, sha256Hex, withEventDefaults } from "./spec-hash.js";

/**
 * Since 0.11.0 a person signs the event *and* the case state they saw (the session and its
 * previous result hash), so a host cannot record the signed step later, in another state.
 * `/1` signed the event alone; verifiers still check it, as EVENT_ONLY, which a requirement
 * does not accept.
 */
export const PERSON_SIGNATURE_TYPE = "mowa.person-signature/2";
export const PERSON_SIGNATURE_TYPE_V1 = "mowa.person-signature/1";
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

/** The case state a person saw when signing: the session, and the result hash of its latest step (null before the first). */
export interface SignedState {
  sessionId: string;
  prevResultHash: string | null;
}

/**
 * The bytes a person signs to take a step: the event (by its `eventHash`), the session,
 * and the result hash of the step before it, the `expect` they acted on. Without `state`,
 * the 0.10.1 form (`/1`), which names the event alone: kept so old records still verify.
 */
export function personSignatureMessage(event: Record<string, unknown>, state?: SignedState): Uint8Array {
  const eventHash = sha256Hex(withEventDefaults(event));
  if (!state) return utf8.encode(canon({ type: PERSON_SIGNATURE_TYPE_V1, eventHash }));
  return utf8.encode(canon({ type: PERSON_SIGNATURE_TYPE, eventHash, sessionId: state.sessionId, prevResultHash: state.prevResultHash }));
}

/**
 * The bytes a person signs to confirm or reject an effect. `transitionId` is the step
 * that produced the effect. Since 0.11.0 the bundle carries the decision and its
 * signature (`effectDecisions`), so a verifier checks it too.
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

/** One person's confirm or reject of an effect, as a bundle carries it (since 0.11.0). */
export interface BundleEffectDecision {
  sessionId: string;
  effectId: string;
  /** The step that produced the effect. */
  transitionId: string;
  decision: "CONFIRM" | "REJECT";
  /** Who decided, as the host recorded it (a `person:` id), or null if the host did not know. */
  by: string | null;
  at: number;
  /** keyId and base64 signature of effectDecisionMessage, when the decision was signed. */
  personKey?: string;
  personSig?: string;
}

/** A decision's check: as for steps, plus NOT_IN_RECORD (no such effect from that step) and DUPLICATE (two decisions for one effect). */
export interface PersonDecisionResult {
  sessionId: string;
  effectId: string;
  decision: string;
  actorId: string | null;
  result: "OK" | "MISSING" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID" | "NOT_IN_RECORD" | "DUPLICATE";
  keyId?: string;
}

export interface PersonStepResult {
  sessionId: string;
  version: number | null;
  actorId: string;
  /**
   * "OK" (signed by a key trusted for this actor, over the event and the state it was
   * taken in), "EVENT_ONLY" (a valid 0.10.1 signature, over the event alone), "MISSING"
   * (no signature), "UNTRUSTED" (signed, but by no key trusted for this actor),
   * "MALFORMED" or "SIGNATURE_INVALID".
   */
  result: "OK" | "EVENT_ONLY" | "MISSING" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID";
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
  /** The confirm and reject decisions the bundle carries (since 0.11.0). */
  decisions: PersonDecisionResult[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The person-signature verdict of a bundle, kept apart from integrity and anchoring. */
export async function evaluatePeople(bundle: Record<string, unknown>, options: PersonOptions = {}): Promise<PersonReport> {
  const people = options.people ?? [];
  const required = options.requirePersonSignatures ?? false;
  const steps: PersonStepResult[] = [];
  /** sessionId → transitionId → the effect ids that step produced. */
  const produced = new Map<string, Map<string, Set<string>>>();

  /** Checks one signature: the key must be trusted for this actor; then `messages` in order (the first that verifies wins). */
  const check = async (actorId: string, keyId: unknown, sig: unknown, messages: Uint8Array[]): Promise<{ result: "OK" | "EVENT_ONLY" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID"; keyId?: string }> => {
    if (typeof keyId !== "string" || !HEX64.test(keyId) || typeof sig !== "string") return { result: "MALFORMED" };
    const key = people.find((k) => k.keyId === keyId && k.actorId === actorId);
    if (!key) return { result: "UNTRUSTED", keyId };
    for (const [i, message] of messages.entries()) {
      if (await checkPersonSignature(key, message, sig)) return { result: i === 0 ? "OK" : "EVENT_ONLY", keyId };
    }
    return { result: "SIGNATURE_INVALID", keyId };
  };

  for (const s of Array.isArray(bundle.sessions) ? bundle.sessions : []) {
    if (!isObject(s) || typeof s.sessionId !== "string") continue;
    const effects = new Map<string, Set<string>>();
    produced.set(s.sessionId, effects);
    let prevResultHash: string | null = null;
    for (const step of Array.isArray(s.steps) ? s.steps : []) {
      if (!isObject(step) || !isObject(step.event)) continue;
      const audit = isObject(step.commit) && isObject(step.commit.audit) ? step.commit.audit : {};
      const outbox = isObject(step.commit) && Array.isArray(step.commit.outbox) ? step.commit.outbox : [];
      if (typeof audit.transitionId === "string") effects.set(audit.transitionId, new Set(outbox.filter(isObject).map((e) => String(e.id))));
      const event = step.event;
      const actor = isObject(event.actor) ? event.actor : {};
      const actorId = typeof actor.id === "string" ? actor.id : "";
      const refs = isObject(step.ctx) && isObject(step.ctx.contextRefs) ? step.ctx.contextRefs : {};
      const keyId = refs[PERSON_KEY_REF];
      const sig = refs[PERSON_SIG_REF];
      const signed = keyId !== undefined || sig !== undefined;
      const commit = isObject(step.commit) && isObject(step.commit.newSession) ? step.commit.newSession : {};
      const version = typeof commit.version === "number" ? commit.version : null;
      const state: SignedState = { sessionId: s.sessionId, prevResultHash };
      prevResultHash = typeof audit.resultHash === "string" ? audit.resultHash : prevResultHash;
      if (!signed && !actorId.startsWith(PERSON_ID_PREFIX)) continue;
      const at = { sessionId: s.sessionId, version, actorId };
      if (!signed) {
        steps.push({ ...at, result: "MISSING" });
        continue;
      }
      // The /2 form binds the state the person saw; the /1 form (0.10.1) only the event.
      steps.push({ ...at, ...(await check(actorId, keyId, sig, [personSignatureMessage(event, state), personSignatureMessage(event)])) });
    }
  }

  const decisions: PersonDecisionResult[] = [];
  const seen = new Map<string, PersonDecisionResult>();
  for (const d of Array.isArray(bundle.effectDecisions) ? bundle.effectDecisions : []) {
    if (!isObject(d)) continue;
    const at = {
      sessionId: typeof d.sessionId === "string" ? d.sessionId : "",
      effectId: typeof d.effectId === "string" ? d.effectId : "",
      decision: typeof d.decision === "string" ? d.decision : "",
      actorId: typeof d.by === "string" ? d.by : null,
    };
    let result: PersonDecisionResult;
    if ((at.decision !== "CONFIRM" && at.decision !== "REJECT") || typeof d.transitionId !== "string" || !at.effectId) {
      result = { ...at, result: "MALFORMED" };
    } else if (!produced.get(at.sessionId)?.get(d.transitionId)?.has(at.effectId)) {
      result = { ...at, result: "NOT_IN_RECORD" };
    } else if (seen.has(`${at.sessionId}\n${at.effectId}`)) {
      result = { ...at, result: "DUPLICATE" };
      seen.get(`${at.sessionId}\n${at.effectId}`)!.result = "DUPLICATE";
    } else if (d.personKey === undefined && d.personSig === undefined) {
      result = { ...at, result: "MISSING" };
    } else {
      // One message form for decisions, so never EVENT_ONLY.
      const checked = await check(at.actorId ?? "", d.personKey, d.personSig, [effectDecisionMessage(at.effectId, at.decision as "CONFIRM" | "REJECT", d.transitionId)]);
      result = { ...at, ...(checked as { result: Exclude<typeof checked.result, "EVENT_ONLY">; keyId?: string }) };
    }
    seen.set(`${at.sessionId}\n${at.effectId}`, result);
    decisions.push(result);
  }

  const all = [...steps, ...decisions];
  const bad = all.filter((r) => ["MALFORMED", "SIGNATURE_INVALID", "NOT_IN_RECORD", "DUPLICATE"].includes(r.result));
  const unsigned = all.filter((r) => r.result === "MISSING" || r.result === "UNTRUSTED" || r.result === "EVENT_ONLY");
  /** "2 step(s)", "1 decision(s)", or both: what a list holds, in words. */
  const what = (rs: (PersonStepResult | PersonDecisionResult)[]) => {
    const d = rs.filter((r) => "effectId" in r).length;
    const st = rs.length - d;
    return [st ? `${st} step(s)` : "", d ? `${d} confirm/reject decision(s)` : ""].filter(Boolean).join(" and ");
  };
  if (bad.length > 0) {
    return { verdict: "SIGNATURE_FAIL", reason: `${what(bad)} by people: signature(s) that do not verify, or decisions on no effect in the record.`, required, ok: false, steps, decisions };
  }
  if (people.length === 0) {
    const reason = "no person keys given (--people), so who acted is as the host recorded it.";
    return { verdict: "NOT_CHECKED", reason, required, ok: !required, steps, decisions };
  }
  if (unsigned.length > 0) {
    const old = unsigned.filter((r) => r.result === "EVENT_ONLY").length;
    const reason =
      `${what(unsigned)} by people not signed by a key trusted for them` +
      (old ? ` (${old} signed in the 0.10.1 form, over the event alone, not the case state)` : "") +
      ".";
    return { verdict: required ? "SIGNATURE_FAIL" : "UNSIGNED", reason, required, ok: !required, steps, decisions };
  }
  return { verdict: "SIGNED", required, ok: true, steps, decisions };
}
