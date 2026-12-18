/**
 * Human-readable report, shared by mowa-verify and mowa-mcp verify: integrity first,
 * then anchoring on its own lines. Lines meant for stderr (failures) are kept apart.
 */
import type { VerifyReport } from "./types.js";

export interface FormattedReport {
  stdout: string[];
  stderr: string[];
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function formatReport(report: VerifyReport): FormattedReport {
  const stdout: string[] = [];
  const stderr: string[] = [];

  if (report.integrityOk) {
    // Integrity alone proves that the record is consistent, not when it was made or that
    // it was not rewritten: only a trusted anchor binds it to an outside log. The top line
    // says which (docs/anchoring.md, section 6).
    const coverage = anchorCoverage(report);
    const label = coverage === "all" ? "PASS" : coverage === "some" ? "PASS (anchored in part)" : "PASS (internal consistency only)";
    stdout.push(
      `${label}: ${report.sessionsChecked} session(s), ${report.totalStepsVerified} step(s), ${report.flowsChecked} flow(s) verified (` +
        (report.recordFormats?.length ? `record format ${report.recordFormats.join(", ")}, ` : "") +
        `kernel ${report.verifierKernelVersion}).`
    );
    if (coverage === "none") {
      stdout.push("  No trusted anchor: this shows the record is consistent, not when it was made or that it was not rewritten.");
    } else if (coverage === "some") {
      stdout.push("  Steps not covered by a trusted anchor show internal consistency only.");
    }
    for (const s of report.sessions) {
      stdout.push(`  - ${s.sessionId}: ${s.stepsVerified} steps (v${s.finalVersion}, resultHash ${s.finalResultHash})`);
    }
  } else {
    stderr.push(`FAIL: ${report.errors.length} verification error(s) found.`);
    for (const err of report.errors) {
      const where = [
        err.scope,
        err.sessionId ? `session=${err.sessionId}` : null,
        err.stepIndex !== undefined ? `step=${err.stepIndex}` : null,
        err.flowHash ? `flow=${err.flowHash}` : null,
        err.field ? `field=${err.field}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      stderr.push(`  [${where}] ${err.message}`);
    }
  }

  const a = report.anchors;
  const required = a.required ? ` (required${a.required === "final" ? " at the final step" : ""})` : "";
  switch (a.verdict) {
    case "ANCHORED": {
      (a.ok ? stdout : stderr).push(`ANCHORED${required}`);
      for (const s of a.sessions) {
        const line =
          s.anchoredVersion === null
            ? `  - ${s.sessionId}: not anchored`
            : `  - ${s.sessionId}: complete up to step ${s.anchoredVersion}, as of ${iso(s.anchoredAt!)} (${s.origin})` +
              (s.finalVersion !== null && s.finalVersion > s.anchoredVersion
                ? `; steps ${s.anchoredVersion + 1}–${s.finalVersion} not anchored yet`
                : "");
        (s.problem ? stderr : stdout).push(s.problem ? `${line}  [${s.problem}]` : line);
      }
      break;
    }
    case "ANCHOR_FAIL":
      stderr.push(`ANCHOR FAIL: ${a.anchors.filter((r) => r.result !== "OK" && r.result !== "UNTRUSTED").length} anchor(s) rejected.`);
      for (const r of a.anchors) {
        if (r.result === "OK" || r.result === "UNTRUSTED") continue;
        stderr.push(`  [anchor ${r.index}${r.sessionId ? ` session=${r.sessionId}` : ""}${r.version !== null ? ` step=${r.version}` : ""}] ${r.result}: ${r.message ?? ""}`);
      }
      break;
    default: {
      const label = a.verdict === "NOT_ANCHORED" ? "NOT ANCHORED" : "NOT CHECKED";
      (a.required ? stderr : stdout).push(`${label}${required}: ${a.reason ?? ""}`);
    }
  }
  for (const r of a.anchors) {
    if (r.result === "UNTRUSTED") stdout.push(`  (anchor ${r.index}: not signed by a trusted key; ignored)`);
  }
  formatPeople(report, stdout, stderr);
  formatReferences(report, stdout, stderr);
  formatMigrations(report, stdout, stderr);
  return { stdout, stderr };
}

/** The migration-approval lines (docs/migration.md, section 4.5), when the bundle has a migration step. */
function formatMigrations(report: VerifyReport, stdout: string[], stderr: string[]): void {
  const m = report.migrations;
  if (!m || m.verdict === "NONE") return;
  const required = m.required ? " (required)" : "";
  const out = m.ok ? stdout : stderr;
  const label = m.verdict === "APPROVED" ? "MIGRATIONS APPROVED" : m.verdict === "UNAPPROVED" ? "MIGRATIONS NOT APPROVED" : "MIGRATIONS FAIL";
  const byPerson = m.steps.filter((s) => s.approval === "person" && s.result === "OK").length;
  out.push(
    m.verdict === "APPROVED"
      ? `${label}${required}: ${m.steps.length} migration step(s), each approved by a trusted key` +
          (byPerson ? ` (${byPerson} by a person, ${m.steps.length - byPerson} by operator batch)` : " by operator batch") +
          "."
      : `${label}${required}: ${m.reason ?? ""}`
  );
  for (const b of m.batches) {
    out.push(
      `  batch ${b.hash.slice(0, 12)}… by ${b.operatorId ?? "?"}: ${b.result}, ${b.size ?? "?"} case(s) approved, ${b.cases.length} in this bundle` +
        (b.notAfter !== null ? `, not after ${iso(b.notAfter)}` : "") +
        "."
    );
  }
  for (const s of m.steps) {
    if (s.result !== "OK") out.push(`  - ${s.sessionId} step ${s.version ?? "?"} by ${s.actorId || "?"}: ${s.result}${s.reason ? `: ${s.reason}` : ""}`);
  }
}

/** The reserved context-reference lines (docs/context-refs.md, section 8), when there is anything to say. */
function formatReferences(report: VerifyReport, stdout: string[], stderr: string[]): void {
  const r = report.references;
  if (!r) return;
  const where = (x: { sessionId: string; version: number | null }) => `${x.sessionId} step ${x.version ?? "?"}`;
  if (r.verdict === "FAIL") {
    const required = [r.requireFactSignatures ? "fact signatures" : "", r.requireReferences ? "references" : ""].filter(Boolean);
    stderr.push(`REFERENCES FAIL${required.length ? ` (${required.join(" and ")} required)` : ""}: ${r.reason ?? ""}`);
    for (const p of r.problems) stderr.push(`  - ${where(p)} ${p.name}: ${p.result}: ${p.message}`);
    if (r.requireReferences) for (const f of r.flagged) stderr.push(`  - ${where(f)}: no ${f.missing.join(" or ")}`);
  } else if (r.verdict === "FLAGGED") {
    stdout.push(`REFERENCES FLAGGED: ${r.reason ?? ""}`);
    for (const f of r.flagged) stdout.push(`  - ${where(f)}: no ${f.missing.join(" or ")}`);
  }
  if (r.systemSteps.length) {
    stdout.push(`  SYSTEM steps by trigger: ${r.systemSteps.map((t) => `${t.trigger} ×${t.steps}`).join(", ")}.`);
  }
  const unsupplied = r.policies.filter((p) => !p.supplied);
  if (unsupplied.length) {
    stdout.push(`  Policies named but not supplied (the host asserts them; nothing checks them): ${unsupplied.map((p) => p.hash.slice(0, 12) + "…").join(", ")}.`);
  }
  const signed = r.facts.filter((f) => f.result === "OK").length;
  const untrusted = r.facts.filter((f) => f.result === "UNTRUSTED").length;
  if (signed || untrusted) {
    stdout.push(`  Facts: ${signed} signed by a trusted source` + (untrusted ? `, ${untrusted} signed by a source with no key given (not evidence)` : "") + ".");
  }
}

/** Whether trusted anchors cover every step of every session, some steps, or none. */
function anchorCoverage(report: VerifyReport): "all" | "some" | "none" {
  const a = report.anchors;
  if (a.verdict !== "ANCHORED" || a.sessions.length === 0) return "none";
  const full = a.sessions.every((s) => s.anchoredVersion !== null && s.anchoredVersion === s.finalVersion);
  return full ? "all" : "some";
}

/** The person-signature lines (docs/person-signatures.md), when people acted or keys were given. */
function formatPeople(report: VerifyReport, stdout: string[], stderr: string[]): void {
  const p = report.people;
  if (!p || (p.steps.length === 0 && p.decisions.length === 0 && p.verdict === "NOT_CHECKED")) return;
  const required = p.required ? " (required)" : "";
  const where = (r: (typeof p.steps)[number]) => `${r.sessionId} step ${r.version ?? "?"} by ${r.actorId}`;
  const hostNote = () => {
    const h = p.hostEffects;
    if (!h) return null;
    const parts = [
      h.awaitingConfirmation ? `${h.awaitingConfirmation} waiting for confirmation` : "",
      h.pending ? `${h.pending} pending` : "",
      h.autoDispatched ? `${h.autoDispatched} dispatched without confirmation` : "",
      h.failed ? `${h.failed} failed` : "",
    ].filter(Boolean);
    return parts.length ? `  Host-asserted effect status: ${parts.join(", ")}.` : null;
  };
  switch (p.verdict) {
    case "SIGNED": {
      stdout.push(
        `PEOPLE SIGNED${required}: ${p.steps.length} step(s) by people, each signed by a key trusted for them over the event and the case state` +
          (p.decisions.length ? `; ${p.decisions.length} confirm/reject decision(s), each signed.` : ".")
      );
      const note = hostNote();
      if (note) stdout.push(note);
      return;
    }
    case "NOT_CHECKED":
      (p.required ? stderr : stdout).push(`PEOPLE NOT CHECKED${required}: ${p.reason ?? ""}`);
      return;
    default: {
      const out = p.verdict === "SIGNATURE_FAIL" ? stderr : stdout;
      out.push(`${p.verdict === "SIGNATURE_FAIL" ? "PEOPLE FAIL" : "PEOPLE UNSIGNED"}${required}: ${p.reason ?? ""}`);
      for (const r of p.steps) if (r.result !== "OK") out.push(`  - ${where(r)}: ${r.result}`);
      for (const d of p.decisions) if (d.result !== "OK") out.push(`  - ${d.sessionId} ${d.decision} of effect ${d.effectId} by ${d.actorId ?? "?"}: ${d.result}`);
    }
  }
}
