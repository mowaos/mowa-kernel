#!/usr/bin/env bash
# Version independence (hashing-spec.md, section 9.2): a release that keeps the record
# format changes no hash. This builds the same source under another package version and
# runs the native vector tests, which compare every commit with docs/vectors apart from
# `kernelVersion`, and check that `kernelVersion` is the version built. If the version
# number reached any hash, a vector would no longer match.
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n1)
other="${MOWA_OTHER_VERSION:-99.0.0}"
if [ "$version" = "$other" ]; then
  echo "The other version must differ from $version." >&2
  exit 1
fi

# A fixed place under target/: test binaries embed their source path (CARGO_MANIFEST_DIR),
# so a cached build must find its copy where it was made. Its own target directory keeps
# the two builds apart.
base="$PWD/target/version-independence"
work="$base/src"
rm -rf "$work"
mkdir -p "$work"
# The tracked and untracked source, as it stands (not target/ or node_modules/).
git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$work"

cd "$work"
sed -i "s/^version = \"$version\"/version = \"$other\"/; s/version = \"=$version\"/version = \"=$other\"/g" Cargo.toml
grep -q "^version = \"$other\"" Cargo.toml || { echo "Could not set the version to $other." >&2; exit 1; }
cargo update --workspace --offline --quiet

export CARGO_TARGET_DIR="$base/target"
cargo test -p mowa-core -p mowa-flow -p mowa-wasm --locked --offline --quiet
echo "Version independence: the vectors hold under kernel $other as under $version."
