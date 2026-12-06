#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { trustedKey, type TrustedKey } from "./anchor.js";
import { systemKey, type SystemKey } from "./context-refs.js";
import { refuseLoneComponents } from "./keys.js";
import { personKey, type PersonKey } from "./person.js";
import { formatReport } from "./format.js";
import {
  parseDuration,
  parsePeopleFile,
  parsePeopleSpec,
  parseSystemsFile,
  parseSystemsSpec,
  parseTrustFile,
  parseTrustSpec,
} from "./options.js";
import { verifyBundle } from "./verify.js";

function usage(): void {
  console.error(
    [
      "Usage: mowa-verify <bundle.json | -> [options]",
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
    ].join("\n")
  );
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

function duration(value: string): number {
  try {
    return parseDuration(value);
  } catch (err) {
    bail((err as Error).message);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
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

  try {
    refuseLoneComponents(trust.map((k) => ({ ...k, name: k.origin })));
    refuseLoneComponents(people.map((k) => ({ ...k, name: k.actorId })));
    refuseLoneComponents(systems.map((k) => ({ ...k, name: k.source })));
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
  });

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
