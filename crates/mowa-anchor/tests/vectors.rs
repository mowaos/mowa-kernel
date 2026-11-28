//! docs/vectors/anchor.json against this crate: the RFC 6962 cross-check first, then the
//! MO·WA leaves, tree, inclusion paths, anchors, negative cases and Ed25519 edge cases.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic
)]

use std::path::PathBuf;

use mowa_anchor::{
    check_inclusion, inclusion_path, leaf_bytes, leaf_hash, parse_digest, to_hex, tree_root,
    verify_inclusion, Anchor, AnchorError,
};
use proptest::prelude::*;
use serde_json::Value;

fn vectors() -> Value {
    let path: PathBuf = [
        env!("CARGO_MANIFEST_DIR"),
        "..",
        "..",
        "docs",
        "vectors",
        "anchor.json",
    ]
    .iter()
    .collect();
    let text =
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn rfc6962_reference_roots() {
    let v = vectors();
    let leaves: Vec<Vec<u8>> = v["rfc6962CrossCheck"]["leaves"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| unhex(h.as_str().unwrap()))
        .collect();
    let roots = v["rfc6962CrossCheck"]["roots"].as_array().unwrap();
    assert_eq!(leaves.len(), 8);
    for n in 1..=leaves.len() {
        let tree = &leaves[..n];
        let root = tree_root(tree);
        assert_eq!(
            to_hex(&root),
            roots[n - 1].as_str().unwrap(),
            "root of the first {n} leaves"
        );
        for (m, leaf) in tree.iter().enumerate() {
            let path = inclusion_path(m, tree).unwrap();
            assert!(
                verify_inclusion(m as u64, n as u64, &leaf_hash(leaf), &path, &root),
                "leaf {m} of {n}"
            );
        }
    }
    assert_eq!(
        to_hex(&tree_root::<Vec<u8>>(&[])),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

#[test]
fn leaves_tree_and_anchors() {
    let v = vectors();
    let entries = v["entries"].as_array().unwrap();
    let leaves: Vec<Vec<u8>> = entries
        .iter()
        .map(|e| {
            leaf_bytes(
                e["sessionId"].as_str().unwrap(),
                e["version"].as_u64().unwrap(),
                e["resultHash"].as_str().unwrap(),
            )
            .unwrap()
        })
        .collect();
    for (i, leaf) in leaves.iter().enumerate() {
        assert_eq!(
            to_hex(&leaf_hash(leaf)),
            v["leafHashes"][i].as_str().unwrap(),
            "leaf hash {i}"
        );
    }
    let root = tree_root(&leaves);
    assert_eq!(to_hex(&root), v["checkpoint"]["rootHash"].as_str().unwrap());
    let checkpoint: mowa_anchor::Checkpoint =
        serde_json::from_value(v["checkpoint"].clone()).unwrap();
    assert_eq!(
        String::from_utf8(mowa_anchor::checkpoint_bytes(&checkpoint).unwrap()).unwrap(),
        v["checkpointSignedBytes"].as_str().unwrap(),
        "checkpoint signed bytes"
    );
    for (i, a) in v["anchors"].as_array().unwrap().iter().enumerate() {
        let anchor: Anchor = serde_json::from_value(a.clone()).unwrap();
        let path: Vec<String> = inclusion_path(i, &leaves)
            .unwrap()
            .iter()
            .map(to_hex)
            .collect();
        assert_eq!(
            path, anchor.inclusion_path,
            "generated path {i} equals the vector's"
        );
        check_inclusion(&anchor).unwrap_or_else(|e| panic!("anchor {i}: {e}"));
    }
}

/// Without signature checking, the negative cases that break inclusion must fail it.
#[test]
fn negative_cases_inclusion_only() {
    let v = vectors();
    for c in v["negative"].as_array().unwrap() {
        if c["expect"] != "INCLUSION_PROOF_INVALID" {
            continue;
        }
        let anchor: Anchor = serde_json::from_value(c["anchor"].clone()).unwrap();
        assert_eq!(
            check_inclusion(&anchor),
            Err(AnchorError::InclusionProofInvalid),
            "{}",
            c["name"]
        );
    }
}

#[test]
fn malformed_anchors_are_refused() {
    let v = vectors();
    let mut a = v["anchors"][0].clone();
    a["type"] = "mowa.anchor/2".into();
    let anchor: Anchor = serde_json::from_value(a).unwrap();
    assert_eq!(
        check_inclusion(&anchor).unwrap_err().code(),
        "ANCHOR_MALFORMED"
    );
    let mut b = v["anchors"][0].clone();
    b["resultHash"] = Value::String(b["resultHash"].as_str().unwrap().to_uppercase());
    let anchor: Anchor = serde_json::from_value(b).unwrap();
    assert_eq!(
        check_inclusion(&anchor).unwrap_err().code(),
        "ANCHOR_MALFORMED"
    );
    let mut c = v["anchors"][0].clone();
    c["version"] = Value::from(9_007_199_254_740_992_u64); // 2^53: outside canonical JSON
    let anchor: Anchor = serde_json::from_value(c).unwrap();
    assert_eq!(
        check_inclusion(&anchor).unwrap_err().code(),
        "ANCHOR_MALFORMED"
    );
    let mut d = v["anchors"][0].clone();
    d["extra"] = Value::Bool(true);
    assert!(
        serde_json::from_value::<Anchor>(d).is_err(),
        "unknown fields are refused"
    );
}

#[cfg(feature = "ed25519")]
mod signatures {
    use super::*;
    use base64::Engine as _;
    use mowa_anchor::{check_anchor, key_id, TrustedKey};

    fn b64(s: &str) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD.decode(s).unwrap()
    }

    fn trust(v: &Value) -> Vec<TrustedKey> {
        let key: [u8; 32] = b64(v["testKey"]["trust"]["publicKey"].as_str().unwrap())
            .try_into()
            .unwrap();
        assert_eq!(key_id(&key), v["testKey"]["keyId"].as_str().unwrap());
        vec![TrustedKey::new(v["testKey"]["trust"]["origin"].as_str().unwrap(), &key).unwrap()]
    }

    #[test]
    fn anchors_verify() {
        let v = vectors();
        let t = trust(&v);
        for a in v["anchors"].as_array().unwrap() {
            let anchor: Anchor = serde_json::from_value(a.clone()).unwrap();
            check_anchor(&anchor, &t).unwrap();
        }
        assert!(
            check_anchor(
                &serde_json::from_value(v["anchors"][0].clone()).unwrap(),
                &[]
            )
            .is_err(),
            "no keys, no trust"
        );
    }

    #[test]
    fn every_negative_case_gets_its_code() {
        let v = vectors();
        let t = trust(&v);
        let cases = v["negative"].as_array().unwrap();
        assert_eq!(cases.len(), 11);
        for c in cases {
            let anchor: Anchor = serde_json::from_value(c["anchor"].clone()).unwrap();
            let got = check_anchor(&anchor, &t).unwrap_err();
            assert_eq!(got.code(), c["expect"].as_str().unwrap(), "{}", c["name"]);
        }
    }

    #[test]
    fn ed25519_edge_cases_are_rejected() {
        let v = vectors();
        let cases = v["ed25519Edge"]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for c in cases {
            let key: [u8; 32] = b64(c["publicKey"].as_str().unwrap()).try_into().unwrap();
            let sig = ed25519_dalek::Signature::from_slice(&b64(c["signature"].as_str().unwrap()))
                .unwrap();
            let msg = c["message"].as_str().unwrap().as_bytes();
            let accepted = match TrustedKey::new("edge", &key) {
                Err(_) => false, // small-order key: refused before any signature is checked
                Ok(_) => ed25519_dalek::VerifyingKey::from_bytes(&key)
                    .unwrap()
                    .verify_strict(msg, &sig)
                    .is_ok(),
            };
            assert!(!accepted, "{}", c["name"]);
        }
    }
}

proptest! {
    /// Every generated path verifies, and changing any byte of the leaf, the path or
    /// the root, or the leaf's position, makes it fail.
    #[test]
    fn generated_paths_verify_and_any_change_fails(
        leaves in prop::collection::vec(prop::collection::vec(any::<u8>(), 0..16), 1..40),
        pick in any::<prop::sample::Index>(),
        flip in any::<prop::sample::Index>(),
    ) {
        let n = leaves.len();
        let i = pick.index(n);
        let root = tree_root(&leaves);
        let path = inclusion_path(i, &leaves).unwrap();
        let leaf = leaf_hash(&leaves[i]);
        prop_assert!(verify_inclusion(i as u64, n as u64, &leaf, &path, &root));

        let mut bad_leaf = leaf;
        bad_leaf[flip.index(32)] ^= 1;
        prop_assert!(!verify_inclusion(i as u64, n as u64, &bad_leaf, &path, &root));
        let mut bad_root = root;
        bad_root[flip.index(32)] ^= 1;
        prop_assert!(!verify_inclusion(i as u64, n as u64, &leaf, &path, &bad_root));
        if !path.is_empty() {
            let mut bad_path = path.clone();
            let k = flip.index(bad_path.len());
            bad_path[k][flip.index(32)] ^= 1;
            prop_assert!(!verify_inclusion(i as u64, n as u64, &leaf, &bad_path, &root));
            prop_assert!(!verify_inclusion(i as u64, n as u64, &leaf, &path[1..], &root));
        }
        if n > 1 && leaves[(i + 1) % n] != leaves[i] {
            prop_assert!(!verify_inclusion(((i + 1) % n) as u64, n as u64, &leaf, &path, &root));
        }
    }

    #[test]
    fn hex_round_trips(bytes in any::<[u8; 32]>()) {
        prop_assert_eq!(parse_digest(&to_hex(&bytes)).unwrap(), bytes);
    }
}
