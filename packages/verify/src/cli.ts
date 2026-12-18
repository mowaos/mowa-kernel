#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { trustedKey, type TrustedKey } from "./anchor.js";
import { systemKey, type SystemKey } from "./context-refs.js";
import { refuseLoneComponents } from "./keys.js";
import { personKey, type PersonKey } from "./person.js";
import { LARGE_BATCH, operatorKey, type OperatorKey } from "./migration-approval.js";
import { formatReport } from "./format.js";
import {
  parseDuration,
  parseOperatorsFile,
  parseOperatorsSpec,
  parsePeopleFile,
  parsePeopleSpec,
  parseSystemsFile,
  parseSystemsSpec,
  parseTrustFile,
  parseTrustSpec,
} from "./options.js";
import { DiffInputError, diffBundles, formatDiffReport } from "./diff.js";
import { formatMigrationPreview, previewMigration } from "./migrate.js";
import { loadWasmModule, verifyBundle } from "./verify.js";

function usage(): void {
  console.error(
    [
      "Usage: mowa-verify <bundle.json | -> [options]",
      "       mowa-verify diff --flow <candidate.flow.json> <bundle.json | folder | ->... [diff options]",
      "       mowa-verify migrate-preview --flow <new.flow.json> --map <mapping.json> <bundle.json | folder | ->...",
      "",
      "Options:",
      "  --trust <origin>=<key>      Trust an anchor issuer's key for one log; repeatable",
      "  --trust <file>              Trust the keys listed in a file, one <origin>=<key> per line",
      "  --require-anchor[=final]    Fail unless every session is anchored (=final: at its last step)",
      "  --max-anchor-age <n><s|m|h|d>  With --require-anchor: fail if a session's newest anchor is older",
      "  --people <id>=<key>         Trust a person's key, e.g. person:alice=<key>; repeatable",
      "  --people <file>             Trust the keys listed in a file, one <id>=<key> per line",
      "  --require-person-signatures Fail unless every step by a person (person:…) is signed by their key",
      "  --systems <source>=<key>    Trust a fact source's key, for signed facts (mowa.fact.<name>); repeatable",
      "  --systems <file>            Trust the keys listed in a file, one <source>=<key> per line",
      "  --require-fact-signatures   Fail unless every fact from a source in --systems is signed by it",
      "  --require-references        Fail, not flag, a SYSTEM step without mowa.policy or mowa.trigger",
      "  --operators <id>=<key>      Trust an operator's key, for migration batches; repeatable",
      "  --operators <file>          Trust the keys listed in a file, one <id>=<key> per line",
      "  --require-migration-approval  Fail unless every migration step is approved by a trusted key",
      "  --wasm <path>               Path to a custom mowa_wasm.js module",
      "  --json                      Print machine-readable JSON verification report",
      "  -h, --help                  Show this help message",
      "",
      "A key is [<algorithm>:]<base64 public key>; without an algorithm it is ed25519.",
      "",
      "Without a trusted anchor, a PASS shows internal consistency only: not when the record was",
      "made, nor that it was not rewritten. Without --people, it does not show who acted.",
      "",
      "Exit codes: 0 verified, 1 verification failed, 2 bad input.",
      "",
      "diff (draft, docs/replay-diff.md): re-run the recorded cases under a candidate flow and",
      "report which outcomes would differ. A folder means every .json file in it.",
      "  --flow <file>               The candidate flow (required)",
      "  --expect <file>             Expectations file: the differences you meant to make",
      "  --no-verify                 Skip verifying the bundles first",
      "  --wasm <path>, --json       As above",
      "diff exit codes: 0 no unexpected differences, 1 unexpected differences, 2 bad input or a",
      "bundle failed verification.",
      "",
      "migrate-preview (draft, simulated, docs/migration.md): where the open cases would land",
      "under a new flow by a state mapping, and what could happen next. Records nothing.",
      "  --flow <file>               The new flow (required)",
      "  --map <file>                The mapping, mowa.migration-mapping/1-draft (required)",
      "  --as-of <ms | ISO time>     Evaluate next moves then (default: the latest recorded time)",
      "  --no-verify, --wasm <path>, --json   As for diff",
      "migrate-preview exit codes: 0 every open case moves, 1 a case is refused or needs",
      "attention, 2 bad input or a bundle failed verification.",
    ].join("\n")
  );
}

