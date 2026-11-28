//! Anchors for MO·WA verification bundles (docs/anchoring.md).
//!
//! An anchor proves that an issuer was shown a session's history up to one version: the
//! session's leaf, its inclusion path in a Merkle tree (RFC 9162, section 2.1), and a
//! signed checkpoint of that tree's root.
//!
//! This crate is pure: no clock, no I/O, no signing. It builds leaves, trees and
//! inclusion paths, and checks anchors. Signature checking needs the `ed25519` feature;
//! without it, [`check_inclusion`] covers step 2 of the verification order only.
//!
//! The kernel crates do not depend on this crate, and it changes no kernel hash.

use std::fmt;

use mowa_canon::{canonical_string, to_value};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

/// A SHA-256 digest.
pub type Digest = [u8; 32];

/// `type` of a leaf (docs/anchoring.md, section 2).
pub const LEAF_TYPE: &str = "mowa.anchor-leaf/1";
/// `type` of a checkpoint (section 4).
pub const CHECKPOINT_TYPE: &str = "mowa.anchor-checkpoint/1";
/// `type` of an anchor in a bundle (section 5).
pub const ANCHOR_TYPE: &str = "mowa.anchor/1";

/// Why an anchor was rejected. The codes are those of docs/anchoring.md, section 6.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnchorError {
    /// The anchor is not well formed: wrong `type`, bad hex, or a value outside the
    /// canonical JSON range.
    Malformed(String),
    /// No signature by a key trusted for the checkpoint's origin.
    NoTrustedSignature,
    /// A signature by a trusted key does not verify.
    SignatureInvalid,
    /// The leaf does not lead to the checkpoint's root.
    InclusionProofInvalid,
}

impl AnchorError {
    /// The error code, as written in reports.
    pub fn code(&self) -> &'static str {
        match self {
            AnchorError::Malformed(_) => "ANCHOR_MALFORMED",
            AnchorError::NoTrustedSignature => "NO_TRUSTED_SIGNATURE",
            AnchorError::SignatureInvalid => "SIGNATURE_INVALID",
            AnchorError::InclusionProofInvalid => "INCLUSION_PROOF_INVALID",
        }
    }
}

impl fmt::Display for AnchorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AnchorError::Malformed(m) => write!(f, "ANCHOR_MALFORMED: {m}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for AnchorError {}

/// A signed tree head (docs/anchoring.md, section 4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkpoint {
    #[serde(rename = "type")]
    pub kind: String,
    pub origin: String,
    pub tree_size: u64,
    pub root_hash: String,
    /// The issuer's clock when it signed, integer milliseconds since the Unix epoch.
    pub time: u64,
}

/// One signature on a checkpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Signature {
    /// Lowercase hex SHA-256 of the raw 32-byte public key.
    pub key_id: String,
    /// The Ed25519 signature, base64.
    pub signature: String,
}

/// One entry of a bundle's `anchors` array (docs/anchoring.md, section 5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Anchor {
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub version: u64,
    pub result_hash: String,
    pub leaf_index: u64,
    pub inclusion_path: Vec<String>,
    pub checkpoint: Checkpoint,
    pub signatures: Vec<Signature>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Leaf<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    session_id: &'a str,
    version: u64,
    result_hash: &'a str,
}

fn canonical<T: Serialize>(t: &T) -> Result<String, AnchorError> {
    to_value(t)
        .map(|v| canonical_string(&v))
        .map_err(|e| AnchorError::Malformed(e.to_string()))
}

/// The bytes of a leaf: its canonical JSON (section 2).
pub fn leaf_bytes(
    session_id: &str,
    version: u64,
    result_hash: &str,
) -> Result<Vec<u8>, AnchorError> {
    parse_digest(result_hash)?;
    let leaf = Leaf {
        kind: LEAF_TYPE,
        session_id,
        version,
        result_hash,
    };
    Ok(canonical(&leaf)?.into_bytes())
}

/// The bytes a checkpoint signature covers: its canonical JSON (section 4).
pub fn checkpoint_bytes(checkpoint: &Checkpoint) -> Result<Vec<u8>, AnchorError> {
    Ok(canonical(checkpoint)?.into_bytes())
}

/// `SHA-256(0x00 || data)`: the hash of a leaf (RFC 9162, section 2.1.1).
pub fn leaf_hash(data: &[u8]) -> Digest {
    let mut h = Sha256::new();
    h.update([0x00]);
    h.update(data);
    h.finalize().into()
}

