use std::collections::BTreeMap;

use mowa_canon::{canonical_hash, hash_of, to_value, Value};
use mowa_flow::{FactDeclaration, FlowDefinition, FlowNode, FlowStatus, ValidatedFlow};

use crate::error::KernelError;
use crate::guard::{eval_guard, GuardEnv};
use crate::ids;
use crate::types::{
    CanonicalEvent, Commit, DecisionContext, DecisionFacts, FactValue, MigrationMapping,
    SideEffect, TransitionAudit, WorkflowSession,
};
use crate::{KERNEL_VERSION, MIGRATE_EVENT_TYPE, PREVIOUS_FORMAT, RECORD_FORMAT};

/// Borrowed inputs: the kernel cannot mutate any of them (enforced by `&`).
#[derive(Debug, Clone, Copy)]
pub struct AdvanceInput<'a> {
    pub session: &'a WorkflowSession,
    pub event: &'a CanonicalEvent,
    pub flow: &'a ValidatedFlow,
    pub facts: &'a DecisionFacts,
    pub ctx: &'a DecisionContext,
}

/// Inputs for creating a session. `event` is the cause (e.g. `SESSION_INITIALIZED`), so the
/// genesis record has an actor and an event like every other step.
#[derive(Debug, Clone, Copy)]
pub struct StartInput<'a> {
    pub session_id: &'a str,
    pub event: &'a CanonicalEvent,
    pub flow: &'a ValidatedFlow,
    pub ctx: &'a DecisionContext,
}

/// Inputs for moving an open session to a new flow version (kernel-spec.md, section 12).
#[derive(Debug, Clone, Copy)]
pub struct MigrateInput<'a> {
    pub session: &'a WorkflowSession,
    pub event: &'a CanonicalEvent,
    pub old_flow: &'a ValidatedFlow,
    pub new_flow: &'a ValidatedFlow,
    pub mapping: &'a MigrationMapping,
    pub ctx: &'a DecisionContext,
}

/// The only way to create a session. Produces version 0 on the flow's start
/// node, pinned to the flow's content hash, with the start node's `onEnter` effects in
/// the outbox. The host INSERTs it (`expected_session_version == None`).
///
/// Only `ACTIVE` flows within `[effectiveFrom, effectiveTo)` can start sessions;
/// `DEPRECATED` flows keep running existing sessions but accept no new ones.
pub fn start(input: StartInput<'_>) -> Result<Commit, KernelError> {
    let StartInput {
        session_id,
        event,
        flow,
        ctx,
    } = input;
    let def = flow.definition();

    if def.status != FlowStatus::Active {
        return Err(not_active(def));
    }
    let in_window =
        ctx.as_of >= def.effective_from && def.effective_to.is_none_or(|end| ctx.as_of < end);
    if !in_window {
        return Err(KernelError::OutsideEffectiveWindow { as_of: ctx.as_of });
    }
    if !def.start_actors.contains(&event.actor.actor_type) {
        return Err(KernelError::StartUnauthorized {
            actor: event.actor.actor_type.clone(),
        });
    }
    let start_node = def
        .nodes
        .get(&def.start_node)
        .ok_or_else(|| KernelError::UnknownState {
            state: def.start_node.clone(),
        })?;

    let new_session = WorkflowSession {
        id: session_id.to_owned(),
        format: RECORD_FORMAT.to_owned(),
        case_id: event.case_id.clone(),
        workflow_id: def.id.clone(),
        workflow_version: def.version.clone(),
        flow_hash: flow.content_hash().to_owned(),
        state: def.start_node.clone(),
        variables: BTreeMap::new(),
        version: 0,
        created_at: ctx.as_of,
        updated_at: ctx.as_of,
        state_entered_at: Some(ctx.as_of),
        last_result_hash: None,
    };
    let no_facts = DecisionFacts::default();
    build_commit(Step {
        op: Op::Start,
        prev: None,
        new_session,
        effects: Some(start_node),
        resolved_key: None,
        guard_failed: false,
        event,
        flow,
        facts: &no_facts,
        ctx,
    })
}

