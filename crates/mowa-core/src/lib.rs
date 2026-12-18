//! MO·WA kernel core: a pure, deterministic reducer.
//!
//! `start(sessionId, event, flow, ctx) -> Commit` creates a session (version 0).
//! `advance(session, event, flow, facts, ctx) -> Commit` moves it one step.
//! `migrate(session, event, oldFlow, newFlow, mapping, ctx) -> Commit` moves an open
//! session to a new flow version by a mapping (format draft.3, kernel-spec.md, section 12).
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

pub use advance::{advance, migrate, start, AdvanceInput, MigrateInput, StartInput};
pub use error::KernelError;
pub use guard::{eval_guard, GuardEnv};
pub use ids::{advance_dedup_key, migrate_dedup_key, start_dedup_key};
pub use types::*;

/// The kernel release. Recorded on each commit as information, outside every hash.
pub const KERNEL_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The record format this kernel writes (hashing-spec.md, section 9). Covered by every
/// `result_hash`. Changes only when a formula or the meaning of a step changes; a release
/// that changes no decision keeps it.
pub const RECORD_FORMAT: &str = "mowa.record/1-draft.3";

/// The format before this kernel's. `migrate` also accepts a session of it, and moves it
/// to `RECORD_FORMAT`; nothing else reads it (kernel-spec.md, section 12, check 0).
pub const PREVIOUS_FORMAT: &str = "mowa.record/1-draft.2";

/// The event type of a migration step (kernel-spec.md, section 12).
pub const MIGRATE_EVENT_TYPE: &str = "mowa.migrate";

/// The type tag of a migration mapping (migration.md, section 3).
pub const MIGRATION_MAPPING_TYPE: &str = "mowa.migration-mapping/1-draft";
