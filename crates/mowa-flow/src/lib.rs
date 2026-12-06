//! Flow definitions (domain-neutral standard), the guard language, and the
//! activation-time validator.
//!
//! A `FlowDefinition` is pure data. The kernel only accepts a `ValidatedFlow`,
//! which can be constructed solely through `ValidatedFlow::new` (i.e. after
//! structural, dominance and fact-declaration validation) and carries a content hash
//! identifying the flow's behaviour.
//!
//! The content hash deliberately EXCLUDES lifecycle fields (`status`, `effectiveFrom`,
//! `effectiveTo`): deprecating a flow or updating its effective window must not
//! change the hash that running sessions are pinned to.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use mowa_canon::{hash_of, CanonError, Value, MAX_SAFE_INT};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Maximum nesting of a guard expression (bounds recursion, incl. inside WASM).
pub const MAX_GUARD_DEPTH: usize = 16;

/// Reserved universal actor kinds.
pub const ACTOR_SYSTEM: &str = "SYSTEM";
pub const ACTOR_AI: &str = "AI";

/// Longest identifier, in bytes (flow-spec.md, section 2).
pub const MAX_IDENTIFIER_LEN: usize = 128;

/// The identifier rule of flow-spec.md, section 2 (since 0.13):
/// `^[A-Za-z0-9._:\-]{1,128}$`. Byte-for-byte, no Unicode tables.
pub fn is_identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_IDENTIFIER_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Execution tier. Metadata only: the kernel cannot measure time. The host
/// enforces budgets and reports violations as telemetry, never as kernel state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Tier {
    T0,
    T1,
    T2,
    T3,
    T4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FlowStatus {
    Draft,
    Active,
    Deprecated,
}

/// Comparator of the comparison guards (flow-spec.md, section 5.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cmp {
    Lt,
    Le,
    Eq,
    Ne,
    Ge,
    Gt,
}

impl Cmp {
    /// `left cmp right`.
    pub fn holds(self, left: i64, right: i64) -> bool {
        match self {
            Cmp::Lt => left < right,
            Cmp::Le => left <= right,
            Cmp::Eq => left == right,
            Cmp::Ne => left != right,
            Cmp::Ge => left >= right,
            Cmp::Gt => left > right,
        }
    }
}

/// A guard constant: an integer within ±(2^53 − 1). Anything else is refused when the
/// flow is read (`BAD_REQUEST`), as for integers in effect payloads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SafeInt(pub i64);

impl<'de> Deserialize<'de> for SafeInt {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let i = i64::deserialize(d)?;
        if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&i) {
            Ok(SafeInt(i))
        } else {
            Err(de::Error::custom("integer outside +/-(2^53-1)"))
        }
    }
}

/// A `state_age` constant: an integer from 0 to 2^53 − 1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SafeMs(pub i64);

impl<'de> Deserialize<'de> for SafeMs {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let i = i64::deserialize(d)?;
        if (0..=MAX_SAFE_INT).contains(&i) {
            Ok(SafeMs(i))
        } else {
            Err(de::Error::custom("ms must be an integer from 0 to 2^53-1"))
        }
    }
}

/// Small, total, non-Turing-complete predicate language evaluated over the declared
/// facts and, for the comparison ops (since 0.14), the step's `asOf` and the session's
/// `stateEnteredAt`. `AllOf([])` is true; `AnyOf([])` is false.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Guard {
    AllOf {
        guards: Vec<Guard>,
    },
    AnyOf {
        guards: Vec<Guard>,
    },
    Not {
        guard: Box<Guard>,
    },
    /// Matches if facts.get(target) == Some(status).
    StatusIs {
        target: String,
        status: String,
    },
    /// Matches if no fact with the given prefix has the specified status.
    /// E.g. prefix "doc:" with status "CONFLICTED".
    NoneWithStatus {
        prefix: String,
        status: String,
    },
    /// `facts[target] cmp value`, on an integer fact.
    FactCompare {
        target: String,
        cmp: Cmp,
        value: SafeInt,
    },
    /// `asOf cmp facts[target] + offsetMs`, on an integer fact. Hashed with `offsetMs`
    /// present (0 when absent).
    AsofCompare {
        target: String,
        cmp: Cmp,
        #[serde(default)]
        offset_ms: SafeInt,
    },
    /// `asOf - stateEnteredAt cmp ms`.
    StateAge {
        cmp: Cmp,
        ms: SafeMs,
    },
}

