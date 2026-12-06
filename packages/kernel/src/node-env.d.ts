// Minimal Node typings so the package builds without @types/node.
declare module "node:module" {
  export function createRequire(url: string): (id: string) => unknown;
}
declare module "node:fs" {
  export function readFileSync(path: URL): Uint8Array;
}
declare module "node:crypto" {
  interface Hash {
    update(data: Uint8Array): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): Hash;
}
