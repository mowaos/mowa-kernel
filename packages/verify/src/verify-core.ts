import { evaluateAnchors, type AnchorOptions } from "./anchor-report.js";
import { evaluateReferences, type ReferenceOptions } from "./context-refs.js";
import { evaluateMigrations, type MigrationOptions } from "./migration-approval.js";
import { evaluatePeople, type PersonOptions } from "./person.js";
import {
  effectIdOf,
  expectedHashes,
  flowHashOf,
  mappingHashOf,
  resultHashOf,
} from "./spec-hash.js";
import type {
  BundleStep,
  SessionVerificationResult,
  VerificationBundle,
  VerificationFailure,
  VerifyReport,
  WasmBindings,
} from "./types.js";

/** Structural equality of JSON values (object key order does not matter). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const kx = Object.keys(x).filter((k) => x[k] !== undefined);
  const ky = Object.keys(y).filter((k) => y[k] !== undefined);
  return kx.length === ky.length && kx.every((k) => Object.hasOwn(y, k) && jsonEqual(x[k], y[k]));
}

/** A commit without `kernelVersion`, which is outside every hash (since 0.13). */
function withoutKernelVersion(commit: unknown): unknown {
  if (!isPlainObject(commit)) return commit;
  const { kernelVersion: _, ...rest } = commit;
  return rest;
}

/**
 * The kernels this verifier replays with, by record format (hashing-spec.md, section
 * 9.2). Empty when `wasm` is from before formats: then it verifies only bundles of its
 * own exact release, as up to 0.12.0.
 */
function kernelsByFormat(wasm: WasmBindings, referenceKernels: WasmBindings[]): Map<string, WasmBindings> {
  const out = new Map<string, WasmBindings>();
  for (const k of [wasm, ...referenceKernels]) {
    const f = k.recordFormat?.();
    if (typeof f === "string" && !out.has(f)) out.set(f, k);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The flow as it was when the recorded decision was made. Lifecycle fields
 * (`status`, `effectiveFrom`, `effectiveTo`) are excluded from `flowHash`
 * (flow-spec.md section 8), so a host may export a flow that has since been
 * deprecated or had its window changed. The recorded commit proves the kernel
 * accepted the flow at the time; replay must still reproduce that commit exactly.
 */
function asReplayable(flow: Record<string, unknown>): Record<string, unknown> {
  return {
    ...flow,
    status: "ACTIVE",
    effectiveFrom: Number.MIN_SAFE_INTEGER,
    effectiveTo: null,
  };
}

function checkPureJsHashes(
  sessionId: string,
  fromVersion: number | null,
  step: BundleStep,
  flow: Record<string, unknown>,
  stepIndex: number,
  errors: VerificationFailure[]
): void {
  const op = step.call === "start" ? "start" : step.call === "migrate" ? "migrate" : "advance";
  const expected = expectedHashes(
    op,
    sessionId,
    fromVersion,
    step.event,
    op === "migrate" ? { facts: {} } : step.facts,
    step.ctx,
    flow
  );
  const { commit } = step;

  const checkField = (field: string, actual: unknown, want: unknown) => {
    if (actual !== want) {
      errors.push({
        scope: "step",
        sessionId,
        stepIndex,
        version: commit.newSession.version,
        field,
        message: `Pure-JS spec hash mismatch for '${field}': expected '${String(want)}', got '${String(actual)}'.`,
      });
    }
  };

  checkField("audit.flowHash", commit.audit.flowHash, expected.flowHash);
  checkField("audit.factsHash", commit.audit.factsHash, expected.factsHash);
  checkField("audit.decisionHash", commit.audit.decisionHash, expected.decisionHash);
  checkField("audit.transitionId", commit.audit.transitionId, expected.transitionId);
  checkField("dedupKey", commit.dedupKey, expected.dedupKey);

  if (Array.isArray(commit.outbox)) {
    commit.outbox.forEach((effect, i) => {
      const wantId = effectIdOf(expected.transitionId, i);
      if (effect.id !== wantId) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex,
          version: commit.newSession.version,
          field: `outbox[${i}].id`,
          message: `Pure-JS effect ID mismatch at outbox[${i}]: expected '${wantId}', got '${String(effect.id)}'.`,
        });
      }
    });
  }

  const expectedResult = resultHashOf(commit);
  checkField("audit.resultHash", commit.audit.resultHash, expectedResult);
}