/// `SHA-256(0x01 || left || right)`: the hash of an inner node.
pub fn node_hash(left: &Digest, right: &Digest) -> Digest {
    let mut h = Sha256::new();
    h.update([0x01]);
    h.update(left);
    h.update(right);
    h.finalize().into()
}

/// The largest power of two smaller than `n` (n > 1).
fn split_point(n: usize) -> usize {
    let mut k = 1;
    while k * 2 < n {
        k *= 2;
    }
    k
}

/// The root of the tree over `leaves` (leaf bytes, in order). The empty tree's root is
/// `SHA-256()`.
pub fn tree_root<L: AsRef<[u8]>>(leaves: &[L]) -> Digest {
    match leaves {
        [] => Sha256::digest([]).into(),
        [only] => leaf_hash(only.as_ref()),
        _ => {
            let (left, right) = leaves.split_at(split_point(leaves.len()));
            node_hash(&tree_root(left), &tree_root(right))
        }
    }
}

/// The inclusion path of leaf `index` (RFC 9162, section 2.1.3.1).
pub fn inclusion_path<L: AsRef<[u8]>>(
    index: usize,
    leaves: &[L],
) -> Result<Vec<Digest>, AnchorError> {
    if index >= leaves.len() {
        return Err(AnchorError::InclusionProofInvalid);
    }
    let mut path = Vec::new();
    collect_path(index, leaves, &mut path);
    Ok(path)
}

fn collect_path<L: AsRef<[u8]>>(index: usize, leaves: &[L], path: &mut Vec<Digest>) {
    if leaves.len() <= 1 {
        return;
    }
    let k = split_point(leaves.len());
    let (left, right) = leaves.split_at(k);
    if index < k {
        collect_path(index, left, path);
        path.push(tree_root(right));
    } else {
        collect_path(index - k, right, path);
        path.push(tree_root(left));
    }
}

/// Checks that `leaf` (a leaf hash) at `index` in a tree of `size` leads to `root`
/// (RFC 9162, section 2.1.3.2).
pub fn verify_inclusion(
    index: u64,
    size: u64,
    leaf: &Digest,
    path: &[Digest],
    root: &Digest,
) -> bool {
    if index >= size {
        return false;
    }
    let (mut fn_, mut sn) = (index, size - 1);
    let mut r = *leaf;
    for p in path {
        if sn == 0 {
            return false;
        }
        if fn_ % 2 == 1 || fn_ == sn {
            r = node_hash(p, &r);
            if fn_ % 2 == 0 {
                while fn_ % 2 == 0 && fn_ != 0 {
                    fn_ >>= 1;
                    sn >>= 1;
                }
            }
        } else {
            r = node_hash(&r, p);
        }
        fn_ >>= 1;
        sn >>= 1;
    }
    sn == 0 && r == *root
}

/// Parses 64 lowercase hex characters.
pub fn parse_digest(hex: &str) -> Result<Digest, AnchorError> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return Err(AnchorError::Malformed(format!(
            "expected 64 hex characters, got {}",
            bytes.len()
        )));
    }
    let mut out = [0u8; 32];
    for (o, pair) in out.iter_mut().zip(bytes.chunks_exact(2)) {
        let [hi, lo] = pair else {
            return Err(AnchorError::Malformed("odd hex length".into()));
        };
        *o = (nibble(*hi)? << 4) | nibble(*lo)?;
    }
    Ok(out)
}

fn nibble(c: u8) -> Result<u8, AnchorError> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        _ => Err(AnchorError::Malformed(
            "hex must be lowercase 0-9a-f".into(),
        )),
    }
}

/// Lowercase hex of a digest.
pub fn to_hex(d: &Digest) -> String {
    fn digit(n: u8) -> char {
        char::from(if n < 10 { b'0' + n } else { b'a' + n - 10 })
    }
    let mut s = String::with_capacity(64);
    for b in d {
        s.push(digit(b >> 4));
        s.push(digit(b & 0x0f));
    }
    s
}

/// `keyId` of a raw Ed25519 public key: lowercase hex SHA-256 of its 32 bytes.
pub fn key_id(public_key: &[u8; 32]) -> String {
    to_hex(&Sha256::digest(public_key).into())
}

fn check_shape(anchor: &Anchor) -> Result<(), AnchorError> {
    if anchor.kind != ANCHOR_TYPE {
        return Err(AnchorError::Malformed(format!(
            "anchor type must be {ANCHOR_TYPE}"
        )));
    }
    if anchor.checkpoint.kind != CHECKPOINT_TYPE {
        return Err(AnchorError::Malformed(format!(
            "checkpoint type must be {CHECKPOINT_TYPE}"
        )));
    }
    parse_digest(&anchor.checkpoint.root_hash)?;
    Ok(())
}

