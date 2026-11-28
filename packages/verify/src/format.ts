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
    stdout.push(
      `PASS: ${report.sessionsChecked} session(s), ${report.totalStepsVerified} step(s), ${report.flowsChecked} flow(s) verified (kernel ${report.verifierKernelVersion}).`
    );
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
  return { stdout, stderr };
}