/**
 * Verify a `mowa.verification-bundle/1` with a given kernel, using both:
 * 1. WASM kernel replay (`startJson` / `advanceJson` / `loadFlowJson`), and
 * 2. Pure-JS independent canonical hashing (`docs/hashing-spec.md`).
 * Runs anywhere: no Node APIs.
 */
export async function verifyBundleWith(
  bundleInput: unknown,
  wasm: WasmBindings,
  options: AnchorOptions & PersonOptions & ReferenceOptions & MigrationOptions & { referenceKernels?: WasmBindings[] } = {}
): Promise<VerifyReport> {
  const integrity = await verifyIntegrity(bundleInput, wasm, options.referenceKernels ?? []);
  const bundle = isPlainObject(bundleInput) ? bundleInput : {};
  const anchors = await evaluateAnchors(bundle, options);
  const people = await evaluatePeople(bundle, options);
  const references = await evaluateReferences(bundle, options);
  const migrations = await evaluateMigrations(bundle, options);
  return {
    ...integrity,
    ok: integrity.integrityOk && anchors.ok && people.ok && references.ok && migrations.ok,
    anchors,
    people,
    references,
    migrations,
  };
}

/** Integrity only: replay and independent hashing, exactly as before anchors existed. */
async function verifyIntegrity(
  bundleInput: unknown,
  wasm: WasmBindings,
  referenceKernels: WasmBindings[]
): Promise<Omit<VerifyReport, "ok" | "anchors" | "people" | "references" | "migrations">> {
  const verifierKernelVersion = wasm.kernelVersion();
  const kernels = kernelsByFormat(wasm, referenceKernels);
  const verifierRecordFormats = [...kernels.keys()];
  const recordFormats: string[] = [];
  const errors: VerificationFailure[] = [];

  if (!isPlainObject(bundleInput)) {
    errors.push({
      scope: "bundle",
      message: "Bundle must be a JSON object.",
    });
    return {
      integrityOk: false,
      bundleFormat: null,
      bundleKernelVersion: null,
      verifierKernelVersion,
      verifierRecordFormats,
      recordFormats,
      flowsChecked: 0,
      sessionsChecked: 0,
      totalStepsVerified: 0,
      sessions: [],
      errors,
    };
  }

  const bundleFormat =
    typeof bundleInput.format === "string" ? bundleInput.format : null;
  const bundleKernelVersion =
    typeof bundleInput.kernelVersion === "string"
      ? bundleInput.kernelVersion
      : null;

  if (bundleFormat !== "mowa.verification-bundle/1") {
    errors.push({
      scope: "bundle",
      field: "format",
      message: `Unsupported bundle format '${String(bundleFormat)}'; expected 'mowa.verification-bundle/1'.`,
    });
  }

  if (!isPlainObject(bundleInput.flows)) {
    errors.push({
      scope: "bundle",
      field: "flows",
      message: "Bundle 'flows' must be an object keyed by flowHash.",
    });
  }

  if (!Array.isArray(bundleInput.sessions) || bundleInput.sessions.length === 0) {
    errors.push({
      scope: "bundle",
      field: "sessions",
      message: "Bundle 'sessions' must be a non-empty array.",
    });
  }

  // A kernel from before formats replays only its own release's bundles, as up to 0.12.0.
  // Since 0.13 the bundle's kernelVersion is information only: steps are accepted by format.
  if (kernels.size === 0 && bundleKernelVersion !== verifierKernelVersion) {
    errors.push({
      scope: "bundle",
      field: "kernelVersion",
      message: `Bundle was recorded with kernel '${String(bundleKernelVersion)}' but this verifier runs kernel '${verifierKernelVersion}', which is from before record formats. Replay needs the same kernel version; use a matching @mowaos/verify release or pass --wasm.`,
    });
  }

  if (errors.length > 0) {
    return {
      integrityOk: false,
      bundleFormat,
      bundleKernelVersion,
      verifierKernelVersion,
      verifierRecordFormats,
      recordFormats,
      flowsChecked: 0,
      sessionsChecked: 0,
      totalStepsVerified: 0,
      sessions: [],
      errors,
    };
  }

  const bundle = bundleInput as unknown as VerificationBundle;

  /**
   * The kernel that replays a step: the reference kernel of its record format. Null, with
   * the reason, when the step has no format this verifier supports.
   */
  const kernelFor = (format: unknown): { kernel: WasmBindings } | { problem: string } => {
    if (kernels.size === 0) return { kernel: wasm };
    if (typeof format !== "string") {
      return {
        problem: `The step has no record format: it was recorded by kernel 0.12.0 or earlier (bundle kernelVersion '${String(bundleKernelVersion)}'). Verify it with the @mowaos/verify release that recorded it.`,
      };
    }
    const k = kernels.get(format);
    if (!k) return { problem: `Record format '${format}' is not one this verifier supports (${verifierRecordFormats.join(", ")}).` };
    return { kernel: k };
  };

  // Each flow is checked by the kernel of the first step that uses it, since a format
  // fixes the flow rules too (identifiers, for example).
  const flowKernel = new Map<string, WasmBindings>();
  for (const entry of bundle.sessions) {
    if (!isPlainObject(entry) || !Array.isArray(entry.steps)) continue;
    for (const step of entry.steps) {
      if (!isPlainObject(step) || !isPlainObject(step.commit) || !isPlainObject(step.commit.newSession)) continue;
      const hash = step.commit.newSession.flowHash;
      const pick = kernelFor(isPlainObject(step.commit.audit) ? step.commit.audit.format : undefined);
      if (typeof hash === "string" && !flowKernel.has(hash) && "kernel" in pick) flowKernel.set(hash, pick.kernel);
    }
  }

  // 1. Validate all flows via both WASM loadFlowJson and pure-JS flowHashOf.
  let flowsChecked = 0;
  for (const [flowHash, flowDef] of Object.entries(bundle.flows)) {
    flowsChecked += 1;
    if (!isPlainObject(flowDef)) {
      errors.push({
        scope: "flow",
        flowHash,
        message: `Flow '${flowHash}' is not a JSON object.`,
      });
      continue;
    }

    const loadRes = JSON.parse((flowKernel.get(flowHash) ?? wasm).loadFlowJson(JSON.stringify(flowDef))) as {
      status: string;
      flowHash?: string;
      errors?: unknown[];
      reason?: string;
    };
    if (loadRes.status !== "OK") {
      errors.push({
        scope: "flow",
        flowHash,
        message: `WASM rejected flow '${flowHash}' with status '${loadRes.status}'.`,
      });
    } else if (loadRes.flowHash !== flowHash) {
      errors.push({
        scope: "flow",
        flowHash,
        field: "flowHash",
        message: `Flow key '${flowHash}' does not match WASM computed flowHash '${String(loadRes.flowHash)}'.`,
      });
    }

    const jsFlowHash = flowHashOf(flowDef);
    if (jsFlowHash !== flowHash) {
      errors.push({
        scope: "flow",
        flowHash,
        field: "flowHash",
        message: `Flow key '${flowHash}' does not match pure-JS computed flowHash '${jsFlowHash}'.`,
      });
    }
  }

  // 1b. Mappings (since 0.15): each hashes to its key, by the pure-JS hasher.
  const mappings = isPlainObject(bundleInput.mappings) ? bundleInput.mappings : {};
  if (bundleInput.mappings !== undefined && !isPlainObject(bundleInput.mappings)) {
    errors.push({ scope: "bundle", field: "mappings", message: "Bundle 'mappings' must be an object keyed by mappingHash." });
  }
  for (const [hash, mapping] of Object.entries(mappings)) {
    if (mappingHashOf(mapping) !== hash) {
      errors.push({ scope: "bundle", field: `mappings.${hash}`, message: `Mapping key '${hash}' does not match its hash '${mappingHashOf(mapping)}'.` });
    }
  }

  // 2. Replay every session step-by-step.
  const sessionResults: SessionVerificationResult[] = [];
  const seenSessionIds = new Set<string>();
  let totalStepsVerified = 0;

  for (const entry of bundle.sessions) {
    if (isPlainObject(entry) && typeof entry.sessionId === "string") {
      if (seenSessionIds.has(entry.sessionId)) {
        errors.push({
          scope: "session",
          sessionId: entry.sessionId,
          message: `Session '${entry.sessionId}' appears more than once in the bundle.`,
        });
        continue;
      }
      seenSessionIds.add(entry.sessionId);
    }

    if (
      !isPlainObject(entry) ||
      typeof entry.sessionId !== "string" ||
      entry.sessionId.length === 0 ||
      !Array.isArray(entry.steps) ||
      entry.steps.length === 0
    ) {
      errors.push({
        scope: "session",
        sessionId: isPlainObject(entry) && typeof entry.sessionId === "string" ? entry.sessionId : undefined,
        message: "Each session entry must have a non-empty 'sessionId' and non-empty 'steps' array.",
      });
      continue;
    }

    const { sessionId, steps } = entry;
    const sessionErrorsBefore = errors.length;
    let prevSession: Record<string, unknown> | null = null;
    let stepsVerified = 0;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (
        !isPlainObject(step) ||
        !isPlainObject(step.commit) ||
        !isPlainObject(step.commit.newSession) ||
        !isPlainObject(step.commit.audit)
      ) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          message: `Step ${i} is missing required commit structure.`,
        });
        break;
      }

      const callOk = i === 0 ? step.call === "start" : step.call === "advance" || step.call === "migrate";
      if (!callOk) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: step.commit.newSession.version,
          field: "call",
          message:
            i === 0
              ? `Expected step 0 call to be 'start', got '${String(step.call)}'.`
              : `Expected step ${i} call to be 'advance' or 'migrate', got '${String(step.call)}'.`,
        });
        break;
      }

      if (step.commit.newSession.version !== i) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: step.commit.newSession.version,
          field: "newSession.version",
          message: `Expected contiguous version ${i}, got ${String(step.commit.newSession.version)}.`,
        });
        break;
      }

      const expectedPrevHash =
        prevSession === null ? null : (prevSession.lastResultHash ?? null);
      if (step.commit.audit.prevResultHash !== expectedPrevHash) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "audit.prevResultHash",
          message: `Chain link broken at version ${i}: expected prevResultHash '${String(expectedPrevHash)}', got '${String(step.commit.audit.prevResultHash)}'.`,
        });
      }

      const flowHash = step.commit.newSession.flowHash;
      const flow = bundle.flows[flowHash];
      if (!flow) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "newSession.flowHash",
          message: `Flow '${String(flowHash)}' referenced by step ${i} is missing from bundle.flows.`,
        });
        break;
      }

      // The step's record format picks its reference kernel (hashing-spec.md, 9.2).
      const stepFormat = step.commit.audit.format;
      const pick = kernelFor(stepFormat);
      if ("problem" in pick) {
        errors.push({ scope: "step", sessionId, stepIndex: i, version: i, field: "audit.format", message: pick.problem });
        break;
      }
      if (typeof stepFormat === "string" && !recordFormats.includes(stepFormat)) recordFormats.push(stepFormat);
      if (kernels.size > 0 && step.commit.newSession.format !== stepFormat) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "newSession.format",
          message: `Session format '${String(step.commit.newSession.format)}' differs from the audit record's '${String(stepFormat)}'.`,
        });
      }
      const kernel = pick.kernel;

      // A migration step (since 0.15) replays from the old flow, the new flow and the
      // mapping, all from the bundle (migration.md, section 4.5).
      let migration: { oldFlow: Record<string, unknown>; mapping: unknown } | null = null;
      if (step.call === "migrate") {
        const fail = (field: string, message: string) => errors.push({ scope: "step", sessionId, stepIndex: i, version: i, field, message });
        const oldHash = prevSession?.flowHash;
        const oldFlow = typeof oldHash === "string" ? bundle.flows[oldHash] : undefined;
        const mappingHash = step.commit.audit.mappingHash;
        if (!oldFlow) {
          fail("audit.fromFlowHash", `The flow migration step ${i} moves from ('${String(oldHash)}') is missing from bundle.flows.`);
          break;
        }
        if (step.commit.audit.fromFlowHash !== oldHash) {
          fail("audit.fromFlowHash", `Migration step ${i} names fromFlowHash '${String(step.commit.audit.fromFlowHash)}', but the session was on '${String(oldHash)}'.`);
        }
        if (typeof mappingHash !== "string" || !Object.hasOwn(mappings, mappingHash)) {
          fail("audit.mappingHash", `The mapping of migration step ${i} ('${String(mappingHash)}') is missing from bundle.mappings.`);
          break;
        }
        if (step.facts !== undefined) {
          fail("facts", `Migration step ${i} carries facts; a migration has none.`);
        }
        if (typeof kernel.migrateJson !== "function") {
          fail("audit.format", `The kernel of record format '${String(stepFormat)}' has no migrate operation.`);
          break;
        }
        migration = { oldFlow, mapping: mappings[mappingHash] };
      } else if (step.commit.audit.fromFlowHash != null || step.commit.audit.mappingHash != null) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "call",
          message: `Step ${i} records a migration (fromFlowHash, mappingHash) but its call is '${String(step.call)}'.`,
        });
      }

      // Engine 1: WASM replay with the format's reference kernel
      const replayFlow = asReplayable(flow);
      const reqJson =
        step.call === "start"
          ? JSON.stringify({
              sessionId,
              event: step.event,
              flow: replayFlow,
              ctx: step.ctx,
            })
          : migration
            ? JSON.stringify({
                session: prevSession,
                event: step.event,
                oldFlow: asReplayable(migration.oldFlow),
                newFlow: replayFlow,
                mapping: migration.mapping,
                ctx: step.ctx,
              })
            : JSON.stringify({
                session: prevSession,
                event: step.event,
                flow: replayFlow,
                facts: step.facts ?? { facts: {} },
                ctx: step.ctx,
              });

      const wasmRaw =
        step.call === "start"
          ? kernel.startJson(reqJson)
          : migration
            ? kernel.migrateJson!(reqJson)
            : kernel.advanceJson(reqJson);
      const wasmOut = JSON.parse(wasmRaw) as {
        status: string;
        commit?: BundleStep["commit"];
        error?: unknown;
        reason?: string;
      };

      if (wasmOut.status !== "OK" || !wasmOut.commit) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          message: `WASM replay failed at step ${i} (version ${i}): status '${wasmOut.status}'${(wasmOut.error as { code?: string } | undefined)?.code ? ` (${(wasmOut.error as { code: string }).code})` : ""}.`,
        });
        break;
      }

      // Every release of a format must give the reference kernel's commit, apart from
      // kernelVersion, which is outside every hash (since 0.13).
      const same =
        kernels.size === 0
          ? jsonEqual(wasmOut.commit, step.commit)
          : jsonEqual(withoutKernelVersion(wasmOut.commit), withoutKernelVersion(step.commit));
      if (!same) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "commit",
          message: `WASM replay commit differs from recorded commit at step ${i} (version ${i}).`,
        });
      }

      // Engine 2: Pure-JS canonical hash verification
      const fromVersion = prevSession === null ? null : i - 1;
      checkPureJsHashes(sessionId, fromVersion, step, flow, i, errors);
      if (migration && step.commit.audit.mappingHash !== mappingHashOf(migration.mapping)) {
        errors.push({
          scope: "step",
          sessionId,
          stepIndex: i,
          version: i,
          field: "audit.mappingHash",
          message: `Pure-JS spec hash mismatch for 'audit.mappingHash': expected '${mappingHashOf(migration.mapping)}', got '${String(step.commit.audit.mappingHash)}'.`,
        });
      }

      prevSession = wasmOut.commit.newSession;
      stepsVerified += 1;
      totalStepsVerified += 1;
    }

    const sessionOk = errors.length === sessionErrorsBefore;
    const lastStep = steps[steps.length - 1];
    sessionResults.push({
      sessionId,
      stepsVerified,
      finalVersion:
        isPlainObject(lastStep) && isPlainObject(lastStep.commit?.newSession)
          ? lastStep.commit.newSession.version
          : null,
      finalResultHash:
        isPlainObject(lastStep) && isPlainObject(lastStep.commit?.audit)
          ? lastStep.commit.audit.resultHash
          : null,
      ok: sessionOk,
    });
  }

  return {
    integrityOk: errors.length === 0,
    bundleFormat,
    bundleKernelVersion,
    verifierKernelVersion,
    verifierRecordFormats,
    recordFormats,
    flowsChecked,
    sessionsChecked: bundle.sessions.length,
    totalStepsVerified,
    sessions: sessionResults,
    errors,
  };
}