impl Guard {
    /// The `op` name, as written in a flow.
    pub fn op(&self) -> &'static str {
        match self {
            Guard::AllOf { .. } => "all_of",
            Guard::AnyOf { .. } => "any_of",
            Guard::Not { .. } => "not",
            Guard::StatusIs { .. } => "status_is",
            Guard::NoneWithStatus { .. } => "none_with_status",
            Guard::FactCompare { .. } => "fact_compare",
            Guard::AsofCompare { .. } => "asof_compare",
            Guard::StateAge { .. } => "state_age",
        }
    }
}

/// A JSON value inside an integer type object, kept as written so that validation can
/// say what is wrong with it (`BAD_FACT_TYPE`). Numbers are signed 64-bit integers;
/// floats are refused when the flow is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawValue {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Array(Vec<RawValue>),
    Object(BTreeMap<String, RawValue>),
}

impl Serialize for RawValue {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            RawValue::Null => s.serialize_unit(),
            RawValue::Bool(b) => s.serialize_bool(*b),
            RawValue::Int(i) => s.serialize_i64(*i),
            RawValue::Str(x) => s.serialize_str(x),
            RawValue::Array(a) => s.collect_seq(a),
            RawValue::Object(m) => s.collect_map(m),
        }
    }
}

struct RawVisitor;

impl<'de> Visitor<'de> for RawVisitor {
    type Value = RawValue;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON value whose numbers are integers")
    }
    fn visit_unit<E: de::Error>(self) -> Result<RawValue, E> {
        Ok(RawValue::Null)
    }
    fn visit_none<E: de::Error>(self) -> Result<RawValue, E> {
        Ok(RawValue::Null)
    }
    fn visit_bool<E: de::Error>(self, b: bool) -> Result<RawValue, E> {
        Ok(RawValue::Bool(b))
    }
    fn visit_i64<E: de::Error>(self, i: i64) -> Result<RawValue, E> {
        Ok(RawValue::Int(i))
    }
    fn visit_u64<E: de::Error>(self, u: u64) -> Result<RawValue, E> {
        i64::try_from(u)
            .map(RawValue::Int)
            .map_err(|_| E::custom("integer outside the signed 64-bit range"))
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<RawValue, E> {
        Err(E::custom("floating-point numbers are not permitted"))
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<RawValue, E> {
        Ok(RawValue::Str(v.to_owned()))
    }
    fn visit_string<E: de::Error>(self, v: String) -> Result<RawValue, E> {
        Ok(RawValue::Str(v))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<RawValue, A::Error> {
        let mut out = Vec::new();
        while let Some(v) = seq.next_element::<RawValue>()? {
            out.push(v);
        }
        Ok(RawValue::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<RawValue, A::Error> {
        let mut out = BTreeMap::new();
        while let Some((k, v)) = map.next_entry::<String, RawValue>()? {
            out.insert(k, v);
        }
        Ok(RawValue::Object(out))
    }
}

impl<'de> Deserialize<'de> for RawValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(RawVisitor)
    }
}

/// One entry of `declaredFacts` (flow-spec.md, section 2.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FactDeclaration {
    /// A status fact: its allowed statuses.
    Statuses(Vec<String>),
    /// An integer fact (since 0.14): the type object as written. Valid when it is
    /// exactly `{"type": "int", "min": m, "max": n}` with safe integers `m <= n`
    /// (see [`FactDeclaration::int_bounds`]).
    Int(BTreeMap<String, RawValue>),
}

/// Why an integer type object is malformed, in the order the reasons are checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadFactType {
    Type,
    MissingBound,
    BoundNotInteger,
    BoundOutOfRange,
    MinAboveMax,
    ExtraField,
}

