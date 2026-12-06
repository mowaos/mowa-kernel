use std::collections::BTreeMap;

use mowa_canon::Value;
use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActorRef {
    #[serde(rename = "type")]
    pub actor_type: String,
    pub id: String,
}

/// Workflow state only. Operational truth lives in host records.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowSession {
    pub id: String,
    /// Record format the session was started under (`crate::RECORD_FORMAT` of that kernel).
    /// Never changes; `advance` refuses a session of another format. Required: a session
    /// written by kernel 0.12.0 or earlier has none and is refused when read.
    pub format: String,
    pub case_id: String,
    pub workflow_id: String,
    pub workflow_version: String,
    /// Content hash of the flow this session was started on (`mowa_flow::flow_content_hash`).
    /// Set once by `start`; `advance` refuses any flow whose hash differs.
    pub flow_hash: String,
    pub state: String,
    /// Reserved for declarative mutation expressions in future kernel versions.
    #[serde(default)]
    pub variables: BTreeMap<String, Value>,
    /// Optimistic-concurrency counter. 0 after `start`; +1 per `advance`.
    pub version: u64,
    pub created_at: i64,
    pub updated_at: i64,
    /// `asOf` of the step that moved the session into its current state (since 0.14,
    /// format draft.2). A step that stays in the same state leaves it unchanged. Absent
    /// in draft.1 sessions, which `advance` refuses by format before reading it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_entered_at: Option<i64>,
    /// Cryptographic audit hash chain pointer: records the `result_hash` of the commit that
    /// produced this session version. Set after computing `audit.result_hash`.
    /// Verifiers must blank both `audit.result_hash` and `session.last_result_hash` before recomputing.
    #[serde(default)]
    pub last_result_hash: Option<String>,
}

/// Canonical event. Times are epoch milliseconds.
/// `event_type` is the transition key looked up in the current node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CanonicalEvent {
    pub id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub source: String,
    pub case_id: String,
    pub timestamp: i64,
    /// Reserved for future business effective-time scheduling.
    #[serde(default)]
    pub effective_at: Option<i64>,
    pub idempotency_key: String,
    pub actor: ActorRef,
    #[serde(default)]
    pub payload: BTreeMap<String, Value>,
}

impl CanonicalEvent {
    /// The first of `type`, `actor.type`, `actor.id` that breaks the identifier rule
    /// (kernel-spec.md, section 2.1), as `(field, value)`. Hosts and the WASM interface
    /// refuse such an event as `BAD_REQUEST` / `BAD_IDENTIFIER` before the kernel runs.
    pub fn bad_identifier(&self) -> Option<(&'static str, &str)> {
        [
            ("type", self.event_type.as_str()),
            ("actor.type", self.actor.actor_type.as_str()),
            ("actor.id", self.actor.id.as_str()),
        ]
        .into_iter()
        .find(|(_, v)| !mowa_flow::is_identifier(v))
    }
}

/// Which snapshots or external versions the decision was based on. `as_of` is the
/// execution time supplied by the host: the kernel never reads a clock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionContext {
    pub as_of: i64,
    #[serde(default)]
    pub context_refs: BTreeMap<String, String>,
}

/// A fact value: a status string, or (since 0.14) a signed 64-bit integer. Any other
/// JSON value is refused when the request is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FactValue {
    Status(String),
    Int(i64),
}

impl Serialize for FactValue {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            FactValue::Status(v) => s.serialize_str(v),
            FactValue::Int(i) => s.serialize_i64(*i),
        }
    }
}

struct FactValueVisitor;

impl Visitor<'_> for FactValueVisitor {
    type Value = FactValue;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a fact value: a string or an integer")
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<FactValue, E> {
        Ok(FactValue::Status(v.to_owned()))
    }
    fn visit_string<E: de::Error>(self, v: String) -> Result<FactValue, E> {
        Ok(FactValue::Status(v))
    }
    fn visit_i64<E: de::Error>(self, i: i64) -> Result<FactValue, E> {
        Ok(FactValue::Int(i))
    }
    fn visit_u64<E: de::Error>(self, u: u64) -> Result<FactValue, E> {
        i64::try_from(u)
            .map(FactValue::Int)
            .map_err(|_| E::custom("fact value outside the signed 64-bit range"))
    }
}

impl<'de> Deserialize<'de> for FactValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(FactValueVisitor)
    }
}

impl From<&str> for FactValue {
    fn from(s: &str) -> Self {
        FactValue::Status(s.to_owned())
    }
}

impl From<i64> for FactValue {
    fn from(i: i64) -> Self {
        FactValue::Int(i)
    }
}

/// Facts supplied by the host. Keys are flow-declared fact names; values are statuses
/// (e.g. "entity:status" -> "VERIFIED") or integers (e.g. "case:due_at" -> epoch ms).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionFacts {
    #[serde(default)]
    pub facts: BTreeMap<String, FactValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideEffect {
    /// Deterministic id (hash of transition id + index) so the outbox worker can
    /// deduplicate without merging distinct steps.
    pub id: String,
    pub kind: String,
    pub payload: Value,
}

/// Cryptographic audit record, extended with flow hash, record format, facts hash and
/// decision hash. Fields that are `None` mark the genesis record written by `start`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransitionAudit {
    /// `tr_` + hash of `{sessionId, fromVersion, eventHash}`.
    /// Unique per session step, so repeated event content in a loop cannot collide.
    pub transition_id: String,
    pub session_id: String,
    pub case_id: String,
    /// Session version this step was applied to; `None` for the genesis record.
    pub from_version: Option<u64>,
    pub event_id: String,
    pub event_type: String,
    /// Transition key taken; `None` for the genesis record.
    pub resolved_key: Option<String>,
    /// `None` for the genesis record.
    pub from_state: Option<String>,
    pub to_state: String,
    /// True when the guard was false and the flow's `onGuardFail` route was taken.
    pub guard_failed: bool,
    pub workflow_id: String,
    pub workflow_version: String,
    pub flow_hash: String,
    /// Record format, equal to the session's. Covered by `result_hash`.
    pub format: String,
    /// What the decision was based on: hash of `{caseId, eventHash, workflowVersion,
    /// flowHash, contextRefs, factsHash}`. Evidence for audit and replay.
    pub decision_hash: String,
    pub context_refs: BTreeMap<String, String>,
    pub facts_hash: String,
    pub actor: ActorRef,
    pub timestamp: i64,
    /// Preceding commit's `result_hash`, establishing an append-only audit hash chain.
    /// `None` for the genesis record written by `start`.
    #[serde(default)]
    pub prev_result_hash: Option<String>,
    /// SHA-256 over canonical JSON of `[newSession, audit-with-empty-resultHash, outbox,
    /// expectedSessionVersion]`. Verifiers blank this field and newSession.lastResultHash, then recompute.
    pub result_hash: String,
}

/// Everything the host must persist, atomically, or not at all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub new_session: WorkflowSession,
    /// The host's concurrency predicate.
    /// `Some(v)`: `UPDATE ... WHERE id = $id AND version = v`.
    /// `None` (from `start`): `INSERT`, which must fail if the session id exists.
    pub expected_session_version: Option<u64>,
    pub audit: TransitionAudit,
    /// Version of the kernel that made the commit. Information only: outside every hash.
    pub kernel_version: String,
    /// Deduplication key for the idempotency record. Depends only on the session id
    /// and the event's own `idempotencyKey`, so the host can compute it BEFORE calling
    /// the kernel and it does not change if snapshots or `asOf` change between deliveries.
    pub dedup_key: String,
    pub outbox: Vec<SideEffect>,
}
