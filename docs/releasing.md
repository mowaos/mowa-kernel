# Releasing

How a version of the kernel and its packages is released. Maintainers follow it in order, and a release is not finished until step 6 passes for every registry.

## What gets released

| Where | What |
|---|---|
| GitHub Release | Built by `.github/workflows/release.yml` from a `v*` tag: the source archive, the WASM builds for web and Node, the `.wasm` file, and `SHA256SUMS` |
| crates.io | `mowa-canon`, `mowa-anchor`, `mowa-flow`, `mowa-core`, `mowa-wasm`, `mowa-kernel` |
| npm | `@mowaos/kernel`, `@mowaos/host-browser`, `@mowaos/verify`, `@mowaos/mcp` |

All crates and npm packages share one version. Crates pin each other exactly (`=X.Y.Z`), and npm packages pin `@mowaos/*` dependencies exactly. `scripts/check-public.sh` enforces this.

## Record formats and releases

Since 0.13 no hash depends on the kernel version. Sessions and audit records carry a **record format** (`format`, [hashing-spec.md](hashing-spec.md), section 9), and `kernelVersion` sits on the commit, outside every hash. So:

- **A release that keeps the format** changes no hash. The spec vectors in `docs/vectors/` stay as they are, and `npm test` checks that the built kernel reproduces every hash in them. Within a format a release may only narrow what it accepts: an input that used to commit may now return an error, never a different commit (hashing-spec.md, section 9.2).
- **A release that changes any decision, hash or formula** introduces a new format. That is a contract change: see [hashing-spec.md](hashing-spec.md) and CONTRIBUTING. The vectors get a new set for the new format, and the old set stays: it moves to `docs/vectors/<format suffix>/` (for draft.1, `docs/vectors/draft.1/`), named as `vectors` in the format's entry in `docs/vectors/reference-kernels.json`, and keeps replaying under that format's reference kernel. The packages ship the older formats' kernels: `packages/kernel/older-kernels.json` (the latest release of each older format, for hosts) and the reference kernels (for `@mowaos/verify`).
- **The first release of a format** is its reference kernel. Verifiers replay every step of that format with it, and its `SHA256SUMS` entry is what they check the reference build against. After publishing it, pin it in `docs/vectors/reference-kernels.json` (format, release, WASM SHA-256).
- **Every release** adds its bundle to the recorded corpus once it is published: `node packages/verify/tests/corpus-scenario.mjs <kernel> docs/vectors/corpus/<version>.json`, where `<kernel>` holds the published `@mowaos/kernel` WASM and Node glue as `mowa_wasm.js` (as `scripts/reference-kernels.mjs` prepares a reference kernel). CI then replays it under the format's reference kernel on every later commit.

Bundles recorded by 0.12.0 or earlier carry no format, and verify only with the release that recorded them: `npx @mowaos/verify@<that version> bundle.json`.

## Steps

1. **Versions.** Set the new version in `Cargo.toml`, the workspace crate pins, the root `package.json`, every `packages/*/package.json`, and their `@mowaos/*` dependencies. If the release introduces a new record format, add its vectors (above); otherwise the vectors don't change. Add a CHANGELOG entry.
2. **Checks.** Run `npm run test:reference`, then `MOWA_REQUIRE_REFERENCE=1 npm test`, `npm run test:version-independence`, `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`, `cargo fmt --all -- --check` and `bash scripts/check-public.sh`. Push, and wait for CI to pass on that commit.
3. **Tag.** Create a signed, annotated tag `vX.Y.Z` on that commit and push it. The Release workflow re-runs the gate, which checks the tag against the version. It then runs the full test suite and publishes the GitHub Release. Nothing is packaged by hand.
4. **crates.io.** Publish in dependency order:
   1. `mowa-canon`
   2. `mowa-anchor` (depends only on `mowa-canon`)
   3. `mowa-flow`
   4. `mowa-core`
   5. `mowa-wasm`
   6. `mowa-kernel`

   Use `cargo publish --locked -p <crate>`. Only `mowa-canon` can be dry-run before the others exist, and `mowa-anchor` once `mowa-canon` is published.
5. **npm.** In each package folder, run `npm test`, which builds the package first. Then run `npm publish --access public`. Publishing does not build anything itself, so publish only what the tests just built. For `@mowaos/kernel` and `@mowaos/verify`, `npm publish` first checks that the package's `.wasm` is the one in the GitHub Release, and stops if it is not. Order: `@mowaos/kernel`, `@mowaos/host-browser`, `@mowaos/verify`, `@mowaos/mcp`. `@mowaos/mcp` pins `@mowaos/verify` exactly, so `verify` must be live first. A version can never be published twice. If one is wrong, release a new version.
6. **Verify from the registries, not from the local tree:**
   - crates.io and npm both report `X.Y.Z` for every package.
   - The `.wasm` in the npm tarballs, in `SHA256SUMS` and in a local build have the same SHA-256. The build is reproducible, and CI checks this.
   - In an empty folder, a bundle made with `npx @mowaos/mcp@X.Y.Z` passes `npx @mowaos/verify@X.Y.Z`.
   - If the release keeps the record format, that bundle also passes the previous version's verifier. If it introduces a new format, the previous verifier refuses it as an unknown format, and nothing else.
7. **Close.** Date the CHANGELOG heading.

## Releasing one npm package without a kernel release

A kernel release that keeps the record format no longer changes any hash, but it still republishes every package. To ship a fix to one package alone:

- Publish the package at its current version, if that version has never been published, and record it in the CHANGELOG with its own dated heading.
- Mark the commit it was published from with a signed annotated tag `<package>-vX.Y.Z`, for example `verify-v0.5.0`. Tags that don't start with `v` don't trigger the Release workflow.

## Tags are permanent

A repository ruleset protects `v*` and `*-v*` tags against deletion, force-push and updates. Check the commit before you push a tag.
