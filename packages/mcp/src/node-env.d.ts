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
    on(event: "data", listener: (chunk: string) => void): void;
    on(event: "end", listener: () => void): void;
  };
  stdout: OutputStream & { isTTY?: boolean };
  stderr: OutputStream;
  exit(code?: number): never;
  exitCode: number | undefined;
  emitWarning: (warning: string | Error, ...rest: unknown[]) => void;
  getuid?: () => number;
};

interface NodeBytes extends Uint8Array {
  toString(encoding?: "utf8"): string;
}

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
  export function statSync(path: string): { uid: number };
  export const constants: { W_OK: number };
  export function writeFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function mkdtempSync(prefix: string): string;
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
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
  export function createHash(algorithm: "sha256"): { update(data: Uint8Array | string): { digest(encoding: "hex"): string } };
}

declare module "node:readline/promises" {
  export function createInterface(options: { input: unknown; output: unknown }): { question(query: string): Promise<string>; close(): void };
}
