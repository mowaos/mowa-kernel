/**
 * Anchor checks (docs/anchoring.md), written independently of the Rust `mowa-anchor`
 * crate. SHA-256 and Ed25519 come from WebCrypto (Node 22, current browsers). Ed25519
 * inputs that some runtimes accept but the spec forbids (non-canonical encodings,
 * small-order keys and R values, S >= L) are rejected here first, so the result never
 * depends on how strict the runtime is.
 */
import { canon } from "./spec-hash.js";

export const ANCHOR_TYPE = "mowa.anchor/1";
export const CHECKPOINT_TYPE = "mowa.anchor-checkpoint/1";
export const LEAF_TYPE = "mowa.anchor-leaf/1";

export type AnchorCode =
  | "ANCHOR_MALFORMED"
  | "NO_TRUSTED_SIGNATURE"
  | "SIGNATURE_INVALID"
  | "INCLUSION_PROOF_INVALID"
  | "ANCHOR_MISMATCH";

export class AnchorCheckError extends Error {
  constructor(
    readonly code: AnchorCode,
    message: string
  ) {
    super(message);
    this.name = "AnchorCheckError";
  }
}

/** A key the verifier trusts for one log. Never taken from the bundle. */
export interface TrustedKey {
  origin: string;
  /** Raw 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
  /** Lowercase hex SHA-256 of `publicKey`. */
  keyId: string;
}

export interface AnchorCheckpoint {
  type: string;
  origin: string;
  treeSize: number;
  rootHash: string;
  time: number;
}

export interface Anchor {
  type: string;
  sessionId: string;
  version: number;
  resultHash: string;
  leafIndex: number;
  inclusionPath: string[];
  checkpoint: AnchorCheckpoint;
  signatures: { keyId: string; signature: string }[];
}