/// The single state-transition function. Deterministic in
/// `(flow, session, event, facts, ctx)`; identical inputs give an identical `Commit`.
pub fn advance(input: AdvanceInput<'_>) -> Result<Commit, KernelError> {
    let AdvanceInput {
        session,
        event,
        flow,
        facts,
        ctx,
    } = input;
    let def = flow.definition();

    if session.format != RECORD_FORMAT {
        return Err(KernelError::UnsupportedFormat {
            session: session.format.clone(),
            kernel: RECORD_FORMAT.to_owned(),
        });
    }
    // A session of this format always has `stateEnteredAt`. The JSON interface refuses
    // one without it as BAD_REQUEST before the kernel runs; a direct caller gets this.
    let state_entered_at = session
        .state_entered_at
        .ok_or_else(|| KernelError::Serialization {
            reason: "a session of this format must have stateEnteredAt".to_owned(),
        })?;
    if def.status == FlowStatus::Draft {
        return Err(not_active(def));
    }
    if session.workflow_id != def.id || session.workflow_version != def.version {
        return Err(KernelError::WorkflowMismatch {
            session: format!("{}@{}", session.workflow_id, session.workflow_version),
            flow: format!("{}@{}", def.id, def.version),
        });
    }
    if session.flow_hash != flow.content_hash() {
        return Err(KernelError::FlowHashMismatch {
            session: session.flow_hash.clone(),
            flow: flow.content_hash().to_owned(),
        });
    }
    if event.case_id != session.case_id {
        return Err(KernelError::CaseMismatch {
            session_case: session.case_id.clone(),
            event_case: event.case_id.clone(),
        });
    }

    if ctx.as_of < session.updated_at {
        return Err(KernelError::TimeRegressed {
            as_of: ctx.as_of,
            session_updated_at: session.updated_at,
        });
    }

    // Check every supplied, declared fact against its declaration, in name order.
    for (fact_key, value) in &facts.facts {
        if let Some(decl) = def.declared_facts.get(fact_key) {
            check_fact(fact_key, decl, value)?;
        }
    }

    // Ingest only facts declared in this flow: drop undeclared keys so shared fact pools
    // from other flows do not pollute guard evaluation or factsHash
    let filtered_facts = DecisionFacts {
        facts: facts
            .facts
            .iter()
            .filter(|(k, _)| def.declared_facts.contains_key(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    };

    let node = def
        .nodes
        .get(&session.state)
        .ok_or_else(|| KernelError::UnknownState {
            state: session.state.clone(),
        })?;
    if node.terminal {
        return Err(KernelError::SessionTerminal {
            state: session.state.clone(),
        });
    }

    let key = event.event_type.as_str();
    let transition = node
        .transitions
        .get(key)
        .ok_or_else(|| KernelError::NoTransition {
            state: session.state.clone(),
            key: key.to_owned(),
        })?;

    if !transition.allowed_actors.contains(&event.actor.actor_type) {
        return Err(KernelError::Unauthorized {
            state: session.state.clone(),
            key: key.to_owned(),
            actor: event.actor.actor_type.clone(),
        });
    }

    // Verify all facts required by the guard are present before evaluating
    if let Some(g) = &transition.guard {
        check_guard_facts_present(g, &def.declared_facts, &filtered_facts)?;
    }

    let env = GuardEnv {
        facts: &filtered_facts,
        as_of: ctx.as_of,
        state_entered_at,
    };
    let guard_true = match &transition.guard {
        None => true,
        Some(g) => eval_guard(g, &env)?,
    };
    let (target, guard_failed): (&String, bool) = match &transition.guard {
        _ if guard_true => (&transition.to, false),
        _ => match &transition.on_guard_fail {
            Some(fallback) => (fallback, true),
            None => {
                return Err(KernelError::GuardNotSatisfied {
                    state: session.state.clone(),
                    key: key.to_owned(),
                })
            }
        },
    };
    let target_node = def
        .nodes
        .get(target)
        .ok_or_else(|| KernelError::UnknownState {
            state: target.clone(),
        })?;

    let mut new_session = session.clone();
    new_session.state = target.clone();
    new_session.version = session
        .version
        .checked_add(1)
        .ok_or(KernelError::VersionOverflow)?;
    new_session.updated_at = ctx.as_of;
    if *target != session.state {
        new_session.state_entered_at = Some(ctx.as_of);
    }

    build_commit(Step {
        op: Op::Advance,
        prev: Some(session),
        new_session,
        effects: Some(target_node),
        resolved_key: Some(key),
        guard_failed,
        event,
        flow,
        facts: &filtered_facts,
        ctx,
    })
}

/// Moves an open session to a new version of its flow by an explicit mapping, as a
/// normal chained step (kernel-spec.md, section 12; migration.md, rules 1-8). Checks run
/// in the specified order. A session of the previous format moves to this kernel's.
///
/// The JSON interface refuses a wrong event type or a malformed mapping as `BAD_REQUEST`
/// before the kernel runs; a direct caller gets `SERIALIZATION` for them.
pub fn migrate(input: MigrateInput<'_>) -> Result<Commit, KernelError> {
    let MigrateInput {
        session,
        event,
        old_flow,
        new_flow,
        mapping,
        ctx,
    } = input;
    let (old, new) = (old_flow.definition(), new_flow.definition());

    if event.event_type != MIGRATE_EVENT_TYPE {
        return Err(KernelError::Serialization {
            reason: format!("a migration event must have type {MIGRATE_EVENT_TYPE}"),
        });
    }
    if let Some(problem) = mapping.shape_problem() {
        return Err(KernelError::Serialization { reason: problem });
    }

    // 0. This format or the one before it.
    if session.format != RECORD_FORMAT && session.format != PREVIOUS_FORMAT {
        return Err(KernelError::UnsupportedFormat {
            session: session.format.clone(),
            kernel: RECORD_FORMAT.to_owned(),
        });
    }
    if session.state_entered_at.is_none() {
        return Err(KernelError::Serialization {
            reason: "a session of this format must have stateEnteredAt".to_owned(),
        });
    }
    // 1. Agents propose, they never migrate; nor does the host acting on its own.
    let actor = event.actor.actor_type.as_str();
    if actor == "AI" || actor == "SYSTEM" {
        return Err(KernelError::MigrationActor {
            actor: actor.to_owned(),
        });
    }
    // 2. Lifecycle: the old flow may be deprecated, the new one must be live.
    if old.status == FlowStatus::Draft {
        return Err(not_active(old));
    }
    if new.status != FlowStatus::Active {
        return Err(not_active(new));
    }
    let in_window =
        ctx.as_of >= new.effective_from && new.effective_to.is_none_or(|end| ctx.as_of < end);
    if !in_window {
        return Err(KernelError::OutsideEffectiveWindow { as_of: ctx.as_of });
    }
    // 3. The same workflow, from the session's version to another.
    if session.workflow_id != old.id
        || old.id != new.id
        || session.workflow_version != old.version
        || new.version == old.version
    {
        return Err(KernelError::WorkflowMismatch {
            session: format!("{}@{}", session.workflow_id, session.workflow_version),
            flow: format!("{}@{}", new.id, new.version),
        });
    }
    // 4. The old flow is the one the session is pinned to.
    if session.flow_hash != old_flow.content_hash() {
        return Err(KernelError::FlowHashMismatch {
            session: session.flow_hash.clone(),
            flow: old_flow.content_hash().to_owned(),
        });
    }
    // 5. The mapping names these flows and formats.
    let mismatch = |field: &str| KernelError::MappingMismatch {
        field: field.to_owned(),
    };
    if mapping.from.flow_hash != session.flow_hash {
        return Err(mismatch("from.flowHash"));
    }
    if mapping.to.flow_hash != new_flow.content_hash() {
        return Err(mismatch("to.flowHash"));
    }
    if mapping
        .from
        .format
        .as_ref()
        .is_some_and(|f| *f != session.format)
    {
        return Err(mismatch("from.format"));
    }
    if mapping
        .to
        .format
        .as_ref()
        .is_some_and(|f| f != RECORD_FORMAT)
    {
        return Err(mismatch("to.format"));
    }
    // 6. Every mapping key is an open state of the old flow.
    for key in mapping.states.keys() {
        if old.nodes.get(key).is_none_or(|n| n.terminal) {
            return Err(KernelError::MappingInvalid { state: key.clone() });
        }
    }
    // 7, 8. The case, and time never going backwards.
    if event.case_id != session.case_id {
        return Err(KernelError::CaseMismatch {
            session_case: session.case_id.clone(),
            event_case: event.case_id.clone(),
        });
    }
    if ctx.as_of < session.updated_at {
        return Err(KernelError::TimeRegressed {
            as_of: ctx.as_of,
            session_updated_at: session.updated_at,
        });
    }
    // 9. The session is open in the old flow.
    let node = old
        .nodes
        .get(&session.state)
        .ok_or_else(|| KernelError::UnknownState {
            state: session.state.clone(),
        })?;
    if node.terminal {
        return Err(KernelError::SessionTerminal {
            state: session.state.clone(),
        });
    }
    // 10, 11. Its state is mapped, to an open state of the new flow.
    let target = mapping
        .states
        .get(&session.state)
        .ok_or_else(|| KernelError::StateNotMapped {
            state: session.state.clone(),
        })?;
    match new.nodes.get(target) {
        None => {
            return Err(KernelError::MigrationTarget {
                state: target.clone(),
                reason: "missing".to_owned(),
            })
        }
        Some(n) if n.terminal => {
            return Err(KernelError::MigrationTarget {
                state: target.clone(),
                reason: "terminal".to_owned(),
            })
        }
        Some(_) => {}
    }

    // stateEnteredAt and variables are kept (rules 5 and 7), even when the name changes.
    let mut new_session = session.clone();
    new_session.format = RECORD_FORMAT.to_owned();
    new_session.workflow_version = new.version.clone();
    new_session.flow_hash = new_flow.content_hash().to_owned();
    new_session.state = target.clone();
    new_session.version = session
        .version
        .checked_add(1)
        .ok_or(KernelError::VersionOverflow)?;
    new_session.updated_at = ctx.as_of;

    let no_facts = DecisionFacts::default();
    build_commit(Step {
        op: Op::Migrate {
            from_flow_hash: old_flow.content_hash(),
            mapping_hash: hash_of(mapping)?,
        },
        prev: Some(session),
        new_session,
        effects: None,
        resolved_key: None,
        guard_failed: false,
        event,
        flow: new_flow,
        facts: &no_facts,
        ctx,
    })
}

/// Which operation a step is, with what only a migration records.
enum Op<'a> {
    Start,
    Advance,
    Migrate {
        from_flow_hash: &'a str,
        mapping_hash: String,
    },
}

/// Everything `start`, `advance` and `migrate` share once the target is decided.
struct Step<'a> {
    op: Op<'a>,
    /// `None` for `start`.
    prev: Option<&'a WorkflowSession>,
    new_session: WorkflowSession,
    /// The node whose `onEnter` effects go in the outbox; `None` for a migration (rule 6).
    effects: Option<&'a FlowNode>,
    resolved_key: Option<&'a str>,
    guard_failed: bool,
    event: &'a CanonicalEvent,
    flow: &'a ValidatedFlow,
    facts: &'a DecisionFacts,
    ctx: &'a DecisionContext,
}

