/**
 * Reserved context references (docs/context-refs.md; since 0.13). Names that start with
 * `mowa.` have fixed value grammars, so a verifier can check them: the policy in force,
 * where the facts came from, fact provenance and signatures, what triggered a SYSTEM
 * step, and how the actor was authenticated. Every other name belongs to the host.
 *
 * The grammar is also in @mowaos/host-browser (src/context-refs.ts), which refuses bad
 * values before the kernel runs. Both run docs/vectors/context-refs.json.
 */
import { checkSignature, readKey, type KeyMaterial } from "./keys.js";
import { canon, sha256Hex } from "./spec-hash.js";

/** `^[A-Za-z0-9._:\-]{1,128}$` (flow-spec.md, section 2). */
export const IDENTIFIER = /^[A-Za-z0-9._:\-]{1,128}$/;
export const isIdentifier = (s: unknown): s is string => typeof s === "string" && IDENTIFIER.test(s);

export const FACT_SIGNATURE_TYPE = "mowa.fact-signature/1";
export const POLICY_REF = "mowa.policy";
export const FACTS_REF = "mowa.facts";
export const FACT_REF_PREFIX = "mowa.fact.";
export const TRIGGER_REF = "mowa.trigger";
export const AUTH_REF = "mowa.auth";
/** An operator batch approving a migration step (context-refs.md, section 9; since 0.15). */
export const MIGRATION_REF = "mowa.migration";
export const SYSTEM_ACTOR = "SYSTEM";

const HEX64 = /^[0-9a-f]{64}$/;
const SEQ = /^(0|[1-9][0-9]*)$/;
/** Standard base64 with padding, non-empty. */
const BASE64 = /^(?=.)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ASCII = /^[\x00-\x7f]*$/;
const utf8 = new TextEncoder();

/** Fields `k=v;k=v` in exactly this order, required first, each once. Null if not. */
function exactFields(value: string, required: string[], optional: string[] = []): Record<string, string> | null {
  const order = [...required, ...optional];
  const parts = value.split(";");
  if (parts.length < required.length || parts.length > order.length) return null;
  const out: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at) !== order[i]) return null;
    out[order[i]!] = part.slice(at + 1);
  }
  return out;
}

/** A `mowa.fact.<name>` value: `src=<source>;v=<logic version>[;sig=<signature>]`. */
export interface FactRef {
  src: string;
  v: string;
  sig?: string;
}

/** A `mowa.migration` value: `batch=<H(batch)>;leaf=<index>;path=<hash>.<hash>…`, empty path for a batch of one. */
export interface MigrationRef {
  batch: string;
  leaf: number;
  path: string[];
}

export function parseMigrationRef(value: string): MigrationRef | null {
  const f = exactFields(value, ["batch", "leaf", "path"]);
  if (!f || !HEX64.test(f.batch!) || !SEQ.test(f.leaf!)) return null;
  const leaf = Number(f.leaf);
  if (!Number.isSafeInteger(leaf)) return null;
  const path = f.path === "" ? [] : f.path!.split(".");
  if (path.length > 64 || !path.every((h) => HEX64.test(h))) return null;
  return { batch: f.batch!, leaf, path };
}

export function parseFactRef(value: string): FactRef | null {
  const f = exactFields(value, ["src", "v"], ["sig"]);
  if (!f || !isIdentifier(f.src) || !isIdentifier(f.v)) return null;
  if (f.sig !== undefined && !BASE64.test(f.sig)) return null;
  return f as unknown as FactRef;
}

/**
 * Why a context reference breaks context-refs.md, sections 1 and 2, or null if it
 * doesn't. Names that don't start with `mowa.` belong to the host and are never checked.
 */
