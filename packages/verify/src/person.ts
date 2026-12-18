/**
 * Person signatures (docs/person-signatures.md): a person signs the step they take with
 * an Ed25519 key, and the host carries the signature in the step's `contextRefs`. The
 * verifier checks it against keys it trusts for that person, never keys from the bundle.
 * Without them, the record says who acted only as the host recorded it.
 */
import { checkSignature, readKey, type KeyMaterial } from "./keys.js";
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
/** The `contextRefs` keys that carry a step's signature (reserved names, since 0.13). */
export const PERSON_KEY_REF = "mowa.personKey";
export const PERSON_SIG_REF = "mowa.personSig";
/**
 * The names from 0.10.1 to 0.12.0. Read on draft formats and on records from before
 * formats; a step carrying both pairs is MALFORMED (context-refs.md, section 7).
 */
export const OLD_PERSON_KEY_REF = "personKey";
export const OLD_PERSON_SIG_REF = "personSig";

/** True when the record format still reads the names from before 0.13: drafts, and records with no format. */
export function readsOldNames(format: unknown): boolean {
  return typeof format !== "string" || format.includes("-draft.");
}
/** Actor ids that name a person; the steps they take are the ones that can be signed. */
export const PERSON_ID_PREFIX = "person:";

const utf8 = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;

/** A key the verifier trusts for one person. Never taken from the bundle. */
export interface PersonKey extends KeyMaterial {
  /** The actor id the key belongs to, such as `person:alice`. */
  actorId: string;
}

/**
 * Trust `publicKey` (`[<algorithm>:]<base64>`, Ed25519 when no algorithm is named) for
 * the person `actorId`. Throws for ids that do not name a person, unknown algorithms,
 * and keys that must never be trusted.
 */