impl BadFactType {
    pub fn as_str(self) -> &'static str {
        match self {
            BadFactType::Type => "type",
            BadFactType::MissingBound => "missing_bound",
            BadFactType::BoundNotInteger => "bound_not_integer",
            BadFactType::BoundOutOfRange => "bound_out_of_range",
            BadFactType::MinAboveMax => "min_above_max",
            BadFactType::ExtraField => "extra_field",
        }
    }
}

impl FactDeclaration {
    /// The allowed statuses of a status fact; `None` for an integer fact.
    pub fn statuses(&self) -> Option<&[String]> {
        match self {
            FactDeclaration::Statuses(s) => Some(s),
            FactDeclaration::Int(_) => None,
        }
    }

    pub fn is_int(&self) -> bool {
        matches!(self, FactDeclaration::Int(_))
    }

    /// `(min, max)` of a well-formed integer declaration, or the first reason it is
    /// malformed. `Ok(None)` for a status fact.
    pub fn int_bounds(&self) -> Result<Option<(i64, i64)>, BadFactType> {
        let FactDeclaration::Int(fields) = self else {
            return Ok(None);
        };
        if fields.get("type") != Some(&RawValue::Str("int".to_owned())) {
            return Err(BadFactType::Type);
        }
        let (Some(min), Some(max)) = (fields.get("min"), fields.get("max")) else {
            return Err(BadFactType::MissingBound);
        };
        let (RawValue::Int(min), RawValue::Int(max)) = (min, max) else {
            return Err(BadFactType::BoundNotInteger);
        };
        let safe = -MAX_SAFE_INT..=MAX_SAFE_INT;
        if !safe.contains(min) || !safe.contains(max) {
            return Err(BadFactType::BoundOutOfRange);
        }
        if min > max {
            return Err(BadFactType::MinAboveMax);
        }
        if fields.len() != 3 {
            return Err(BadFactType::ExtraField);
        }
        Ok(Some((*min, *max)))
    }
}

impl Serialize for FactDeclaration {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            FactDeclaration::Statuses(v) => v.serialize(s),
            FactDeclaration::Int(m) => m.serialize(s),
        }
    }
}

struct DeclVisitor;