function readJson(path: string): unknown {
  let raw = "";
  try {
    raw = path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
  } catch (err) {
    bail(`Failed to read '${path}': ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    bail(`Invalid JSON in '${path}': ${err instanceof Error ? err.message : String(err)}`);
  }
}

function bundlePaths(target: string): string[] {
  if (target !== "-" && existsSync(target) && statSync(target).isDirectory()) {
    return readdirSync(target)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => join(target, f));
  }
  return [target];
}

async function loadBundles(targets: string[], wasmPath: string | undefined, verifyFirst: boolean) {
  const paths = targets.flatMap(bundlePaths);
  if (paths.length === 0) bail("No .json bundles found.");
  const bundles = paths.map(readJson);
  const wasm = loadWasmModule(wasmPath);
  if (verifyFirst) {
    for (const [i, bundle] of bundles.entries()) {
      const report = await verifyBundle(bundle, { wasm });
      if (!report.ok) {
        const { stdout, stderr } = formatReport(report);
        for (const line of [...stdout, ...stderr]) console.error(line);
        bail(`'${paths[i]}' failed verification, so it is no baseline. Fix it, or pass --no-verify.`);
      }
    }
  }
  return { bundles, wasm };
}

async function migrateMain(args: string[]): Promise<void> {
  let flowPath: string | undefined;
  let mapPath: string | undefined;
  let wasmPath: string | undefined;
  let asOf: number | undefined;
  let jsonOut = false;
  let verifyFirst = true;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const value = (): string => {
      const next = args[i + 1];
      if (next === undefined) bail(`Missing value for ${arg}.`);
      i += 1;
      return next;
    };
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "--flow") flowPath = value();
    else if (arg === "--map") mapPath = value();
    else if (arg === "--as-of") {
      const v = value();
      asOf = /^-?\d+$/.test(v) ? Number(v) : Date.parse(v);
      if (!Number.isSafeInteger(asOf)) bail(`--as-of needs milliseconds or an ISO time, not '${v}'.`);
    } else if (arg === "--wasm") wasmPath = value();
    else if (arg === "--json") jsonOut = true;
    else if (arg === "--no-verify") verifyFirst = false;
    else if (arg.startsWith("-") && arg !== "-") bail(`Unknown migrate-preview option: ${arg}`);
    else targets.push(arg);
  }
  if (!flowPath) bail("migrate-preview needs --flow <new.flow.json>.");
  if (!mapPath) bail("migrate-preview needs --map <mapping.json>.");
  if (targets.length === 0) bail("migrate-preview needs at least one bundle, folder or - (stdin).");
  const { bundles, wasm } = await loadBundles(targets, wasmPath, verifyFirst);
  let report;
  try {
    report = previewMigration(bundles, readJson(flowPath), readJson(mapPath), wasm, { asOf, baselineVerified: verifyFirst });
  } catch (err) {
    if (err instanceof DiffInputError) bail(err.message);
    throw err;
  }
  if (jsonOut) console.log(JSON.stringify(report, null, 2));
  else for (const line of formatMigrationPreview(report)) console.log(line);
  process.exit(report.ok ? 0 : 1);
}

async function diffMain(args: string[]): Promise<void> {
  let flowPath: string | undefined;
  let expectPath: string | undefined;
  let wasmPath: string | undefined;
  let jsonOut = false;
  let verifyFirst = true;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const value = (): string => {
      const next = args[i + 1];
      if (next === undefined) bail(`Missing value for ${arg}.`);
      i += 1;
      return next;
    };
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "--flow") flowPath = value();
    else if (arg === "--expect") expectPath = value();
    else if (arg === "--wasm") wasmPath = value();
    else if (arg === "--json") jsonOut = true;
    else if (arg === "--no-verify") verifyFirst = false;
    else if (arg.startsWith("-") && arg !== "-") bail(`Unknown diff option: ${arg}`);
    else targets.push(arg);
  }
  if (!flowPath) bail("diff needs --flow <candidate.flow.json>.");
  if (targets.length === 0) bail("diff needs at least one bundle, folder or - (stdin).");

  const { bundles, wasm } = await loadBundles(targets, wasmPath, verifyFirst);

  let report;
  try {
    report = diffBundles(bundles, readJson(flowPath), wasm, {
      expectations: expectPath === undefined ? undefined : readJson(expectPath),
      baselineVerified: verifyFirst,
    });
  } catch (err) {
    if (err instanceof DiffInputError) bail(err.message);
    throw err;
  }
  if (jsonOut) console.log(JSON.stringify(report, null, 2));
  else for (const line of formatDiffReport(report)) console.log(line);
  process.exit(report.ok ? 0 : 1);
}

function bail(message: string): never {
  console.error(message);
  process.exit(2);
}

function trustEntries(value: string): [string, string][] {
  try {
    return existsSync(value) ? parseTrustFile(readFileSync(value, "utf8")) : [parseTrustSpec(value)];
  } catch (err) {
    bail((err as Error).message);
  }
}

function peopleEntries(value: string): [string, string][] {
  try {
    return existsSync(value) ? parsePeopleFile(readFileSync(value, "utf8")) : [parsePeopleSpec(value)];
  } catch (err) {
    bail((err as Error).message);
  }
}

function systemsEntries(value: string): [string, string][] {
  try {
    return existsSync(value) ? parseSystemsFile(readFileSync(value, "utf8")) : [parseSystemsSpec(value)];
  } catch (err) {
    bail((err as Error).message);
  }
}

function operatorsEntries(value: string): [string, string][] {
  try {
    return existsSync(value) ? parseOperatorsFile(readFileSync(value, "utf8")) : [parseOperatorsSpec(value)];
  } catch (err) {
    bail((err as Error).message);
  }
}

function duration(value: string): number {
  try {
    return parseDuration(value);
  } catch (err) {
    bail((err as Error).message);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "diff") return diffMain(args.slice(1));
  if (args[0] === "migrate-preview") return migrateMain(args.slice(1));
  let target: string | null = null;
  let wasmPath: string | undefined;
  let jsonOut = false;
  let requireAnchor: false | "any" | "final" = false;
  let maxAnchorAgeMs: number | undefined;
  const trustSpecs: [string, string][] = [];
  const peopleSpecs: [string, string][] = [];
  let requirePersonSignatures = false;
  const systemsSpecs: [string, string][] = [];
  let requireFactSignatures = false;
  let requireReferences = false;
  const operatorsSpecs: [string, string][] = [];
  let requireMigrationApproval = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const value = (): string => {
      const next = args[i + 1];
      if (next === undefined) {
        console.error(`Missing value for ${arg}.`);
        usage();
        process.exit(2);
      }
      i += 1;
      return next;
    };
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    } else if (arg === "--json") {
      jsonOut = true;
    } else if (arg === "--wasm") {
      wasmPath = value();
    } else if (arg === "--trust") {
      trustSpecs.push(...trustEntries(value()));
    } else if (arg === "--people") {
      peopleSpecs.push(...peopleEntries(value()));
    } else if (arg === "--require-person-signatures") {
      requirePersonSignatures = true;
    } else if (arg === "--systems") {
      systemsSpecs.push(...systemsEntries(value()));
    } else if (arg === "--require-fact-signatures") {
      requireFactSignatures = true;
    } else if (arg === "--require-references") {
      requireReferences = true;
    } else if (arg === "--operators") {
      operatorsSpecs.push(...operatorsEntries(value()));
    } else if (arg === "--require-migration-approval") {
      requireMigrationApproval = true;
    } else if (arg === "--require-anchor" || arg === "--require-anchor=any") {
      requireAnchor = "any";
    } else if (arg === "--require-anchor=final") {
      requireAnchor = "final";
    } else if (arg === "--max-anchor-age") {
      maxAnchorAgeMs = duration(value());
    } else if (arg.startsWith("-") && arg !== "-") {
      console.error(`Unknown option: ${arg}`);
      usage();
      process.exit(2);
    } else if (target === null) {
      target = arg;
    } else {
      console.error(`Unexpected extra argument: ${arg}`);
      usage();
      process.exit(2);
    }
  }

  if (target === null) {
    usage();
    process.exit(2);
  }
  if (maxAnchorAgeMs !== undefined && !requireAnchor) bail("--max-anchor-age needs --require-anchor.");

  const trust: TrustedKey[] = [];
  for (const [origin, key] of trustSpecs) {
    try {
      trust.push(await trustedKey(origin, key));
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
  }

  const people: PersonKey[] = [];
  for (const [actorId, key] of peopleSpecs) {
    try {
      people.push(await personKey(actorId, key));
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
  }
  if (requirePersonSignatures && people.length === 0) bail("--require-person-signatures needs --people.");

  const systems: SystemKey[] = [];
  for (const [source, key] of systemsSpecs) {
    try {
      systems.push(await systemKey(source, key));
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
  }
  if (requireFactSignatures && systems.length === 0) bail("--require-fact-signatures needs --systems.");

  const operators: OperatorKey[] = [];
  for (const [operatorId, key] of operatorsSpecs) {
    try {
      operators.push(await operatorKey(operatorId, key));
    } catch (err) {
      bail(err instanceof Error ? err.message : String(err));
    }
  }
  if (requireMigrationApproval && operators.length === 0 && people.length === 0) {
    bail("--require-migration-approval needs --operators or --people.");
  }

  try {
    refuseLoneComponents(trust.map((k) => ({ ...k, name: k.origin })));
    refuseLoneComponents(people.map((k) => ({ ...k, name: k.actorId })));
    refuseLoneComponents(systems.map((k) => ({ ...k, name: k.source })));
    refuseLoneComponents(operators.map((k) => ({ ...k, name: k.operatorId })));
  } catch (err) {
    bail(err instanceof Error ? err.message : String(err));
  }

  let raw = "";
  try {
    raw = target === "-" ? readFileSync(0, "utf8") : readFileSync(target, "utf8");
  } catch (err) {
    bail(`Failed to read '${target}': ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    bail(`Invalid JSON in '${target}': ${err instanceof Error ? err.message : String(err)}`);
  }

  const report = await verifyBundle(parsed, {
    wasmPath,
    trust,
    requireAnchor,
    maxAnchorAgeMs,
    people,
    requirePersonSignatures,
    systems,
    requireFactSignatures,
    requireReferences,
    operators,
    requireMigrationApproval,
  });

  for (const hash of report.migrations.largeBatches) {
    console.error(`warning: migration batch ${hash.slice(0, 12)}… approves more than ${LARGE_BATCH} cases; its inclusion paths are long.`);
  }

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const { stdout, stderr } = formatReport(report);
    for (const line of stdout) console.log(line);
    for (const line of stderr) console.error(line);
  }

  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
});
