/**
 * The anchoring verdict of a bundle (docs/anchoring.md, section 6), kept apart from the
 * integrity verdict.
 */
import { AnchorCheckError, checkAnchor, parseAnchor, type TrustedKey } from "./anchor.js";

/** With maxAnchorAgeMs, how far ahead of the verifier's clock a checkpoint may be dated. */
export const FUTURE_SKEW_MS = 5 * 60_000;

export type AnchorVerdict = "ANCHORED" | "NOT_ANCHORED" | "NOT_CHECKED" | "ANCHOR_FAIL";

export interface AnchorOptions {
  /** Keys to trust, each for one origin. Nothing else is trusted. */
  trust?: TrustedKey[];
  /** Require every session to be anchored ("any"), or anchored at its final version. */
  requireAnchor?: false | "any" | "final";
  /** With requireAnchor: a session's newest anchor may be at most this old. */
  maxAnchorAgeMs?: number;
  /** The verifier's clock, ms since the epoch (default Date.now). Only maxAnchorAgeMs reads it. */
  now?: () => number;
}

export interface AnchorResult {
  /** Position in the bundle's anchors array. */
  index: number;
  sessionId: string | null;
  version: number | null;
  origin: string | null;
  /** Checkpoint time, ms since the epoch. */
  time: number | null;
  /** "OK", "UNTRUSTED" (no signature by a trusted key: not counted), or an error code. */
  result: "OK" | "UNTRUSTED" | Exclude<AnchorCheckError["code"], "NO_TRUSTED_SIGNATURE">;
  message?: string;
  /** keyIds of the trusted keys that signed. */
  signedBy?: string[];
}

export interface SessionAnchoring {
  sessionId: string;
  finalVersion: number | null;
  /** Highest version covered by a valid, trusted anchor; null if none. */
  anchoredVersion: number | null;
  /** Time of the newest valid anchor, ms since the epoch. */
  anchoredAt: number | null;
  origin: string | null;
  /** Requirement not met for this session, if any. */
  problem?: string;
}

export interface AnchorReport {
  verdict: AnchorVerdict;
  /** Why the verdict is NOT_CHECKED or NOT_ANCHORED, in words. */
  reason?: string;
  required: false | "any" | "final";
  /** True when the requirement (if any) is met and no anchor failed. */
  ok: boolean;
  anchors: AnchorResult[];
  sessions: SessionAnchoring[];
}

interface SessionFacts {
  finalVersion: number | null;
  resultHashAt: Map<number, string>;
}

function sessionFacts(bundle: Record<string, unknown>): Map<string, SessionFacts> {
  const out = new Map<string, SessionFacts>();
  const sessions = Array.isArray(bundle.sessions) ? bundle.sessions : [];
  for (const s of sessions) {
    if (!s || typeof s !== "object" || typeof (s as { sessionId?: unknown }).sessionId !== "string") continue;
    const { sessionId, steps } = s as { sessionId: string; steps?: unknown };
    const resultHashAt = new Map<number, string>();
    let finalVersion: number | null = null;
    for (const step of Array.isArray(steps) ? steps : []) {
      const commit = (step as { commit?: { newSession?: { version?: unknown }; audit?: { resultHash?: unknown } } })?.commit;
      const v = commit?.newSession?.version;
      const h = commit?.audit?.resultHash;
      if (typeof v === "number" && typeof h === "string") {
        resultHashAt.set(v, h);
        finalVersion = finalVersion === null ? v : Math.max(finalVersion, v);
      }
    }
    if (!out.has(sessionId)) out.set(sessionId, { finalVersion, resultHashAt });
  }
  return out;
}

