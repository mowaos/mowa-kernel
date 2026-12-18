/**
 * Identifiers and reserved context references (since 0.13).
 *
 * - The identifier rule: flow-spec.md, section 2, and kernel-spec.md, section 2.1.
 * - Names starting with `mowa.` are reserved, with fixed value grammars:
 *   docs/context-refs.md, sections 1 and 2.
 *
 * Grammar only: no keys, no hashing. Verifiers check signatures and policy documents.
 */

/** `^[A-Za-z0-9._:\-]{1,128}$`: ASCII, compared byte for byte. */
export const IDENTIFIER = /^[A-Za-z0-9._:\-]{1,128}$/;

export const isIdentifier = (s: unknown): s is string => typeof s === "string" && IDENTIFIER.test(s);

const HEX64 = /^[0-9a-f]{64}$/;
const SEQ = /^(0|[1-9][0-9]*)$/;
/** Standard base64 with padding, non-empty. */
const BASE64 = /^(?=.)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ASCII = /^[\x00-\x7f]*$/;

/** The reserved names of context-refs.md, section 1, other than `mowa.fact.<name>`. */
export const RESERVED_CONTEXT_REFS = [
  "mowa.policy",
  "mowa.facts",
  "mowa.trigger",
  "mowa.auth",
  "mowa.personKey",
  "mowa.personSig",
  "mowa.migration",
] as const;

export const FACT_REF_PREFIX = "mowa.fact.";

/** Splits `k=v;k=v` into ordered pairs, each at its first `=`. Null if a field has no `=`. */
function fields(value: string): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  for (const part of value.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) return null;
    out.push([part.slice(0, i), part.slice(i + 1)]);
  }
  return out;
}

/** Fields in exactly this order, required first then optional, each once. */
function exactFields(
  value: string,
  required: string[],
  optional: string[] = []
): Record<string, string> | null {
  const got = fields(value);
  if (!got) return null;
  const order = [...required, ...optional];
  if (got.length < required.length || got.length > order.length) return null;
  const out: Record<string, string> = {};
  for (const [i, [k, v]] of got.entries()) {
    if (k !== order[i]) return null;
    out[k] = v;
  }
  return out;
}

/**
 * Why a context reference breaks the reserved grammar, or null if it doesn't (or the
 * name is not reserved). Names not starting with `mowa.` belong to the host.
 */
export function contextRefProblem(name: string, value: string): string | null {
  if (!name.startsWith("mowa.")) return null;
  if (!ASCII.test(value)) return "values of reserved names are ASCII";
  if (name.startsWith(FACT_REF_PREFIX)) {
    const fact = name.slice(FACT_REF_PREFIX.length);
    if (!isIdentifier(fact)) return "the fact name breaks the identifier rule";
    const f = exactFields(value, ["src", "v"], ["sig"]);
    if (!f) return "expected src=<source>;v=<logic version>[;sig=<signature>]";
    if (!isIdentifier(f.src) || !isIdentifier(f.v)) return "src and v must match the identifier rule";
    if ("sig" in f && !BASE64.test(f.sig!)) return "sig must be base64 with padding";
    return null;
  }
  switch (name) {
    case "mowa.policy":
      return HEX64.test(value) ? null : "expected 64 lowercase hex";
    case "mowa.facts": {
      const p = value.split(":");
      if (p.length === 2 && p[0] === "file" && HEX64.test(p[1]!)) return null;
      if (p.length === 3 && p[0] === "log" && SEQ.test(p[1]!) && HEX64.test(p[2]!)) return null;
      return "expected file:<sha256> or log:<seq>:<sha256>";
    }
    case "mowa.trigger": {
      const i = value.indexOf(":");
      const kind = value.slice(0, i);
      if (i > 0 && ["timer", "auto", "system"].includes(kind) && isIdentifier(value.slice(i + 1))) return null;
      return "expected timer:<rule>, auto:<rule> or system:<source>";
    }
    case "mowa.auth": {
      if (value === "token" || value === "terminal" || value === "signature") return null;
      const f = exactFields(value, ["link", "by"]);
      if (f && isIdentifier(f.link) && isIdentifier(f.by)) return null;
      return "expected token, link=<prefix>;by=<actor id>, terminal or signature";
    }
    case "mowa.personKey":
      return HEX64.test(value) ? null : "expected a keyId: 64 lowercase hex";
    case "mowa.personSig":
      return BASE64.test(value) ? null : "expected base64 with padding";
    case "mowa.migration": {
      const f = exactFields(value, ["batch", "leaf", "path"]);
      const path = f ? (f.path === "" ? [] : f.path!.split(".")) : [];
      if (
        f &&
        HEX64.test(f.batch!) &&
        SEQ.test(f.leaf!) &&
        Number.isSafeInteger(Number(f.leaf)) &&
        path.length <= 64 &&
        path.every((h) => HEX64.test(h))
      ) {
        return null;
      }
      return "expected batch=<64 hex>;leaf=<index>;path=<64 hex>.<64 hex>… (empty for a batch of one)";
    }
    default:
      return "not a reserved name (context-refs.md, section 1)";
  }
}
