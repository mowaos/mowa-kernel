// The few Node APIs this package uses, declared here so it builds without @types/node.

interface OutputStream {
  write(text: string): boolean;
  on(event: "error", listener: (err: Error & { code?: string }) => void): void;
}

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  stdin: {
    isTTY?: boolean;
    setEncoding(encoding: string): void;
    setRawMode(mode: boolean): void;
    resume(): void;
    pause(): void;
    on(event: "data", listener: (chunk: string) => void): void;
    on(event: "end", listener: () => void): void;
    off(event: "data", listener: (chunk: string) => void): void;
  };
  stdout: OutputStream & { isTTY?: boolean };
  stderr: OutputStream;
  exit(code?: number): never;
  exitCode: number | undefined;
  emitWarning: (warning: string | Error, ...rest: unknown[]) => void;
  ppid: number;
  getuid?: () => number;
  umask?: (mask: number) => number;
};

interface NodeBytes extends Uint8Array {
  toString(encoding?: "utf8" | "base64" | "hex"): string;
}

declare const Buffer: {
  from(data: string, encoding: "base64" | "base64url" | "utf8"): NodeBytes;
  from(data: Uint8Array): NodeBytes;
  concat(list: Uint8Array[]): NodeBytes;
};

declare module "node:sqlite" {
  export type SqlValue = null | number | bigint | string | Uint8Array;
  export class StatementSync {
    run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: SqlValue[]): Record<string, SqlValue> | undefined;
    all(...params: SqlValue[]): Record<string, SqlValue>[];
  }
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}

declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readFileSync(path: string): NodeBytes;
  export function accessSync(path: string, mode?: number): void;
  export function chmodSync(path: string, mode: number): void;
  export function statSync(path: string): { uid: number; mode: number };
  export const constants: { W_OK: number };
  export function writeFileSync(path: string, data: string, options?: { mode?: number; flag?: string }): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function mkdtempSync(prefix: string): string;
}

declare module "node:child_process" {
  export function execFileSync(file: string, args: string[], options: { encoding: "utf8"; stdio?: unknown }): string;
}

declare module "node:path" {
  export function dirname(p: string): string;
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:crypto" {
  export function randomBytes(size: number): NodeBytes;
  export function createHash(algorithm: "sha256"): { update(data: Uint8Array | string): { digest(encoding: "hex"): string } };
  export interface KeyObject {
    export(options: { format: "jwk" }): { x?: string };
    export(options: { format: "der"; type: "pkcs8" }): NodeBytes;
  }
  export function generateKeyPairSync(type: "ed25519"): { publicKey: KeyObject; privateKey: KeyObject };
  export function createPrivateKey(options: { key: Uint8Array; format: "der"; type: "pkcs8" }): KeyObject;
  export function createPublicKey(key: KeyObject): KeyObject;
  export function sign(algorithm: null, data: Uint8Array, key: KeyObject): NodeBytes;
  export function scryptSync(password: string, salt: Uint8Array, keylen: number, options: { N: number; r: number; p: number; maxmem: number }): NodeBytes;
  interface AuthCipher {
    setAAD(data: Uint8Array): void;
    update(data: Uint8Array): NodeBytes;
    final(): NodeBytes;
  }
  export function createCipheriv(algorithm: "aes-256-gcm", key: Uint8Array, iv: Uint8Array): AuthCipher & { getAuthTag(): NodeBytes };
  export function createDecipheriv(algorithm: "aes-256-gcm", key: Uint8Array, iv: Uint8Array): AuthCipher & { setAuthTag(tag: Uint8Array): void };
}

declare module "node:readline/promises" {
  export function createInterface(options: { input: unknown; output: unknown }): { question(query: string): Promise<string>; close(): void };
}