export async function evaluateAnchors(bundle: Record<string, unknown>, options: AnchorOptions = {}): Promise<AnchorReport> {
  const trust = options.trust ?? [];
  const required = options.requireAnchor ?? false;
  const facts = sessionFacts(bundle);
  const raw = bundle.anchors;
  const results: AnchorResult[] = [];

  if (raw !== undefined && !Array.isArray(raw)) {
    return {
      verdict: "ANCHOR_FAIL",
      reason: "'anchors' must be an array.",
      required,
      ok: false,
      anchors: [{ index: 0, sessionId: null, version: null, origin: null, time: null, result: "ANCHOR_MALFORMED", message: "'anchors' must be an array." }],
      sessions: [...facts].map(([sessionId, f]) => ({ sessionId, finalVersion: f.finalVersion, anchoredVersion: null, anchoredAt: null, origin: null })),
    };
  }
  const list = (raw as unknown[] | undefined) ?? [];

  if (list.length > 0 && trust.length > 0) {
    for (const [index, entry] of list.entries()) {
      const base: AnchorResult = { index, sessionId: null, version: null, origin: null, time: null, result: "OK" };
      try {
        const anchor = parseAnchor(entry);
        Object.assign(base, { sessionId: anchor.sessionId, version: anchor.version, origin: anchor.checkpoint.origin, time: anchor.checkpoint.time });
        base.signedBy = await checkAnchor(anchor, trust);
        // Step 3: the bundle's own step at this version.
        const s = facts.get(anchor.sessionId);
        if (!s) throw new AnchorCheckError("ANCHOR_MISMATCH", `The bundle has no session '${anchor.sessionId}'.`);
        const recorded = s.resultHashAt.get(anchor.version);
        if (recorded === undefined) {
          throw new AnchorCheckError("ANCHOR_MISMATCH", `The bundle has no step ${anchor.version} for '${anchor.sessionId}': it may have been cut short.`);
        }
        if (recorded !== anchor.resultHash) {
          throw new AnchorCheckError("ANCHOR_MISMATCH", `Step ${anchor.version} of '${anchor.sessionId}' differs from the anchored history.`);
        }
      } catch (err) {
        if (!(err instanceof AnchorCheckError)) throw err;
        delete base.signedBy;
        if (err.code === "NO_TRUSTED_SIGNATURE") base.result = "UNTRUSTED";
        else base.result = err.code;
        base.message = err.message;
      }
      results.push(base);
    }
  }

  // Coverage: the newest valid anchor per session.
  const sessions: SessionAnchoring[] = [...facts].map(([sessionId, f]) => {
    const valid = results.filter((r) => r.result === "OK" && r.sessionId === sessionId);
    const best = valid.reduce<AnchorResult | null>(
      (b, r) => (!b || r.version! > b.version! || (r.version === b.version && r.time! > b.time!) ? r : b),
      null
    );
    return {
      sessionId,
      finalVersion: f.finalVersion,
      anchoredVersion: best?.version ?? null,
      anchoredAt: best?.time ?? null,
      origin: best?.origin ?? null,
    };
  });

  const failed = results.some((r) => r.result !== "OK" && r.result !== "UNTRUSTED");
  const anyValid = results.some((r) => r.result === "OK");
  let verdict: AnchorVerdict;
  let reason: string | undefined;
  if (failed) verdict = "ANCHOR_FAIL";
  else if (anyValid) verdict = "ANCHORED";
  else if (list.length === 0) {
    verdict = "NOT_ANCHORED";
    reason = "The bundle has no anchors.";
  } else {
    verdict = "NOT_CHECKED";
    reason = trust.length === 0 ? "Anchors are present, but no trusted key was given (--trust)." : "No anchor is signed by a trusted key.";
  }

  let ok = !failed;
  if (required) {
    const now = (options.now ?? Date.now)();
    for (const s of sessions) {
      if (s.anchoredVersion === null) s.problem = "not anchored";
      else if (required === "final" && s.anchoredVersion !== s.finalVersion) {
        s.problem = `anchored only up to step ${s.anchoredVersion} of ${String(s.finalVersion)}`;
      } else if (options.maxAnchorAgeMs !== undefined && now - s.anchoredAt! > options.maxAnchorAgeMs) {
        s.problem = "newest anchor is older than the allowed age";
      } else if (options.maxAnchorAgeMs !== undefined && s.anchoredAt! - now > FUTURE_SKEW_MS) {
        s.problem = "newest anchor is dated in the future";
      }
      if (s.problem) ok = false;
    }
  }
  return { verdict, ...(reason ? { reason } : {}), required, ok, anchors: results, sessions };
}