export async function personKey(actorId: string, publicKey: string): Promise<PersonKey> {
  if (!actorId.startsWith(PERSON_ID_PREFIX) || actorId.length === PERSON_ID_PREFIX.length) {
    throw new Error(`A person key needs the person's actor id (${PERSON_ID_PREFIX}<name>), got '${actorId}'.`);
  }
  return { actorId, ...(await readKey(actorId, publicKey)) };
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

/** True if `signature` (base64) is `key`'s valid signature of `message`, by the key's algorithm (strict for Ed25519). */
export async function checkPersonSignature(key: PersonKey, message: Uint8Array, signature: string): Promise<boolean> {
  return (await checkSignature(key, message, signature)) === "VALID";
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

/** Host-asserted status of one outbox effect, as a bundle carries it (since 0.12.0). */
export interface BundleEffectStatus {
  sessionId: string;
  effectId: string;
  /** The step that produced the effect. */
  transitionId: string;
  status: "PENDING" | "AWAIT_CONFIRMATION" | "DISPATCHED" | "FAILED_DLQ" | "REJECTED";
  /** True when the effect waited for a person to confirm or reject it. */
  awaitedConfirmation?: boolean;
}

/**
 * A decision's check: as for steps, plus UNDECIDED (confirmed/rejected with no decision in
 * the bundle, or no status reported when signatures are required), NOT_IN_RECORD (no such
 * effect from that step) and DUPLICATE (two entries for one effect).
 */
export interface PersonDecisionResult {
  sessionId: string;
  effectId: string;
  decision: string;
  actorId: string | null;
  result: "OK" | "MISSING" | "UNDECIDED" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID" | "NOT_IN_RECORD" | "DUPLICATE";
  keyId?: string;
}

/** Host-asserted statuses of produced effects that have no confirm/reject decision. */
export interface HostEffectSummary {
  awaitingConfirmation: number;
  pending: number;
  autoDispatched: number;
  failed: number;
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
  /** The confirm and reject decisions the bundle carries (since 0.11.0), plus any missing decisions caught from effectStatuses (since 0.12.0). */
  decisions: PersonDecisionResult[];
  /** Host-asserted statuses of produced effects without a person decision (since 0.12.0). */
  hostEffects?: HostEffectSummary;
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const VALID_STATUSES = new Set(["PENDING", "AWAIT_CONFIRMATION", "DISPATCHED", "FAILED_DLQ", "REJECTED"]);

/** The person-signature verdict of a bundle, kept apart from integrity and anchoring. */
export async function evaluatePeople(bundle: Record<string, unknown>, options: PersonOptions = {}): Promise<PersonReport> {
  const people = options.people ?? [];
  const required = options.requirePersonSignatures ?? false;
  const steps: PersonStepResult[] = [];
  /** sessionId → transitionId → the effect ids that step produced. */
  const produced = new Map<string, Map<string, Set<string>>>();
  const producedEffects: { sessionId: string; transitionId: string; effectId: string }[] = [];

  /** Checks one signature: the key must be trusted for this actor; then `messages` in order (the first that verifies wins). */
  const check = async (actorId: string, keyId: unknown, sig: unknown, messages: Uint8Array[]): Promise<{ result: "OK" | "EVENT_ONLY" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID"; keyId?: string }> => {
    if (typeof keyId !== "string" || !HEX64.test(keyId) || typeof sig !== "string") return { result: "MALFORMED" };
    const key = people.find((k) => k.keyId === keyId && k.actorId === actorId);
    if (!key) return { result: "UNTRUSTED", keyId };
    for (const [i, message] of messages.entries()) {
      const checked = await checkSignature(key, message, sig);
      if (checked === "WRONG_LENGTH") return { result: "MALFORMED", keyId };
      if (checked === "VALID") return { result: i === 0 ? "OK" : "EVENT_ONLY", keyId };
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
      if (typeof audit.transitionId === "string") {
        const ids = new Set<string>();
        for (const e of outbox) {
          if (!isObject(e) || typeof e.id !== "string" || !e.id) continue;
          ids.add(e.id);
          producedEffects.push({ sessionId: s.sessionId, transitionId: audit.transitionId, effectId: e.id });
        }
        effects.set(audit.transitionId, ids);
      }
      const event = step.event;
      const actor = isObject(event.actor) ? event.actor : {};
      const actorId = typeof actor.id === "string" ? actor.id : "";
      const refs = isObject(step.ctx) && isObject(step.ctx.contextRefs) ? step.ctx.contextRefs : {};
      const hasNew = refs[PERSON_KEY_REF] !== undefined || refs[PERSON_SIG_REF] !== undefined;
      const hasOld =
        readsOldNames(audit.format) && (refs[OLD_PERSON_KEY_REF] !== undefined || refs[OLD_PERSON_SIG_REF] !== undefined);
      const keyId = hasNew ? refs[PERSON_KEY_REF] : refs[OLD_PERSON_KEY_REF];
      const sig = hasNew ? refs[PERSON_SIG_REF] : refs[OLD_PERSON_SIG_REF];
      const signed = hasNew || hasOld;
      const commit = isObject(step.commit) && isObject(step.commit.newSession) ? step.commit.newSession : {};
      const version = typeof commit.version === "number" ? commit.version : null;
      const state: SignedState = { sessionId: s.sessionId, prevResultHash };
      prevResultHash = typeof audit.resultHash === "string" ? audit.resultHash : prevResultHash;
      // A migration step's approval is checked with the migration report (since 0.15).
      if (typeof audit.fromFlowHash === "string") continue;
      if (!signed && !actorId.startsWith(PERSON_ID_PREFIX)) continue;
      const at = { sessionId: s.sessionId, version, actorId };
      if (!signed) {
        steps.push({ ...at, result: "MISSING" });
        continue;
      }
      if (hasNew && hasOld) {
        // Both pairs: a reader of one name could see another signature (context-refs.md, section 7).
        steps.push({ ...at, result: "MALFORMED" });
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

  const seenStatuses = new Map<string, { status: string; awaitedConfirmation: boolean }>();
  if (bundle.effectStatuses !== undefined) {
    if (!Array.isArray(bundle.effectStatuses)) {
      decisions.push({ sessionId: "", effectId: "", decision: "STATUS", actorId: null, result: "MALFORMED" });
    } else {
      for (const raw of bundle.effectStatuses) {
        if (!isObject(raw)) {
          decisions.push({ sessionId: "", effectId: "", decision: "STATUS", actorId: null, result: "MALFORMED" });
          continue;
        }
        const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : "";
        const effectId = typeof raw.effectId === "string" ? raw.effectId : "";
        const transitionId = typeof raw.transitionId === "string" ? raw.transitionId : "";
        const status = typeof raw.status === "string" ? raw.status : "";
        if (
          !sessionId ||
          !effectId ||
          !transitionId ||
          !VALID_STATUSES.has(status) ||
          (raw.awaitedConfirmation !== undefined && typeof raw.awaitedConfirmation !== "boolean")
        ) {
          decisions.push({ sessionId, effectId, decision: "STATUS", actorId: null, result: "MALFORMED" });
          continue;
        }
        if (!produced.get(sessionId)?.get(transitionId)?.has(effectId)) {
          decisions.push({ sessionId, effectId, decision: "STATUS", actorId: null, result: "NOT_IN_RECORD" });
          continue;
        }
        const key = `${sessionId}\n${effectId}`;
        if (seenStatuses.has(key)) {
          decisions.push({ sessionId, effectId, decision: "STATUS", actorId: null, result: "DUPLICATE" });
          continue;
        }
        const awaitedConfirmation = Boolean(raw.awaitedConfirmation || status === "AWAIT_CONFIRMATION" || status === "REJECTED");
        seenStatuses.set(key, { status, awaitedConfirmation });
        const dec = seen.get(key);
        if (dec && !["MALFORMED", "NOT_IN_RECORD", "DUPLICATE"].includes(dec.result)) {
          if ((dec.decision === "CONFIRM" && status !== "DISPATCHED") || (dec.decision === "REJECT" && status !== "REJECTED")) {
            dec.result = "MALFORMED";
          }
        }
      }
    }
  }

  const counts: HostEffectSummary = { awaitingConfirmation: 0, pending: 0, autoDispatched: 0, failed: 0 };
  let hasHostEffects = false;
  for (const { sessionId, effectId } of producedEffects) {
    const key = `${sessionId}\n${effectId}`;
    if (seen.has(key)) continue;
    const st = seenStatuses.get(key);
    if (!st) {
      if (required) decisions.push({ sessionId, effectId, decision: "UNDECIDED", actorId: null, result: "UNDECIDED" });
      continue;
    }
    if (st.awaitedConfirmation && (st.status === "DISPATCHED" || st.status === "REJECTED")) {
      decisions.push({
        sessionId,
        effectId,
        decision: st.status === "REJECTED" ? "REJECT" : "CONFIRM",
        actorId: null,
        result: "UNDECIDED",
      });
      continue;
    }
    if (st.status === "AWAIT_CONFIRMATION") counts.awaitingConfirmation += 1;
    else if (st.status === "PENDING") counts.pending += 1;
    else if (st.status === "DISPATCHED") counts.autoDispatched += 1;
    else if (st.status === "FAILED_DLQ") counts.failed += 1;
    hasHostEffects = true;
  }
  const hostEffects = hasHostEffects ? counts : undefined;

  const all = [...steps, ...decisions];
  const bad = all.filter((r) => ["MALFORMED", "SIGNATURE_INVALID", "NOT_IN_RECORD", "DUPLICATE"].includes(r.result));
  const unsigned = all.filter((r) => r.result === "MISSING" || r.result === "UNDECIDED" || r.result === "UNTRUSTED" || r.result === "EVENT_ONLY");
  /** "2 step(s)", "1 decision(s)", or both: what a list holds, in words. */
  const what = (rs: (PersonStepResult | PersonDecisionResult)[]) => {
    const d = rs.filter((r) => "effectId" in r).length;
    const st = rs.length - d;
    return [st ? `${st} step(s)` : "", d ? `${d} confirm/reject decision(s)` : ""].filter(Boolean).join(" and ");
  };
  if (bad.length > 0) {
    return { verdict: "SIGNATURE_FAIL", reason: `${what(bad)} by people: signature(s) that do not verify, contradictory effect statuses, or decisions on no effect in the record.`, required, ok: false, steps, decisions, ...(hostEffects ? { hostEffects } : {}) };
  }
  if (people.length === 0) {
    const reason = "no person keys given (--people), so who acted is as the host recorded it.";
    return { verdict: "NOT_CHECKED", reason, required, ok: !required, steps, decisions, ...(hostEffects ? { hostEffects } : {}) };
  }
  if (unsigned.length > 0) {
    const old = unsigned.filter((r) => r.result === "EVENT_ONLY").length;
    const undecided = unsigned.filter((r) => r.result === "UNDECIDED").length;
    const notes = [
      old ? `${old} signed in the 0.10.1 form, over the event alone, not the case state` : "",
      undecided ? `${undecided} effect(s) without a recorded decision in the bundle` : "",
    ].filter(Boolean);
    const reason =
      `${what(unsigned)} by people not signed by a key trusted for them` +
      (notes.length ? ` (${notes.join("; ")})` : "") +
      ".";
    return { verdict: required ? "SIGNATURE_FAIL" : "UNSIGNED", reason, required, ok: !required, steps, decisions, ...(hostEffects ? { hostEffects } : {}) };
  }
  return { verdict: "SIGNED", required, ok: true, steps, decisions, ...(hostEffects ? { hostEffects } : {}) };
}
