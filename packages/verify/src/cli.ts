#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { trustedKey, type TrustedKey } from "./anchor.js";
import { formatReport } from "./format.js";
import { verifyBundle } from "./verify.js";

function usage(): void {
  console.error(
    [
      "Usage: mowa-verify <bundle.json | -> [options]",
      "",
      "Options:",
      "  --trust <origin>=<key>      Trust an anchor issuer's Ed25519 key (base64) for one log; repeatable",
      "  --trust <file>              Trust the keys listed in a file, one <origin>=<key> per line",
      "  --require-anchor[=final]    Fail unless every session is anchored (=final: at its last step)",
      "  --max-anchor-age <n><s|m|h|d>  With --require-anchor: fail if a session's newest anchor is older",
      "  --wasm <path>               Path to a custom mowa_wasm.js module",
      "  --json                      Print machine-readable JSON verification report",
      "  -h, --help                  Show this help message",
      "",
      "Exit codes: 0 verified, 1 verification failed, 2 bad input.",
    ].join("\n")
  );
}

function bail(message: string): never {
  console.error(message);
  process.exit(2);
}

/** `<origin>=<base64 key>`; the origin ends at the first '=' (base64 keys end in one). */
function trustEntries(value: string): [string, string][] {
  const lines = existsSync(value)
    ? readFileSync(value, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [value];
  return lines.map((line) => {
    const at = line.indexOf("=");
    if (at <= 0) bail(`--trust expects <origin>=<base64 key> or a file of them, got '${line}'.`);
    return [line.slice(0, at), line.slice(at + 1)];
  });
}

function duration(value: string): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(value);
  if (!m) bail(`--max-anchor-age expects a whole number and a unit (s, m, h, d), such as 30d; got '${value}'.`);
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let target: string | null = null;
  let wasmPath: string | undefined;
  let jsonOut = false;
  let requireAnchor: false | "any" | "final" = false;
  let maxAnchorAgeMs: number | undefined;
  const trustSpecs: [string, string][] = [];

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

  const report = await verifyBundle(parsed, { wasmPath, trust, requireAnchor, maxAnchorAgeMs });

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