const utf8 = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("WebCrypto (crypto.subtle) is not available in this runtime.");
  return s;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", concat(...parts)));
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function fromBase64(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- RFC 9162, section 2.1 -------------------------------------------------------

export const leafHash = (data: Uint8Array) => sha256(Uint8Array.of(0x00), data);
const nodeHash = (l: Uint8Array, r: Uint8Array) => sha256(Uint8Array.of(0x01), l, r);

/** The bytes of a leaf: its canonical JSON (docs/anchoring.md, section 2). */
export function leafBytes(sessionId: string, version: number, resultHash: string): Uint8Array {
  return utf8.encode(canon({ type: LEAF_TYPE, sessionId, version, resultHash }));
}

/** The root of the tree over `leaves` (leaf bytes, in order). */
export async function treeRoot(leaves: Uint8Array[]): Promise<Uint8Array> {
  if (leaves.length === 0) return sha256();
  if (leaves.length === 1) return leafHash(leaves[0]!);
  let k = 1;
  while (k * 2 < leaves.length) k *= 2;
  return nodeHash(await treeRoot(leaves.slice(0, k)), await treeRoot(leaves.slice(k)));
}

/**
 * The inclusion path of leaf `index` in the tree over `leaves` (leaf bytes, in order),
 * per RFC 9162, section 2.1.3.1: what an issuer puts in an anchor's `inclusionPath`
 * (as lowercase hex, see `toHex`). Throws if `index` is outside the tree.
 */
export async function inclusionPath(index: number, leaves: Uint8Array[]): Promise<Uint8Array[]> {
  if (!Number.isSafeInteger(index) || index < 0 || index >= leaves.length) {
    throw new RangeError(`Leaf index ${index} is outside a tree of ${leaves.length} leaves.`);
  }
  const path: Uint8Array[] = [];
  const walk = async (m: number, part: Uint8Array[]): Promise<void> => {
    if (part.length <= 1) return;
    let k = 1;
    while (k * 2 < part.length) k *= 2;
    if (m < k) {
      await walk(m, part.slice(0, k));
      path.push(await treeRoot(part.slice(k)));
    } else {
      await walk(m - k, part.slice(k));
      path.push(await treeRoot(part.slice(0, k)));
    }
  };
  await walk(index, leaves);
  return path;
}

/** RFC 9162, section 2.1.3.2. */
export async function verifyInclusion(
  index: number,
  size: number,
  leaf: Uint8Array,
  path: Uint8Array[],
  root: Uint8Array
): Promise<boolean> {
  if (index >= size) return false;
  // Indices fit in 2^53, beyond 32-bit shifts: use division, not >>.
  let fn = index;
  let sn = size - 1;
  let r = leaf;
  for (const p of path) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = await nodeHash(p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      r = await nodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && toHex(r) === toHex(root);
}

// ---- Ed25519 encodings (RFC 8032), checked with BigInt -----------------------------

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const mod = (a: bigint) => ((a % P) + P) % P;
function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b = mod(b);
  while (e > 0n) {
    if (e & 1n) r = mod(r * b);
    b = mod(b * b);
    e >>= 1n;
  }
  return r;
}
const inv = (a: bigint) => pow(a, P - 2n);
const D = mod(-121665n * inv(121666n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

function littleEndian(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(bytes[i]!);
  return n;
}

/** Decodes a point; null if the encoding is not canonical or not on the curve. */
function decodePoint(bytes: Uint8Array): [bigint, bigint] | null {
  if (bytes.length !== 32) return null;
  const n = littleEndian(bytes);
  const sign = n >> 255n;
  const y = n & ((1n << 255n) - 1n);
  if (y >= P) return null;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  let x = mod(u * pow(v, 3n) * pow(u * pow(v, 7n), (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === mod(-u)) x = mod(x * SQRT_M1);
  else if (vx2 !== u) return null;
  if (x === 0n && sign === 1n) return null;
  if ((x & 1n) !== sign) x = mod(-x);
  return [x, y];
}

function add([x1, y1]: [bigint, bigint], [x2, y2]: [bigint, bigint]): [bigint, bigint] {
  const t = mod(D * x1 * x2 * y1 * y2);
  return [mod((x1 * y2 + y1 * x2) * inv(1n + t)), mod((y1 * y2 + x1 * x2) * inv(1n - t))];
}

/** True if the point has order 1, 2, 4 or 8: [8]P is the identity. */
function isSmallOrder(p: [bigint, bigint]): boolean {
  let q = p;
  for (let i = 0; i < 3; i += 1) q = add(q, q);
  return q[0] === 0n && q[1] === 1n;
}

/** Why a public key cannot be trusted, or null if it can. */
export function publicKeyProblem(raw: Uint8Array): string | null {
  const point = decodePoint(raw);
  if (!point) return "not a canonical Ed25519 public key";
  if (isSmallOrder(point)) return "small-order public key";
  return null;
}

/**
 * Trust `publicKey` (base64, raw 32 bytes) for checkpoints of `origin`. Throws for
 * keys that must never be trusted: wrong length, non-canonical, or of small order.
 */
export async function trustedKey(origin: string, publicKey: string): Promise<TrustedKey> {
  const raw = fromBase64(publicKey);
  if (!origin) throw new Error("A trusted key needs an origin (the log it is trusted for).");
  if (!raw || raw.length !== 32) throw new Error(`Trusted key for '${origin}' is not a base64 32-byte Ed25519 key.`);
  const problem = publicKeyProblem(raw);
  if (problem) throw new Error(`Refusing to trust the key for '${origin}': ${problem}.`);
  return { origin, publicKey: raw, keyId: toHex(await sha256(raw)) };
}

/** Strict Ed25519 verification: canonical S < L, canonical R not of small order. */
export async function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (signature.length !== 64) return false;
  const s = littleEndian(signature.subarray(32));
  if (s >= L) return false;
  const r = decodePoint(signature.subarray(0, 32));
  if (!r || isSmallOrder(r)) return false;
  const k = await subtle().importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return subtle().verify({ name: "Ed25519" }, k, signature, message);
}

const verifySignature = (key: TrustedKey, message: Uint8Array, signature: Uint8Array) =>
  verifyEd25519(key.publicKey, message, signature);

// ---- the anchor checks, in the order of docs/anchoring.md, section 6 ---------------

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isIndex = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** Checks an entry's shape; throws ANCHOR_MALFORMED. */
export function parseAnchor(x: unknown): Anchor {
  const bad = (why: string): never => {
    throw new AnchorCheckError("ANCHOR_MALFORMED", `Anchor is malformed: ${why}.`);
  };
  if (!isObject(x)) bad("not an object");
  const a = x as Record<string, unknown>;
  if (a.type !== ANCHOR_TYPE) bad(`type must be '${ANCHOR_TYPE}'`);
  if (typeof a.sessionId !== "string" || !a.sessionId) bad("sessionId must be a non-empty string");
  if (!isIndex(a.version)) bad("version must be a non-negative safe integer");
  if (typeof a.resultHash !== "string" || !HEX64.test(a.resultHash)) bad("resultHash must be 64 lowercase hex characters");
  if (!isIndex(a.leafIndex)) bad("leafIndex must be a non-negative safe integer");
  if (!Array.isArray(a.inclusionPath) || !a.inclusionPath.every((h) => typeof h === "string")) bad("inclusionPath must be an array of hex strings");
  const cp = a.checkpoint;
  if (!isObject(cp)) bad("checkpoint must be an object");
  const c = cp as Record<string, unknown>;
  if (c.type !== CHECKPOINT_TYPE) bad(`checkpoint type must be '${CHECKPOINT_TYPE}'`);
  if (typeof c.origin !== "string" || !c.origin) bad("checkpoint origin must be a non-empty string");
  if (!isIndex(c.treeSize)) bad("checkpoint treeSize must be a non-negative safe integer");
  if (typeof c.rootHash !== "string" || !HEX64.test(c.rootHash)) bad("checkpoint rootHash must be 64 lowercase hex characters");
  if (!isIndex(c.time)) bad("checkpoint time must be a non-negative safe integer");
  if (Object.keys(c).some((k) => !["type", "origin", "treeSize", "rootHash", "time"].includes(k))) bad("checkpoint has unknown fields");
  if (!Array.isArray(a.signatures) || !a.signatures.every((s) => isObject(s) && typeof s.keyId === "string" && typeof s.signature === "string")) {
    bad("signatures must be an array of { keyId, signature }");
  }
  return x as unknown as Anchor;
}

/**
 * Steps 1 and 2: a valid signature by a key trusted for the checkpoint's origin, then
 * the leaf's inclusion under the checkpoint's root. Step 3 (the bundle's own step) is
 * the caller's. Throws an AnchorCheckError; resolves to the keyIds that signed.
 */
export async function checkAnchor(anchor: Anchor, trust: TrustedKey[]): Promise<string[]> {
  const cp = anchor.checkpoint;
  const message = utf8.encode(canon(cp));
  const signers: string[] = [];
  for (const s of anchor.signatures) {
    const key = trust.find((t) => t.keyId === s.keyId && t.origin === cp.origin);
    if (!key) continue;
    const sig = fromBase64(s.signature);
    if (!sig || !(await verifySignature(key, message, sig))) {
      throw new AnchorCheckError("SIGNATURE_INVALID", `Signature by trusted key ${s.keyId.slice(0, 8)}… does not verify.`);
    }
    signers.push(s.keyId);
  }
  if (signers.length === 0) {
    throw new AnchorCheckError("NO_TRUSTED_SIGNATURE", `No signature by a key trusted for '${cp.origin}'.`);
  }
  await checkInclusion(anchor);
  return signers;
}

/**
 * Step 2 alone: the anchor's leaf leads to its checkpoint's root. Needs no trusted key,
 * so it proves only that the anchor is internally consistent, not who issued it.
 */
export async function checkInclusion(anchor: Anchor): Promise<void> {
  const cp = anchor.checkpoint;
  const inclusionFail = () =>
    new AnchorCheckError("INCLUSION_PROOF_INVALID", "The anchor's leaf does not lead to the checkpoint's root.");
  if (anchor.leafIndex >= cp.treeSize || !anchor.inclusionPath.every((h) => HEX64.test(h))) throw inclusionFail();
  const leaf = await leafHash(leafBytes(anchor.sessionId, anchor.version, anchor.resultHash));
  const ok = await verifyInclusion(anchor.leafIndex, cp.treeSize, leaf, anchor.inclusionPath.map(fromHex), fromHex(cp.rootHash));
  if (!ok) throw inclusionFail();
}
