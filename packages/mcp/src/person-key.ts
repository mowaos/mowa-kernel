// A person's signing key (docs/person-signatures.md). The private key is kept in a file
// encrypted under a passphrase (scrypt, then AES-256-GCM), so an agent that can read the
// file still cannot sign: it would need the passphrase, which the person types at a
// terminal. The public key goes in the people file of the host and of every verifier.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  type KeyObject,
} from "node:crypto";

export const PERSON_KEY_FILE_TYPE = "mowa.person-key/1";
const SCRYPT = { N: 1 << 17, r: 8, p: 1 };
/** Shortest passphrase accepted when a key is created. */
export const MIN_PASSPHRASE = 12;

export interface PersonKeyFile {
  type: typeof PERSON_KEY_FILE_TYPE;
  actorId: string;
  /** Raw 32-byte Ed25519 public key, base64. */
  publicKey: string;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "aes-256-gcm"; iv: string; tag: string };
  /** The private key (PKCS #8 DER), encrypted. */
  data: string;
}

/** Signs for one person. `sign` returns a base64 Ed25519 signature. */
export interface PersonSigner {
  actorId: string;
  /** Lowercase hex SHA-256 of the raw public key. */
  keyId: string;
  sign(message: Uint8Array): string;
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** The base64 raw public key and its keyId. */
function publicParts(key: KeyObject): { publicKey: string; keyId: string } {
  const x = key.export({ format: "jwk" }).x as string;
  const raw = Buffer.from(x, "base64url");
  return { publicKey: raw.toString("base64"), keyId: createHash("sha256").update(raw).digest("hex") };
}

function derive(passphrase: string, kdf: PersonKeyFile["kdf"]): NodeBytes {
  return scryptSync(passphrase.normalize("NFC"), Buffer.from(kdf.salt, "base64"), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r,
  });
}

/** What the cipher authenticates besides the key: who it is for, and the public half. */
const aad = (file: Pick<PersonKeyFile, "actorId" | "publicKey">) => Buffer.from(`${PERSON_KEY_FILE_TYPE}\n${file.actorId}\n${file.publicKey}`, "utf8");

/** A new key for `actorId`, encrypted under `passphrase`. */
export function createPersonKey(actorId: string, passphrase: string): PersonKeyFile {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`The passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const kdf = { name: "scrypt" as const, ...SCRYPT, salt: b64(randomBytes(16)) };
  const iv = randomBytes(12);
  const pub = publicParts(publicKey).publicKey;
  const cipher = createCipheriv("aes-256-gcm", derive(passphrase, kdf), iv);
  cipher.setAAD(aad({ actorId, publicKey: pub }));
  const data = Buffer.concat([cipher.update(privateKey.export({ format: "der", type: "pkcs8" })), cipher.final()]);
  return {
    type: PERSON_KEY_FILE_TYPE,
    actorId,
    publicKey: pub,
    kdf,
    cipher: { name: "aes-256-gcm", iv: b64(iv), tag: b64(cipher.getAuthTag()) },
    data: b64(data),
  };
}

/** Checks a key file's shape; throws with a plain reason. */
export function parsePersonKeyFile(text: string): PersonKeyFile {
  let f: PersonKeyFile;
  try {
    f = JSON.parse(text) as PersonKeyFile;
  } catch {
    throw new Error("not a person key file (not JSON)");
  }
  const ok =
    f?.type === PERSON_KEY_FILE_TYPE &&
    typeof f.actorId === "string" &&
    typeof f.publicKey === "string" &&
    f.kdf?.name === "scrypt" &&
    [f.kdf.N, f.kdf.r, f.kdf.p].every((n) => Number.isSafeInteger(n) && n > 0) &&
    f.kdf.N <= 1 << 20 &&
    typeof f.kdf.salt === "string" &&
    f.cipher?.name === "aes-256-gcm" &&
    typeof f.cipher.iv === "string" &&
    typeof f.cipher.tag === "string" &&
    typeof f.data === "string";
  if (!ok) throw new Error(`not a ${PERSON_KEY_FILE_TYPE} file`);
  return f;
}

/** The trust line for a people file: `<actor id>=<base64 public key>`. */
export const trustLine = (f: PersonKeyFile) => `${f.actorId}=${f.publicKey}`;

/** Decrypts the key with `passphrase`. Throws if the passphrase is wrong or the file was changed. */
export function unlockPersonKey(file: PersonKeyFile, passphrase: string): PersonSigner {
  let der: NodeBytes;
  try {
    const decipher = createDecipheriv("aes-256-gcm", derive(passphrase, file.kdf), Buffer.from(file.cipher.iv, "base64"));
    decipher.setAAD(aad(file));
    decipher.setAuthTag(Buffer.from(file.cipher.tag, "base64"));
    der = Buffer.concat([decipher.update(Buffer.from(file.data, "base64")), decipher.final()]);
  } catch {
    throw new Error("wrong passphrase, or the key file was changed");
  }
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const { publicKey, keyId } = publicParts(createPublicKey(key));
  if (publicKey !== file.publicKey) throw new Error("the key file's public key does not match its private key");
  return { actorId: file.actorId, keyId, sign: (message) => b64(sign(null, message, key)) };
}