export function contextRefProblem(name: string, value: string): string | null {
  if (!name.startsWith("mowa.")) return null;
  if (!ASCII.test(value)) return "values of reserved names are ASCII";
  if (name.startsWith(FACT_REF_PREFIX)) {
    if (!isIdentifier(name.slice(FACT_REF_PREFIX.length))) return "the fact name breaks the identifier rule";
    return parseFactRef(value) ? null : "expected src=<source>;v=<logic version>[;sig=<signature>]";
  }
  switch (name) {
    case POLICY_REF:
      return HEX64.test(value) ? null : "expected 64 lowercase hex";
    case FACTS_REF: {
      const p = value.split(":");
      if (p.length === 2 && p[0] === "file" && HEX64.test(p[1]!)) return null;
      if (p.length === 3 && p[0] === "log" && SEQ.test(p[1]!) && HEX64.test(p[2]!)) return null;
      return "expected file:<sha256> or log:<seq>:<sha256>";
    }
    case TRIGGER_REF: {
      const at = value.indexOf(":");
      if (at > 0 && ["timer", "auto", "system"].includes(value.slice(0, at)) && isIdentifier(value.slice(at + 1))) return null;
      return "expected timer:<rule>, auto:<rule> or system:<source>";
    }
    case AUTH_REF: {
      if (value === "token" || value === "terminal" || value === "signature") return null;
      const f = exactFields(value, ["link", "by"]);
      if (f && isIdentifier(f.link) && isIdentifier(f.by)) return null;
      return "expected token, link=<prefix>;by=<actor id>, terminal or signature";
    }
    case "mowa.personKey":
      return HEX64.test(value) ? null : "expected a keyId: 64 lowercase hex";
    case "mowa.personSig":
      return BASE64.test(value) ? null : "expected base64 with padding";
    case MIGRATION_REF:
      return parseMigrationRef(value) ? null : "expected batch=<64 hex>;leaf=<index>;path=<64 hex>.<64 hex>… (empty for a batch of one)";
    default:
      return "not a reserved name (context-refs.md, section 1)";
  }
}

/** A key the verifier trusts for one fact source (`--systems`). Never taken from the bundle. */
export interface SystemKey extends KeyMaterial {
  /** The source, as `src` names it in `mowa.fact.<name>`. */
  source: string;
}

/** Trust `publicKey` (`[<algorithm>:]<base64>`) for the fact source `source`. */
export async function systemKey(source: string, publicKey: string): Promise<SystemKey> {
  if (!isIdentifier(source)) throw new Error(`A system key needs a source name that matches the identifier rule, got '${source}'.`);
  return { source, ...(await readKey(source, publicKey)) };
}

/** The bytes a source signs for one fact of one step (context-refs.md, section 5). */
export function factSignatureMessage(m: {
  fact: string;
  status: string;
  sessionId: string;
  prevResultHash: string | null;
  src: string;
  v: string;
}): Uint8Array {
  return utf8.encode(
    canon({ type: FACT_SIGNATURE_TYPE, fact: m.fact, status: m.status, sessionId: m.sessionId, prevResultHash: m.prevResultHash, src: m.src, v: m.v })
  );
}

export interface ReferenceOptions {
  /** Keys to trust, each for one fact source. Nothing else is trusted. */
  systems?: SystemKey[];
  /** Fail unless every fact whose source has a key in `systems` carries a valid signature. */
  requireFactSignatures?: boolean;
  /** Fail, instead of flag, a SYSTEM step without `mowa.policy` or `mowa.trigger` (since 0.13.1). */
  requireReferences?: boolean;
}

export interface ReferenceProblem {
  sessionId: string;
  version: number | null;
  name: string;
  result: "MALFORMED" | "SIGNATURE_INVALID" | "UNSIGNED";
  message: string;
}

export interface FactResult {
  sessionId: string;
  version: number | null;
  fact: string;
  source: string;
  /**
   * "OK" (signed by a key trusted for the source), "UNSIGNED" (no `sig`), "UNTRUSTED"
   * (signed, but the verifier has no key for the source: not evidence), "MALFORMED" or
   * "SIGNATURE_INVALID".
   */
  result: "OK" | "UNSIGNED" | "UNTRUSTED" | "MALFORMED" | "SIGNATURE_INVALID";
}

