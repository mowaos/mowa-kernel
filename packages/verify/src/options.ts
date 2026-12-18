/** Parsing shared by mowa-verify and mowa-mcp verify. Pure: callers read any files. */

/**
 * One `<origin>=<base64 key>` entry. The origin ends at the first '=', since base64
 * keys end in one.
 */
export function parseTrustSpec(line: string): [origin: string, publicKey: string] {
  const at = line.indexOf("=");
  if (at <= 0) throw new Error(`--trust expects <origin>=<base64 key> or a file of them, got '${line}'.`);
  return [line.slice(0, at), line.slice(at + 1)];
}

/** The entries of a trust file: one per line; blank lines and lines starting with # are skipped. */
export function parseTrustFile(text: string): [origin: string, publicKey: string][] {
  return lines(text).map(parseTrustSpec);
}

/** One `<actor id>=[<algorithm>:]<base64 key>` entry, such as `person:alice=MCow…`. */
export function parsePeopleSpec(line: string): [actorId: string, publicKey: string] {
  const at = line.indexOf("=");
  if (at <= 0) throw new Error(`--people expects <actor id>=<base64 key> or a file of them, got '${line}'.`);
  return [line.slice(0, at), line.slice(at + 1)];
}

/** The entries of a people file, one per line, as in a trust file. */
export function parsePeopleFile(text: string): [actorId: string, publicKey: string][] {
  return lines(text).map(parsePeopleSpec);
}

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** One `<source>=[<algorithm>:]<base64 key>` entry: a fact source's key (context-refs.md, section 5). */
export function parseSystemsSpec(line: string): [source: string, publicKey: string] {
  const at = line.indexOf("=");
  if (at <= 0) throw new Error(`--systems expects <source>=<key> or a file of them, got '${line}'.`);
  return [line.slice(0, at), line.slice(at + 1)];
}

/** The entries of a systems file, one per line, as in a trust file. */
export function parseSystemsFile(text: string): [source: string, publicKey: string][] {
  return lines(text).map(parseSystemsSpec);
}

/** One `<operator id>=[<algorithm>:]<base64 key>` entry: an operator's key, for migration batches (since 0.15). */
export function parseOperatorsSpec(line: string): [operatorId: string, publicKey: string] {
  const at = line.indexOf("=");
  if (at <= 0) throw new Error(`--operators expects <operator id>=<key> or a file of them, got '${line}'.`);
  return [line.slice(0, at), line.slice(at + 1)];
}

/** The entries of an operators file, one per line, as in a trust file. */
export function parseOperatorsFile(text: string): [operatorId: string, publicKey: string][] {
  return lines(text).map(parseOperatorsSpec);
}

/** `<whole number><s|m|h|d>`, such as 30d, in milliseconds. */
export function parseDuration(value: string): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(value);
  if (!m) throw new Error(`--max-anchor-age expects a whole number and a unit (s, m, h, d), such as 30d; got '${value}'.`);
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}