fn build_commit(step: Step<'_>) -> Result<Commit, KernelError> {
    let Step {
        op,
        prev,
        mut new_session,
        effects,
        resolved_key,
        guard_failed,
        event,
        flow,
        facts,
        ctx,
    } = step;
    let def = flow.definition();

    let event_hash = hash_of(event)?;
    let facts_hash = hash_of(facts)?;
    let context_refs_val = to_value(&ctx.context_refs)?;

    let decision_hash = canonical_hash(&Value::Object(BTreeMap::from([
        ("caseId".to_owned(), Value::Str(new_session.case_id.clone())),
        ("eventHash".to_owned(), Value::Str(event_hash.clone())),
        (
            "workflowVersion".to_owned(),
            Value::Str(def.version.clone()),
        ),
        (
            "flowHash".to_owned(),
            Value::Str(flow.content_hash().to_owned()),
        ),
        ("contextRefs".to_owned(), context_refs_val),
        ("factsHash".to_owned(), Value::Str(facts_hash.clone())),
    ])));

    let from_version = prev.map(|s| s.version);
    let transition_id = ids::transition_id(&new_session.id, from_version, &event_hash);
    let dedup_key = match op {
        Op::Start => ids::start_dedup_key(&new_session.id, event),
        Op::Advance => ids::advance_dedup_key(&new_session.id, event),
        Op::Migrate { .. } => ids::migrate_dedup_key(&new_session.id, event),
    };
    let (from_flow_hash, mapping_hash) = match op {
        Op::Migrate {
            from_flow_hash,
            mapping_hash,
        } => (Some(from_flow_hash.to_owned()), Some(mapping_hash)),
        _ => (None, None),
    };
    let prev_result_hash = prev.and_then(|s| s.last_result_hash.clone());

    let outbox: Vec<SideEffect> = effects
        .map_or(&[][..], |node| node.on_enter.as_slice())
        .iter()
        .enumerate()
        .map(|(i, effect)| SideEffect {
            id: ids::effect_id(&transition_id, i),
            kind: effect.kind.clone(),
            payload: effect.payload.clone(),
        })
        .collect();

    let mut audit = TransitionAudit {
        transition_id,
        session_id: new_session.id.clone(),
        case_id: new_session.case_id.clone(),
        from_version,
        event_id: event.id.clone(),
        event_type: event.event_type.clone(),
        resolved_key: resolved_key.map(str::to_owned),
        from_state: prev.map(|s| s.state.clone()),
        to_state: new_session.state.clone(),
        guard_failed,
        workflow_id: def.id.clone(),
        workflow_version: def.version.clone(),
        flow_hash: flow.content_hash().to_owned(),
        format: new_session.format.clone(),
        decision_hash,
        context_refs: ctx.context_refs.clone(),
        facts_hash,
        actor: event.actor.clone(),
        timestamp: ctx.as_of,
        from_flow_hash,
        mapping_hash,
        prev_result_hash,
        result_hash: String::new(),
    };

    // CRITICAL: Blank both audit.result_hash and new_session.last_result_hash before computing result_hash.
    // Verifiers blank both fields before recomputing to verify audit integrity.
    new_session.last_result_hash = None;
    audit.result_hash = String::new();
    let computed_result_hash = hash_of(&(&new_session, &audit, &outbox, from_version))?;
    audit.result_hash = computed_result_hash.clone();
    new_session.last_result_hash = Some(computed_result_hash);

    Ok(Commit {
        new_session,
        expected_session_version: from_version,
        audit,
        kernel_version: KERNEL_VERSION.to_owned(),
        dedup_key,
        outbox,
    })
}