impl<'de> Visitor<'de> for DeclVisitor {
    type Value = FactDeclaration;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("an array of statuses or an integer type object")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<FactDeclaration, A::Error> {
        let mut out = Vec::new();
        while let Some(v) = seq.next_element::<String>()? {
            out.push(v);
        }
        Ok(FactDeclaration::Statuses(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<FactDeclaration, A::Error> {
        let mut out = BTreeMap::new();
        while let Some((k, v)) = map.next_entry::<String, RawValue>()? {
            out.insert(k, v);
        }
        Ok(FactDeclaration::Int(out))
    }
}

impl<'de> Deserialize<'de> for FactDeclaration {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(DeclVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Transition {
    pub to: String,
    /// Who may trigger this edge. Strings must be non-empty and declared.
    pub allowed_actors: BTreeSet<String>,
    #[serde(default)]
    pub guard: Option<Guard>,
    /// Deterministic fallback when `guard` is false (e.g. route to human review).
    /// Without it, a false guard is a `GuardNotSatisfied` error.
    #[serde(default)]
    pub on_guard_fail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SideEffectDef {
    pub kind: String,
    #[serde(default = "null_value")]
    pub payload: Value,
}

fn null_value() -> Value {
    Value::Null
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlowNode {
    pub id: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub tier: Tier,
    #[serde(default)]
    pub terminal: bool,
    /// Keyed by event type (the "resolved key"). Handler outcomes re-enter the
    /// kernel as events, so there is exactly one routing mechanism.
    #[serde(default)]
    pub transitions: BTreeMap<String, Transition>,
    /// Outbox entries emitted when a transition lands on this node.
    #[serde(default)]
    pub on_enter: Vec<SideEffectDef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlowDefinition {
    pub id: String,
    pub version: String,
    pub status: FlowStatus,
    pub start_node: String,
    /// Who may start a session of this flow. Must be non-empty.
    pub start_actors: BTreeSet<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// Declared facts: the allowed statuses of a status fact, or the bounds of an
    /// integer fact. Typos in fact names or status values are rejected at validation time.
    #[serde(default)]
    pub declared_facts: BTreeMap<String, FactDeclaration>,
    pub nodes: BTreeMap<String, FlowNode>,
    // ---- lifecycle fields: not part of the content hash --------------------------
    pub effective_from: i64,
    #[serde(default)]
    pub effective_to: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "code",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum FlowError {
    StartNodeMissing {
        node: String,
    },
    NoStartActors,
    EmptyStartActor,
    /// An identifier breaks the rule of section 2. Reported once per distinct
    /// `(field, value)`; never for a value an `EMPTY_…` code already covers.
    BadIdentifier {
        field: String,
        value: String,
    },
    NodeIdMismatch {
        key: String,
        id: String,
    },
    UnknownTarget {
        from: String,
        event: String,
        target: String,
    },
    UnknownFallback {
        from: String,
        event: String,
        target: String,
    },
    FallbackWithoutGuard {
        from: String,
        event: String,
    },
    NoAllowedActors {
        from: String,
        event: String,
    },
    EmptyAllowedActor {
        from: String,
        event: String,
    },
    GuardTooDeep {
        from: String,
        event: String,
    },
    UndeclaredFact {
        from: String,
        event: String,
        fact: String,
    },
    InvalidFactStatus {
        from: String,
        event: String,
        fact: String,
        status: String,
    },
    UndeclaredFactPrefix {
        from: String,
        event: String,
        prefix: String,
    },
    InvalidFactStatusForPrefix {
        from: String,
        event: String,
        prefix: String,
        status: String,
    },
    /// A guard reads a fact of the other kind (since 0.14).
    FactKindMismatch {
        from: String,
        event: String,
        fact: String,
        op: String,
    },
    /// A malformed integer type object (since 0.14); `reason` as [`BadFactType`].
    BadFactType {
        fact: String,
        reason: String,
    },
    DeadEnd {
        node: String,
    },
    StartNodeCannotBeTerminal {
        node: String,
    },
    EmptyFactKey,
    EmptyFactStatuses {
        fact: String,
    },
    EmptyFactStatus {
        fact: String,
    },
    DuplicateFactStatus {
        fact: String,
        status: String,
    },
    TerminalHasTransitions {
        node: String,
    },
    Unreachable {
        node: String,
    },
    Unhashable {
        reason: String,
    },
}

/// A flow that passed `validate`, together with its content hash.
#[derive(Debug, Clone)]
pub struct ValidatedFlow {
    def: FlowDefinition,
    hash: String,
}

impl ValidatedFlow {
    pub fn new(def: FlowDefinition) -> Result<Self, Vec<FlowError>> {
        let errors = validate(&def);
        if !errors.is_empty() {
            return Err(errors);
        }
        let hash = flow_content_hash(&def).map_err(|e| {
            vec![FlowError::Unhashable {
                reason: e.to_string(),
            }]
        })?;
        Ok(Self { def, hash })
    }

    pub fn definition(&self) -> &FlowDefinition {
        &self.def
    }

    /// See [`flow_content_hash`]. Sessions are pinned to this value.
    pub fn content_hash(&self) -> &str {
        &self.hash
    }
}

/// The behaviour-defining part of a flow: everything except lifecycle fields.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FlowContent<'a> {
    id: &'a str,
    version: &'a str,
    start_node: &'a str,
    start_actors: &'a BTreeSet<String>,
    description: &'a Option<String>,
    declared_facts: &'a BTreeMap<String, FactDeclaration>,
    nodes: &'a BTreeMap<String, FlowNode>,
}

/// SHA-256 of the canonical JSON of `{id, version, startNode, startActors,
/// description, declaredFacts, nodes}`. `status`, `effectiveFrom` and `effectiveTo`
/// are excluded so that lifecycle changes do not orphan sessions pinned to the flow.
pub fn flow_content_hash(def: &FlowDefinition) -> Result<String, CanonError> {
    hash_of(&FlowContent {
        id: &def.id,
        version: &def.version,
        start_node: &def.start_node,
        start_actors: &def.start_actors,
        description: &def.description,
        declared_facts: &def.declared_facts,
        nodes: &def.nodes,
    })
}

/// Structural and fact-declaration validation. Returns every problem found (empty = valid).
pub fn validate(flow: &FlowDefinition) -> Vec<FlowError> {
    let mut errs = Vec::new();
    let start_exists = flow.nodes.contains_key(&flow.start_node);
    if !start_exists {
        errs.push(FlowError::StartNodeMissing {
            node: flow.start_node.clone(),
        });
    } else if let Some(start_node) = flow.nodes.get(&flow.start_node) {
        if start_node.terminal {
            errs.push(FlowError::StartNodeCannotBeTerminal {
                node: flow.start_node.clone(),
            });
        }
    }
    if flow.start_actors.is_empty() {
        errs.push(FlowError::NoStartActors);
    }
    for actor in &flow.start_actors {
        if actor.trim().is_empty() {
            errs.push(FlowError::EmptyStartActor);
        }
    }

    for (key, decl) in &flow.declared_facts {
        if key.trim().is_empty() {
            errs.push(FlowError::EmptyFactKey);
        }
        let statuses = match decl {
            FactDeclaration::Statuses(s) => s,
            FactDeclaration::Int(_) => {
                if let Err(reason) = decl.int_bounds() {
                    errs.push(FlowError::BadFactType {
                        fact: key.clone(),
                        reason: reason.as_str().to_owned(),
                    });
                }
                continue;
            }
        };
        if statuses.is_empty() {
            errs.push(FlowError::EmptyFactStatuses { fact: key.clone() });
        }
        let mut seen = BTreeSet::new();
        for st in statuses {
            if st.trim().is_empty() {
                errs.push(FlowError::EmptyFactStatus { fact: key.clone() });
            }
            if !seen.insert(st.as_str()) {
                errs.push(FlowError::DuplicateFactStatus {
                    fact: key.clone(),
                    status: st.clone(),
                });
            }
        }
    }

    for (key, node) in &flow.nodes {
        if key != &node.id {
            errs.push(FlowError::NodeIdMismatch {
                key: key.clone(),
                id: node.id.clone(),
            });
        }
        if node.terminal && !node.transitions.is_empty() {
            errs.push(FlowError::TerminalHasTransitions { node: key.clone() });
        }
        if !node.terminal && node.transitions.is_empty() {
            errs.push(FlowError::DeadEnd { node: key.clone() });
        }
        for (event, t) in &node.transitions {
            if !flow.nodes.contains_key(&t.to) {
                errs.push(FlowError::UnknownTarget {
                    from: key.clone(),
                    event: event.clone(),
                    target: t.to.clone(),
                });
            }
            if let Some(fb) = &t.on_guard_fail {
                if !flow.nodes.contains_key(fb) {
                    errs.push(FlowError::UnknownFallback {
                        from: key.clone(),
                        event: event.clone(),
                        target: fb.clone(),
                    });
                }
                if t.guard.is_none() {
                    errs.push(FlowError::FallbackWithoutGuard {
                        from: key.clone(),
                        event: event.clone(),
                    });
                }
            }
            if t.allowed_actors.is_empty() {
                errs.push(FlowError::NoAllowedActors {
                    from: key.clone(),
                    event: event.clone(),
                });
            }
            for actor in &t.allowed_actors {
                if actor.trim().is_empty() {
                    errs.push(FlowError::EmptyAllowedActor {
                        from: key.clone(),
                        event: event.clone(),
                    });
                }
            }
            if let Some(g) = &t.guard {
                if guard_depth(g) > MAX_GUARD_DEPTH {
                    errs.push(FlowError::GuardTooDeep {
                        from: key.clone(),
                        event: event.clone(),
                    });
                }
                validate_guard_facts(g, key, event, &flow.declared_facts, &mut errs);
            }
        }
    }

    for (field, value) in bad_identifiers(flow) {
        errs.push(FlowError::BadIdentifier { field, value });
    }

    if start_exists {
        let seen = reachable(flow, None);
        for key in flow.nodes.keys() {
            if !seen.contains(key.as_str()) {
                errs.push(FlowError::Unreachable { node: key.clone() });
            }
        }
    }
    errs
}

/// Every identifier of the flow that breaks the rule, as sorted distinct `(field, value)`.
/// Empty or whitespace-only values in fields with an `EMPTY_…` code are left to that code.
fn bad_identifiers(flow: &FlowDefinition) -> BTreeSet<(String, String)> {
    let mut bad = BTreeSet::new();
    let mut check = |field: &str, value: &str, has_empty_code: bool| {
        if has_empty_code && value.trim().is_empty() {
            return;
        }
        if !is_identifier(value) {
            bad.insert((field.to_owned(), value.to_owned()));
        }
    };
    check("id", &flow.id, false);
    check("version", &flow.version, false);
    for actor in &flow.start_actors {
        check("startActors", actor, true);
    }
    for (fact, decl) in &flow.declared_facts {
        check("fact", fact, true);
        for status in decl.statuses().unwrap_or_default() {
            check("status", status, true);
        }
    }
    for (key, node) in &flow.nodes {
        check("node", key, false);
        for effect in &node.on_enter {
            check("kind", &effect.kind, false);
        }
        for (event, t) in &node.transitions {
            check("event", event, false);
            for actor in &t.allowed_actors {
                check("allowedActors", actor, true);
            }
            if let Some(g) = &t.guard {
                guard_prefixes(g, &mut |p| check("prefix", p, false));
            }
        }
    }
    bad
}

fn guard_prefixes(g: &Guard, f: &mut impl FnMut(&str)) {
    match g {
        Guard::AllOf { guards } | Guard::AnyOf { guards } => {
            for sub in guards {
                guard_prefixes(sub, f);
            }
        }
        Guard::Not { guard } => guard_prefixes(guard, f),
        Guard::NoneWithStatus { prefix, .. } => f(prefix),
        Guard::StatusIs { .. }
        | Guard::FactCompare { .. }
        | Guard::AsofCompare { .. }
        | Guard::StateAge { .. } => {}
    }
}

fn validate_guard_facts(
    g: &Guard,
    from: &str,
    event: &str,
    declared: &BTreeMap<String, FactDeclaration>,
    errs: &mut Vec<FlowError>,
) {
    let undeclared = |fact: &String| FlowError::UndeclaredFact {
        from: from.to_string(),
        event: event.to_string(),
        fact: fact.clone(),
    };
    let mismatch = |fact: &String| FlowError::FactKindMismatch {
        from: from.to_string(),
        event: event.to_string(),
        fact: fact.clone(),
        op: g.op().to_owned(),
    };
    match g {
        Guard::AllOf { guards } | Guard::AnyOf { guards } => {
            for sub in guards {
                validate_guard_facts(sub, from, event, declared, errs);
            }
        }
        Guard::Not { guard } => {
            validate_guard_facts(guard, from, event, declared, errs);
        }
        Guard::StatusIs { target, status } => match declared.get(target) {
            None => errs.push(undeclared(target)),
            Some(FactDeclaration::Int(_)) => errs.push(mismatch(target)),
            Some(FactDeclaration::Statuses(allowed)) => {
                if !allowed.iter().any(|s| s == status) {
                    errs.push(FlowError::InvalidFactStatus {
                        from: from.to_string(),
                        event: event.to_string(),
                        fact: target.clone(),
                        status: status.clone(),
                    });
                }
            }
        },
        Guard::NoneWithStatus { prefix, status } => {
            let matching: Vec<(&String, &FactDeclaration)> = declared
                .iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .collect();
            if matching.is_empty() {
                errs.push(FlowError::UndeclaredFactPrefix {
                    from: from.to_string(),
                    event: event.to_string(),
                    prefix: prefix.clone(),
                });
            } else {
                // Integer facts have no status; they never make a status possible.
                let status_possible = matching.iter().any(|(_, decl)| {
                    decl.statuses()
                        .unwrap_or_default()
                        .iter()
                        .any(|s| s == status)
                });
                if !status_possible {
                    errs.push(FlowError::InvalidFactStatusForPrefix {
                        from: from.to_string(),
                        event: event.to_string(),
                        prefix: prefix.clone(),
                        status: status.clone(),
                    });
                }
            }
        }
        Guard::FactCompare { target, .. } | Guard::AsofCompare { target, .. } => {
            match declared.get(target) {
                None => errs.push(undeclared(target)),
                Some(FactDeclaration::Statuses(_)) => errs.push(mismatch(target)),
                Some(FactDeclaration::Int(_)) => {}
            }
        }
        Guard::StateAge { .. } => {}
    }
}

/// Returns the members of `required` that do NOT lie on every path from the
/// start node to `target` (empty = all of them dominate `target`).
pub fn violated_dominators(flow: &ValidatedFlow, target: &str, required: &[&str]) -> Vec<String> {
    let def = flow.definition();
    if !def.nodes.contains_key(target) {
        return required.iter().map(|s| s.to_string()).collect();
    }
    let mut out = Vec::new();
    for &r in required {
        if !def.nodes.contains_key(r) {
            out.push(r.to_string());
            continue;
        }
        if r == def.start_node || r == target {
            continue;
        }
        if reachable(def, Some(r)).contains(target) {
            out.push(r.to_string());
        }
    }
    out
}

fn successors(node: &FlowNode) -> impl Iterator<Item = &str> + '_ {
    node.transitions
        .values()
        .flat_map(|t| std::iter::once(t.to.as_str()).chain(t.on_guard_fail.as_deref()))
}

fn reachable<'a>(flow: &'a FlowDefinition, blocked: Option<&str>) -> BTreeSet<&'a str> {
    let mut seen: BTreeSet<&'a str> = BTreeSet::new();
    let mut queue: VecDeque<&'a str> = VecDeque::new();
    let start = flow.start_node.as_str();
    if Some(start) != blocked && flow.nodes.contains_key(start) {
        seen.insert(start);
        queue.push_back(start);
    }
    while let Some(cur) = queue.pop_front() {
        if let Some(node) = flow.nodes.get(cur) {
            for next in successors(node) {
                if Some(next) == blocked {
                    continue;
                }
                if flow.nodes.contains_key(next) && seen.insert(next) {
                    queue.push_back(next);
                }
            }
        }
    }
    seen
}

fn guard_depth(g: &Guard) -> usize {
    match g {
        Guard::AllOf { guards } | Guard::AnyOf { guards } => {
            1 + guards.iter().map(guard_depth).max().unwrap_or(0)
        }
        Guard::Not { guard } => 1 + guard_depth(guard),
        _ => 1,
    }
}