/// Step 2 of docs/anchoring.md, section 6: the anchor's leaf leads to its checkpoint's
/// root. This does not check the signature: see [`check_anchor`] (feature `ed25519`).
pub fn check_inclusion(anchor: &Anchor) -> Result<(), AnchorError> {
    check_shape(anchor)?;
    let cp = &anchor.checkpoint;
    if anchor.leaf_index >= cp.tree_size {
        return Err(AnchorError::InclusionProofInvalid);
    }
    let path = anchor
        .inclusion_path
        .iter()
        .map(|h| parse_digest(h))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| AnchorError::InclusionProofInvalid)?;
    let leaf = leaf_bytes(&anchor.session_id, anchor.version, &anchor.result_hash)?;
    let root = parse_digest(&cp.root_hash)?;
    if verify_inclusion(
        anchor.leaf_index,
        cp.tree_size,
        &leaf_hash(&leaf),
        &path,
        &root,
    ) {
        Ok(())
    } else {
        Err(AnchorError::InclusionProofInvalid)
    }
}

#[cfg(feature = "ed25519")]
mod signatures {
    use base64::Engine as _;
    use ed25519_dalek::{Signature as EdSignature, VerifyingKey};

    use super::{check_inclusion, check_shape, checkpoint_bytes, key_id, Anchor, AnchorError};

    /// A key the verifier trusts, for one log. Trust never comes from the bundle.
    #[derive(Debug, Clone)]
    pub struct TrustedKey {
        origin: String,
        key: VerifyingKey,
        key_id: String,
    }

    impl TrustedKey {
        /// Trust `public_key` (raw 32 bytes) for checkpoints of `origin`. Refuses keys of
        /// small order, which some verifiers accept trivial signatures from.
        pub fn new(origin: &str, public_key: &[u8; 32]) -> Result<TrustedKey, AnchorError> {
            let key = VerifyingKey::from_bytes(public_key)
                .map_err(|_| AnchorError::Malformed("not an Ed25519 public key".into()))?;
            if key.is_weak() {
                return Err(AnchorError::Malformed(
                    "small-order public key refused".into(),
                ));
            }
            Ok(TrustedKey {
                origin: origin.to_owned(),
                key,
                key_id: key_id(public_key),
            })
        }

        /// The `keyId` signatures from this key carry.
        pub fn key_id(&self) -> &str {
            &self.key_id
        }
    }

    /// Steps 1 and 2 of docs/anchoring.md, section 6, in that order: a valid signature
    /// by a trusted key, then inclusion. Step 3 (the bundle's own step) is the caller's.
    pub fn check_anchor(anchor: &Anchor, trust: &[TrustedKey]) -> Result<(), AnchorError> {
        check_shape(anchor)?;
        let cp = &anchor.checkpoint;
        let message = checkpoint_bytes(cp)?;
        let mut trusted = false;
        for s in &anchor.signatures {
            let Some(key) = trust
                .iter()
                .find(|t| t.key_id == s.key_id && t.origin == cp.origin)
            else {
                continue;
            };
            trusted = true;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&s.signature)
                .map_err(|_| AnchorError::SignatureInvalid)?;
            let signature =
                EdSignature::from_slice(&bytes).map_err(|_| AnchorError::SignatureInvalid)?;
            // verify_strict: rejects non-canonical S and small-order R and keys.
            key.key
                .verify_strict(&message, &signature)
                .map_err(|_| AnchorError::SignatureInvalid)?;
        }
        if !trusted {
            return Err(AnchorError::NoTrustedSignature);
        }
        check_inclusion(anchor)
    }
}

#[cfg(feature = "ed25519")]
pub use signatures::{check_anchor, TrustedKey};

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn split_point_is_the_largest_power_of_two_below_n() {
        for (n, k) in [
            (2, 1),
            (3, 2),
            (4, 2),
            (5, 4),
            (8, 4),
            (9, 8),
            (16, 8),
            (17, 16),
        ] {
            assert_eq!(split_point(n), k, "n = {n}");
        }
    }

    #[test]
    fn hex_round_trip_and_rejects_uppercase() {
        let d = parse_digest(&"ab".repeat(32)).unwrap();
        assert_eq!(to_hex(&d), "ab".repeat(32));
        assert!(parse_digest(&"AB".repeat(32)).is_err());
        assert!(parse_digest("abc").is_err());
    }
}
