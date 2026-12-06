/**
 * Trusted keys and their signature algorithms (docs/hashing-spec.md, section 11; since
 * 0.13). Each key the verifier is given names its algorithm; a record carries only a
 * keyId and the signature bytes, so a forged record cannot change what the verifier
 * believes about a key.
 *
 * Key entries, in files and options: `<name>=[<algorithm>:]<base64 public key>`.
 * Without an algorithm the key is Ed25519, as before 0.13.
 */
import { publicKeyProblem, toHex, verifyEd25519 } from "./anchor.js";
import { sha256Hex } from "./spec-hash.js";

/** One entry of the registry (hashing-spec.md, section 11.1). */
export interface SignatureAlgorithm {
  name: string;
  publicKeyLength: number;
  signatureLength: number;
  /**
   * For a composite: the registry names of its components. A key file may not list a
   * composite key and, separately, one of its components (section 11.4).
   */
  components?: string[];
  /** Why a public key of this algorithm must not be trusted, or null. */
  publicKeyProblem(raw: Uint8Array): string | null;
  verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean>;
}

export const SIGNATURE_ALGORITHMS: Readonly<Record<string, SignatureAlgorithm>> = Object.freeze({
  ed25519: {
    name: "ed25519",
    publicKeyLength: 32,
    signatureLength: 64,
    publicKeyProblem,
    verify: verifyEd25519,
  },
});

/** The algorithm a key entry names when it names none. */
export const DEFAULT_ALGORITHM = "ed25519";

/** A key entry with an algorithm this verifier does not know: a usage error (exit code 2). */
export class UnknownAlgorithmError extends Error {
  constructor(
    readonly label: string,
    readonly algorithm: string
  ) {
    super(
      `The key for '${label}' names algorithm '${algorithm}', which this verifier does not know (known: ${Object.keys(SIGNATURE_ALGORITHMS).join(", ")}).`
    );
    this.name = "UnknownAlgorithmError";
  }
}

/** Key material the verifier trusts, whatever it is trusted for. */
export interface KeyMaterial {
  algorithm: string;
  /** Raw public key bytes. */
  publicKey: Uint8Array;
  /** hashing-spec.md, section 11.3. */
  keyId: string;
}

export function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Splits `[<algorithm>:]<base64>`. Base64 has no `:`, so the prefix is unambiguous.
 * Throws UnknownAlgorithmError for an algorithm not in the registry.
 */
export function splitKeyValue(label: string, value: string): { algorithm: string; base64: string } {
  const at = value.indexOf(":");
  if (at < 0) return { algorithm: DEFAULT_ALGORITHM, base64: value };
  const algorithm = value.slice(0, at);
  if (!Object.hasOwn(SIGNATURE_ALGORITHMS, algorithm)) throw new UnknownAlgorithmError(label, algorithm);
  return { algorithm, base64: value.slice(at + 1) };
}

/**
 * keyId (hashing-spec.md, section 11.3): for Ed25519 the hex SHA-256 of the raw key, as
 * before 0.13; for any other algorithm `H({type: "mowa.key/1", alg, publicKey})`, with
 * the public key in base64, so keys of different algorithms never share an id.
 */
export async function keyIdOf(algorithm: string, publicKey: Uint8Array, base64: string): Promise<string> {
  if (algorithm === "ed25519") {
    return toHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", publicKey)));
  }
  return sha256Hex({ type: "mowa.key/1", alg: algorithm, publicKey: base64 });
}

/**
 * Reads one key value (`[<algorithm>:]<base64>`) for `label` (what it is trusted for, used
 * in messages). Throws for unknown algorithms and for keys that must never be trusted.
 */
export async function readKey(label: string, value: string): Promise<KeyMaterial> {
  const { algorithm, base64 } = splitKeyValue(label, value);
  const alg = SIGNATURE_ALGORITHMS[algorithm]!;
  const raw = fromBase64(base64);
  if (!raw || raw.length !== alg.publicKeyLength) {
    throw new Error(`The key for '${label}' is not a base64 ${alg.publicKeyLength}-byte ${algorithm} key.`);
  }
  const problem = alg.publicKeyProblem(raw);
  if (problem) throw new Error(`Refusing to trust the key for '${label}': ${problem}.`);
  return { algorithm, publicKey: raw, keyId: await keyIdOf(algorithm, raw, base64) };
}

/** What a signature check found. */
export type SignatureCheck = "VALID" | "INVALID" | "WRONG_LENGTH";

/** Checks a base64 signature with a trusted key. A value of the wrong length is reported apart: it is malformed, not merely invalid. */
export async function checkSignature(key: KeyMaterial, message: Uint8Array, signature: string): Promise<SignatureCheck> {
  const alg = SIGNATURE_ALGORITHMS[key.algorithm];
  if (!alg) return "INVALID";
  const sig = fromBase64(signature);
  if (!sig || sig.length !== alg.signatureLength) return "WRONG_LENGTH";
  return (await alg.verify(key.publicKey, message, sig)) ? "VALID" : "INVALID";
}

/**
 * Refuses a key list that trusts a composite key and, under the same name, one of its
 * components on its own (hashing-spec.md, section 11.4): the component would accept a
 * signature stripped of the other parts. The registry has no composite yet; this holds
 * the rule for the first one.
 */
export function refuseLoneComponents(keys: Array<KeyMaterial & { name: string }>): void {
  for (const k of keys) {
    const components = SIGNATURE_ALGORITHMS[k.algorithm]?.components ?? [];
    for (const other of keys) {
      if (other !== k && other.name === k.name && components.includes(other.algorithm)) {
        throw new Error(`'${k.name}' is trusted with a ${k.algorithm} key and, separately, a ${other.algorithm} key: a component of a composite is never trusted alone.`);
      }
    }
  }
}
