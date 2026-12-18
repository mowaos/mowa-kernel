use std::fmt;

use mowa_canon::CanonError;
use serde::Serialize;

/// Kernel faults. Domain contradictions (e.g. conflicts) are NOT errors:
/// they are routed by the flow (guard + `onGuardFail`) and yield a normal `Commit`.
/// Stale-session detection is the host's compare-and-swap on `expectedSessionVersion`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "code",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum KernelError {
    /// `advance`: the session was started under another record format. `migrate`: the
    /// session is neither of this kernel's format nor the one before it.
    UnsupportedFormat {
        session: String,
        kernel: String,
    },
    FlowNotActive {
        flow_id: String,
        version: String,
    },
    /// `start` only: `asOf` is outside `[effectiveFrom, effectiveTo)`.
    OutsideEffectiveWindow {
        as_of: i64,
    },
    /// `start` only: the event's actor is not in the flow's `startActors`.
    StartUnauthorized {
        actor: String,
    },
    WorkflowMismatch {
        session: String,
        flow: String,
    },
    /// The supplied flow is not the exact flow the session is pinned to.
    FlowHashMismatch {
        session: String,
        flow: String,
    },
    CaseMismatch {
        session_case: String,
        event_case: String,
    },
    UnknownState {
        state: String,
    },
    SessionTerminal {
        state: String,
    },
    NoTransition {
        state: String,
        key: String,
    },
    Unauthorized {
        state: String,
        key: String,
        actor: String,
    },
    GuardNotSatisfied {
        state: String,
        key: String,
    },
    TimeRegressed {
        as_of: i64,
        session_updated_at: i64,
    },
    InvalidFactStatus {
        fact: String,
        status: String,
    },
    /// A declared fact's value has the wrong kind or is out of bounds (since 0.14).
    /// `reason`: `not_string`, `not_integer` or `out_of_range`.
    InvalidFactValue {
        fact: String,
        reason: String,
    },
    /// A comparison's sum or difference does not fit in a signed 64-bit integer
    /// (since 0.14). Never a wrap or a saturation.
    GuardOverflow {
        op: String,
    },
    MissingRequiredFact {
        fact: String,
    },
    /// `migrate` only: an `AI` or `SYSTEM` actor tried to migrate (format draft.3).
    MigrationActor {
        actor: String,
    },
    /// `migrate` only: the mapping names other flows or formats than the session and the
    /// flows given. `field` names the first that differs.
    MappingMismatch {
        field: String,
    },
    /// `migrate` only: a mapping key is not a non-terminal state of the old flow.
    MappingInvalid {
        state: String,
    },
    /// `migrate` only: the session's state is not in the mapping.
    StateNotMapped {
        state: String,
    },
    /// `migrate` only: the target state is `missing` from the new flow or `terminal`.
    MigrationTarget {
        state: String,
        reason: String,
    },
    VersionOverflow,
    Serialization {
        reason: String,
    },
}

impl fmt::Display for KernelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for KernelError {}

impl From<CanonError> for KernelError {
    fn from(e: CanonError) -> Self {
        KernelError::Serialization {
            reason: e.to_string(),
        }
    }
}