export type ReferenceVerdict = "OK" | "FLAGGED" | "FAIL";

export interface ReferenceReport {
  /**
   * FAIL: a reserved name is malformed, a fact signature fails, or a requirement is not
   * met. FLAGGED: a SYSTEM step lacks mowa.policy or mowa.trigger (FAIL under
   * `requireReferences`).
   */
  verdict: ReferenceVerdict;
  ok: boolean;
  reason?: string;
  requireFactSignatures: boolean;
  requireReferences: boolean;
  problems: ReferenceProblem[];
  /** SYSTEM steps without `mowa.policy` or `mowa.trigger` (context-refs.md, section 6). */
  flagged: { sessionId: string; version: number | null; missing: string[] }[];
  /** SYSTEM steps by trigger value (`timer:<rule>`, …), most first; `(none)` for steps without one. */
  systemSteps: { trigger: string; steps: number }[];
  /** Every policy named, and whether the bundle's contextData carried its document. */
  policies: { hash: string; supplied: boolean; steps: number }[];
  facts: FactResult[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The reserved-reference verdict of a bundle (context-refs.md, section 8), kept apart from integrity. */
export async function evaluateReferences(bundle: Record<string, unknown>, options: ReferenceOptions = {}): Promise<ReferenceReport> {
  const systems = options.systems ?? [];
  const required = options.requireFactSignatures ?? false;
  const requireReferences = options.requireReferences ?? false;
  const contextData = isObject(bundle.contextData) ? bundle.contextData : {};
  const problems: ReferenceProblem[] = [];
  const flagged: ReferenceReport["flagged"] = [];
  const triggers = new Map<string, number>();
  const policies = new Map<string, { supplied: boolean; steps: number }>();
  const facts: FactResult[] = [];

  for (const s of Array.isArray(bundle.sessions) ? bundle.sessions : []) {
    if (!isObject(s) || typeof s.sessionId !== "string") continue;
    const sessionId = s.sessionId;
    let prevResultHash: string | null = null;
    for (const step of Array.isArray(s.steps) ? s.steps : []) {
      if (!isObject(step)) continue;
      const commit = isObject(step.commit) ? step.commit : {};
      const audit = isObject(commit.audit) ? commit.audit : {};
      const session = isObject(commit.newSession) ? commit.newSession : {};
      const version = typeof session.version === "number" ? session.version : null;
      const refs = isObject(step.ctx) && isObject(step.ctx.contextRefs) ? step.ctx.contextRefs : {};
      const given = isObject(step.facts) && isObject(step.facts.facts) ? step.facts.facts : {};
      const actor = isObject(step.event) && isObject(step.event.actor) ? step.event.actor : {};
      const statePrev = prevResultHash;
      prevResultHash = typeof audit.resultHash === "string" ? audit.resultHash : prevResultHash;
      const at = { sessionId, version };

      // 1. Every mowa.* name is reserved, and its value follows its grammar.
      for (const [name, value] of Object.entries(refs)) {
        if (!name.startsWith("mowa.")) continue;
        const problem = typeof value === "string" ? contextRefProblem(name, value) : "not a string";
        if (problem) problems.push({ ...at, name, result: "MALFORMED", message: problem });
      }
      const ok = (name: string) => typeof refs[name] === "string" && contextRefProblem(name, refs[name] as string) === null;

      // 2. A SYSTEM step names its policy and its trigger.
      if (actor.type === SYSTEM_ACTOR) {
        const missing = [POLICY_REF, TRIGGER_REF].filter((n) => refs[n] === undefined);
        if (missing.length) flagged.push({ ...at, missing });
        const trigger = ok(TRIGGER_REF) ? (refs[TRIGGER_REF] as string) : "(none)";
        triggers.set(trigger, (triggers.get(trigger) ?? 0) + 1);
      }

      // 3. A policy whose document the bundle carries hashes to its name.
      if (ok(POLICY_REF)) {
        const hash = refs[POLICY_REF] as string;
        const supplied = Object.hasOwn(contextData, hash);
        const entry = policies.get(hash) ?? { supplied, steps: 0 };
        entry.steps += 1;
        policies.set(hash, entry);
        if (supplied && sha256Hex(contextData[hash]) !== hash) {
          problems.push({ ...at, name: POLICY_REF, result: "MALFORMED", message: `the policy document in contextData does not hash to ${hash}` });
        }
      }

      // 4. Fact provenance: a fact the step was given, and its signature.
      for (const [name, value] of Object.entries(refs)) {
        if (!name.startsWith(FACT_REF_PREFIX) || !ok(name)) continue;
        const fact = name.slice(FACT_REF_PREFIX.length);
        const ref = parseFactRef(value as string)!;
        const status = given[fact];
        if (typeof status !== "string") {
          problems.push({ ...at, name, result: "MALFORMED", message: `names fact '${fact}', which the step was not given` });
          facts.push({ ...at, fact, source: ref.src, result: "MALFORMED" });
          continue;
        }
        const key = systems.find((k) => k.source === ref.src);
        let result: FactResult["result"];
        if (ref.sig === undefined) {
          result = "UNSIGNED";
        } else if (!key) {
          result = "UNTRUSTED";
        } else {
          const message = factSignatureMessage({ fact, status, sessionId, prevResultHash: statePrev, src: ref.src, v: ref.v });
          const checked = await checkSignature(key, message, ref.sig);
          result = checked === "VALID" ? "OK" : checked === "WRONG_LENGTH" ? "MALFORMED" : "SIGNATURE_INVALID";
        }
        facts.push({ ...at, fact, source: ref.src, result });
        if (result === "MALFORMED" || result === "SIGNATURE_INVALID") {
          problems.push({ ...at, name, result, message: result === "MALFORMED" ? "the signature has the wrong length for the key's algorithm" : `the signature by '${ref.src}' does not verify` });
        } else if (required && key && result === "UNSIGNED") {
          problems.push({ ...at, name, result: "UNSIGNED", message: `fact '${fact}' from '${ref.src}' is not signed, and fact signatures are required` });
        }
      }
    }
  }

  const systemSteps = [...triggers.entries()]
    .map(([trigger, steps]) => ({ trigger, steps }))
    .sort((a, b) => b.steps - a.steps || (a.trigger < b.trigger ? -1 : 1));
  const policyList = [...policies.entries()].map(([hash, p]) => ({ hash, ...p }));
  const base = { requireFactSignatures: required, requireReferences, problems, flagged, systemSteps, policies: policyList, facts };
  const missing = `${flagged.length} SYSTEM step(s) without mowa.policy or mowa.trigger`;
  if (problems.length > 0 || (requireReferences && flagged.length > 0)) {
    const n = (r: ReferenceProblem["result"]) => problems.filter((p) => p.result === r).length;
    const parts = [
      n("MALFORMED") ? `${n("MALFORMED")} malformed` : "",
      n("SIGNATURE_INVALID") ? `${n("SIGNATURE_INVALID")} fact signature(s) that do not verify` : "",
      n("UNSIGNED") ? `${n("UNSIGNED")} fact(s) unsigned where signatures are required` : "",
      requireReferences && flagged.length > 0 ? `${missing}, where they are required` : "",
    ].filter(Boolean);
    return { verdict: "FAIL", ok: false, reason: `reserved context references: ${parts.join(", ")}.`, ...base };
  }
  if (flagged.length > 0) {
    return { verdict: "FLAGGED", ok: true, reason: `${missing}: what took them is as the host recorded it.`, ...base };
  }
  return { verdict: "OK", ok: true, ...base };
}
