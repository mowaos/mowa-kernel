//! MO·WA kernel core: a pure, deterministic reducer.
//!
//! `start(sessionId, event, flow, ctx) -> Commit` creates a session (version 0).
//! `advance(session, event, flow, facts, ctx) -> Commit` is the only other mutation.
//!
//! * No I/O, no clock, no randomness, no floats, no HashMap (see `clippy.toml`).
//! * Handlers run in the host; their outcomes arrive as `CanonicalEvent`s.
//! * The kernel never persists anything. It returns a `Commit` that the host writes
//!   atomically with compare-and-swap on `expected_session_version`.

mod advance;
mod error;
mod guard;
pub mod ids;
mod types;

pub use advance::{advance, start, AdvanceInput, StartInput};
pub use error::KernelError;
pub use guard::{eval_guard, GuardEnv};
pub use ids::{advance_dedup_key, start_dedup_key};
pub use types::*;

/// The kernel release. Recorded on each commit as information, outside every hash.
pub const KERNEL_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The record format this kernel writes (hashing-spec.md, section 9). Covered by every
/// `result_hash`. Changes only when a formula or the meaning of a step changes; a release
/// that changes no decision keeps it.
pub const RECORD_FORMAT: &str = "mowa.record/1-draft.2";