/// Advance check 6 for one supplied, declared fact (kernel-spec.md, section 4).
fn check_fact(name: &str, decl: &FactDeclaration, value: &FactValue) -> Result<(), KernelError> {
    let invalid = |reason: &str| KernelError::InvalidFactValue {
        fact: name.to_owned(),
        reason: reason.to_owned(),
    };
    match (decl, value) {
        (FactDeclaration::Statuses(allowed), FactValue::Status(status)) => {
            if allowed.contains(status) {
                Ok(())
            } else {
                Err(KernelError::InvalidFactStatus {
                    fact: name.to_owned(),
                    status: status.clone(),
                })
            }
        }
        (FactDeclaration::Statuses(_), FactValue::Int(_)) => Err(invalid("not_string")),
        (FactDeclaration::Int(_), FactValue::Status(_)) => Err(invalid("not_integer")),
        (FactDeclaration::Int(_), FactValue::Int(i)) => match decl.int_bounds() {
            Ok(Some((min, max))) if (min..=max).contains(i) => Ok(()),
            _ => Err(invalid("out_of_range")),
        },
    }
}

fn check_guard_facts_present(
    guard: &mowa_flow::Guard,
    declared_facts: &BTreeMap<String, FactDeclaration>,
    facts: &DecisionFacts,
) -> Result<(), KernelError> {
    match guard {
        mowa_flow::Guard::StatusIs { target, .. }
        | mowa_flow::Guard::FactCompare { target, .. }
        | mowa_flow::Guard::AsofCompare { target, .. } => {
            if !facts.facts.contains_key(target) {
                return Err(KernelError::MissingRequiredFact {
                    fact: target.clone(),
                });
            }
            Ok(())
        }
        mowa_flow::Guard::NoneWithStatus { prefix, .. } => {
            // Every declared status fact starting with `prefix` must be present;
            // integer facts have no status and are skipped.
            for (declared_key, decl) in declared_facts {
                if declared_key.starts_with(prefix.as_str())
                    && !decl.is_int()
                    && !facts.facts.contains_key(declared_key)
                {
                    return Err(KernelError::MissingRequiredFact {
                        fact: declared_key.clone(),
                    });
                }
            }
            Ok(())
        }
        mowa_flow::Guard::AllOf { guards } | mowa_flow::Guard::AnyOf { guards } => {
            for g in guards {
                check_guard_facts_present(g, declared_facts, facts)?;
            }
            Ok(())
        }
        mowa_flow::Guard::Not { guard } => check_guard_facts_present(guard, declared_facts, facts),
        mowa_flow::Guard::StateAge { .. } => Ok(()),
    }
}

fn not_active(def: &FlowDefinition) -> KernelError {
    KernelError::FlowNotActive {
        flow_id: def.id.clone(),
        version: def.version.clone(),
    }
}
