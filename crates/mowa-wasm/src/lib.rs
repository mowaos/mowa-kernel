//! WASM boundary: one JSON string in, one JSON string out.
//!
//! Specified in docs/host-contract.md, section 1 (all JSON camelCase, see `mowa-core` types):
//!   startJson     request = { sessionId, event, flow, ctx }
//!   advanceJson   request = { session, event, flow, facts, ctx }
//!   loadFlowJson  request = FlowDefinition JSON
//!                 response = { status: "OK", flowHandle, flowHash } | { status: "FLOW_INVALID", errors }
//!   migrateJson   request = { session, event, oldFlow, newFlow, mapping, ctx } (format draft.3)
//!   dedupKeyJson  request = { op: "START" | "ADVANCE" | "MIGRATE", sessionId, event }
//!                 response = { status: "OK", dedupKey } | { status: "BAD_REQUEST", reason }
//!   kernelVersion response = string (e.g. "0.13.0")
//!   recordFormat  response = string (e.g. "mowa.record/1-draft.1")
//!
//! An event whose `type`, `actor.type` or `actor.id` breaks the identifier rule is
//! refused as { status: "BAD_REQUEST", reason: "BAD_IDENTIFIER", field, value }.
//!
//! `migrateJson` refuses as BAD_REQUEST an event whose type is not `mowa.migrate`, a
//! malformed mapping (migration.md, section 3), and a request with a key twice.
//!
//! In `startJson` and `advanceJson`, the `flow` field (and in `migrateJson`, `oldFlow`
//! and `newFlow`) can be EITHER:
//!   1. A full `FlowDefinition` JSON object, OR
//!   2. A cached `flowHandle` string returned by `loadFlowJson`.
//!
//! Using `flowHandle` avoids re-parsing, re-validating and re-hashing the flow graph on
//! every call. Cached flows are shared, not copied, so a call with a handle costs the
//! same whatever the size of the flow.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use mowa_core::{
    advance, advance_dedup_key, migrate, migrate_dedup_key, start, start_dedup_key, AdvanceInput,
    CanonicalEvent, Commit, DecisionContext, DecisionFacts, KernelError, MigrateInput,
    MigrationMapping, StartInput, WorkflowSession,
};
use mowa_flow::{FlowDefinition, FlowError, ValidatedFlow};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const MAX_CACHE_CAPACITY: usize = 32;

static FLOW_CACHE: Mutex<BTreeMap<String, (u64, Arc<ValidatedFlow>)>> = Mutex::new(BTreeMap::new());
static ACCESS_COUNTER: Mutex<u64> = Mutex::new(0);

fn next_counter() -> u64 {
    if let Ok(mut c) = ACCESS_COUNTER.lock() {
        *c = c.wrapping_add(1);
        *c
    } else {
        0
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FlowInput {
    Handle(String),
    Def(Box<FlowDefinition>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdvanceRequest {
    session: WorkflowSession,
    event: CanonicalEvent,
    flow: FlowInput,
    #[serde(default)]
    facts: DecisionFacts,
    ctx: DecisionContext,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartRequest {
    session_id: String,
    event: CanonicalEvent,
    flow: FlowInput,
    ctx: DecisionContext,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MigrateRequest {
    session: WorkflowSession,
    event: CanonicalEvent,
    old_flow: FlowInput,
    new_flow: FlowInput,
    mapping: MigrationMapping,
    ctx: DecisionContext,
}

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum DedupOp {
    Start,
    Advance,
    Migrate,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DedupRequest {
    op: DedupOp,
    session_id: String,
    event: CanonicalEvent,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "SCREAMING_SNAKE_CASE")]
enum Response {
    Ok {
        commit: Box<Commit>,
    },
    KernelError {
        error: KernelError,
    },
    FlowInvalid {
        errors: Vec<FlowError>,
    },
    FlowHandleNotFound {
        handle: String,
    },
    BadRequest {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        field: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    },
}

impl Response {
    fn bad_request(reason: impl ToString) -> Self {
        Response::BadRequest {
            reason: reason.to_string(),
            field: None,
            value: None,
        }
    }
}

/// Refuses an event that breaks the identifier rule (kernel-spec.md, 2.1).
fn event_identifiers_checked(event: &CanonicalEvent) -> Result<(), Response> {
    match event.bad_identifier() {
        None => Ok(()),
        Some((field, value)) => Err(Response::BadRequest {
            reason: BAD_IDENTIFIER.to_owned(),
            field: Some(field.to_owned()),
            value: Some(value.to_owned()),
        }),
    }
}

const BAD_IDENTIFIER: &str = "BAD_IDENTIFIER";

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "SCREAMING_SNAKE_CASE")]
enum LoadFlowResponse {
    #[serde(rename_all = "camelCase")]
    Ok {
        flow_handle: String,
        flow_hash: String,
    },
    FlowInvalid {
        errors: Vec<FlowError>,
    },
    BadRequest {
        reason: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "SCREAMING_SNAKE_CASE")]
enum DedupResponse {
    #[serde(rename_all = "camelCase")]
    Ok {
        dedup_key: String,
        intent_hash: String,
    },
    BadRequest {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        field: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    },
}

fn to_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| String::from(r#"{"status":"INTERNAL_ERROR"}"#))
}

fn cache_key_for(flow: &ValidatedFlow) -> String {
    let def = flow.definition();
    format!(
        "{}:{:#?}:{}:{}",
        flow.content_hash(),
        def.status,
        def.effective_from,
        def.effective_to.unwrap_or(-1)
    )
}

fn store_in_cache(flow: Arc<ValidatedFlow>) -> String {
    let key = cache_key_for(&flow);
    let counter = next_counter();
    if let Ok(mut cache) = FLOW_CACHE.lock() {
        if cache.len() >= MAX_CACHE_CAPACITY && !cache.contains_key(&key) {
            // Evict least-recently-used key
            if let Some((lru_key, _)) = cache
                .iter()
                .min_by_key(|(_, (c, _))| *c)
                .map(|(k, (c, _))| (k.clone(), *c))
            {
                cache.remove(&lru_key);
            }
        }
        cache.insert(key.clone(), (counter, flow));
    }
    key
}

/// A flow given inline (not as a handle) is checked for duplicate keys, as loadFlowJson
/// checks it. The whole request is walked: it is a flow-sized request either way.
fn inline_flow_checked(input: &str, flow: &FlowInput) -> Result<(), Response> {
    match flow {
        FlowInput::Handle(_) => Ok(()),
        FlowInput::Def(_) => {
            mowa_canon::reject_duplicate_keys(input).map_err(Response::bad_request)
        }
    }
}

fn resolve_flow(input: FlowInput) -> Result<Arc<ValidatedFlow>, Response> {
    match input {
        FlowInput::Handle(handle) => {
            if let Ok(mut cache) = FLOW_CACHE.lock() {
                if let Some((counter, flow)) = cache.get_mut(&handle) {
                    *counter = next_counter();
                    return Ok(Arc::clone(flow));
                }
            }
            Err(Response::FlowHandleNotFound { handle })
        }
        FlowInput::Def(def) => match ValidatedFlow::new(*def) {
            Err(errors) => Err(Response::FlowInvalid { errors }),
            Ok(flow) => {
                let flow = Arc::new(flow);
                store_in_cache(Arc::clone(&flow));
                Ok(flow)
            }
        },
    }
}

pub fn load_flow_json_impl(input: &str) -> String {
    // A flow with a key twice (two transitions named alike) is refused: a reviewer could
    // read one while the other runs (flow-spec.md, section 9).
    if let Err(e) = mowa_canon::reject_duplicate_keys(input) {
        return to_json(&LoadFlowResponse::BadRequest {
            reason: e.to_string(),
        });
    }
    let response = match serde_json::from_str::<FlowDefinition>(input) {
        Err(e) => LoadFlowResponse::BadRequest {
            reason: e.to_string(),
        },
        Ok(def) => match ValidatedFlow::new(def) {
            Err(errors) => LoadFlowResponse::FlowInvalid { errors },
            Ok(flow) => {
                let flow_hash = flow.content_hash().to_owned();
                let flow_handle = store_in_cache(Arc::new(flow));
                LoadFlowResponse::Ok {
                    flow_handle,
                    flow_hash,
                }
            }
        },
    };
    to_json(&response)
}

/// A session of this kernel's format must carry `stateEnteredAt` (kernel-spec.md,
/// section 2.4). A session of another format is left to the kernel's format check, so
/// it gets `UNSUPPORTED_FORMAT`, not `BAD_REQUEST`.
fn session_fields_checked(session: &WorkflowSession) -> Result<(), Response> {
    session_fields_checked_for(session, &[mowa_core::RECORD_FORMAT])
}

/// As `session_fields_checked`, for the formats an operation reads: `migrate` also reads
/// the previous format, whose sessions carry `stateEnteredAt` too.
fn session_fields_checked_for(session: &WorkflowSession, formats: &[&str]) -> Result<(), Response> {
    if formats.contains(&session.format.as_str()) && session.state_entered_at.is_none() {
        return Err(Response::bad_request(
            "missing field `stateEnteredAt` in a session of this format",
        ));
    }
    Ok(())
}

pub fn advance_json_impl(input: &str) -> String {
    let response = match serde_json::from_str::<AdvanceRequest>(input) {
        Err(e) => Response::bad_request(e),
        Ok(req) => {
            match event_identifiers_checked(&req.event)
                .and_then(|()| session_fields_checked(&req.session))
                .and_then(|()| inline_flow_checked(input, &req.flow))
                .and_then(|()| resolve_flow(req.flow))
            {
                Err(resp) => resp,
                Ok(flow) => match advance(AdvanceInput {
                    session: &req.session,
                    event: &req.event,
                    flow: &flow,
                    facts: &req.facts,
                    ctx: &req.ctx,
                }) {
                    Ok(commit) => Response::Ok {
                        commit: Box::new(commit),
                    },
                    Err(error) => Response::KernelError { error },
                },
            }
        }
    };
    to_json(&response)
}

pub fn start_json_impl(input: &str) -> String {
    let response = match serde_json::from_str::<StartRequest>(input) {
        Err(e) => Response::bad_request(e),
        Ok(req) => {
            match event_identifiers_checked(&req.event)
                .and_then(|()| inline_flow_checked(input, &req.flow))
                .and_then(|()| resolve_flow(req.flow))
            {
                Err(resp) => resp,
                Ok(flow) => match start(StartInput {
                    session_id: &req.session_id,
                    event: &req.event,
                    flow: &flow,
                    ctx: &req.ctx,
                }) {
                    Ok(commit) => Response::Ok {
                        commit: Box::new(commit),
                    },
                    Err(error) => Response::KernelError { error },
                },
            }
        }
    };
    to_json(&response)
}

pub fn migrate_json_impl(input: &str) -> String {
    let response = match serde_json::from_str::<MigrateRequest>(input) {
        Err(e) => Response::bad_request(e),
        Ok(req) => {
            let checked = mowa_canon::reject_duplicate_keys(input)
                .map_err(Response::bad_request)
                .and_then(|()| event_identifiers_checked(&req.event))
                .and_then(|()| {
                    if req.event.event_type == mowa_core::MIGRATE_EVENT_TYPE {
                        Ok(())
                    } else {
                        Err(Response::bad_request(format!(
                            "a migration event must have type {}",
                            mowa_core::MIGRATE_EVENT_TYPE
                        )))
                    }
                })
                .and_then(|()| match req.mapping.shape_problem() {
                    None => Ok(()),
                    Some(problem) => Err(Response::bad_request(problem)),
                })
                .and_then(|()| {
                    session_fields_checked_for(
                        &req.session,
                        &[mowa_core::RECORD_FORMAT, mowa_core::PREVIOUS_FORMAT],
                    )
                });
            match checked
                .and_then(|()| resolve_flow(req.old_flow))
                .and_then(|old| resolve_flow(req.new_flow).map(|new| (old, new)))
            {
                Err(resp) => resp,
                Ok((old_flow, new_flow)) => match migrate(MigrateInput {
                    session: &req.session,
                    event: &req.event,
                    old_flow: &old_flow,
                    new_flow: &new_flow,
                    mapping: &req.mapping,
                    ctx: &req.ctx,
                }) {
                    Ok(commit) => Response::Ok {
                        commit: Box::new(commit),
                    },
                    Err(error) => Response::KernelError { error },
                },
            }
        }
    };
    to_json(&response)
}

pub fn dedup_key_json_impl(input: &str) -> String {
    let response = match serde_json::from_str::<DedupRequest>(input) {
        Err(e) => DedupResponse::BadRequest {
            reason: e.to_string(),
            field: None,
            value: None,
        },
        Ok(req) => match req.event.bad_identifier() {
            Some((field, value)) => DedupResponse::BadRequest {
                reason: BAD_IDENTIFIER.to_owned(),
                field: Some(field.to_owned()),
                value: Some(value.to_owned()),
            },
            None => match mowa_core::ids::intent_hash(&req.event) {
                Err(e) => DedupResponse::BadRequest {
                    reason: e.to_string(),
                    field: None,
                    value: None,
                },
                Ok(intent_hash) => DedupResponse::Ok {
                    dedup_key: match req.op {
                        DedupOp::Start => start_dedup_key(&req.session_id, &req.event),
                        DedupOp::Advance => advance_dedup_key(&req.session_id, &req.event),
                        DedupOp::Migrate => migrate_dedup_key(&req.session_id, &req.event),
                    },
                    intent_hash,
                },
            },
        },
    };
    to_json(&response)
}

#[wasm_bindgen(js_name = loadFlowJson)]
pub fn load_flow_json(input: &str) -> String {
    load_flow_json_impl(input)
}

#[wasm_bindgen(js_name = advanceJson)]
pub fn advance_json(input: &str) -> String {
    advance_json_impl(input)
}

#[wasm_bindgen(js_name = startJson)]
pub fn start_json(input: &str) -> String {
    start_json_impl(input)
}

#[wasm_bindgen(js_name = migrateJson)]
pub fn migrate_json(input: &str) -> String {
    migrate_json_impl(input)
}

#[wasm_bindgen(js_name = dedupKeyJson)]
pub fn dedup_key_json(input: &str) -> String {
    dedup_key_json_impl(input)
}

#[wasm_bindgen(js_name = kernelVersion)]
pub fn kernel_version() -> String {
    mowa_core::KERNEL_VERSION.to_string()
}

#[wasm_bindgen(js_name = recordFormat)]
pub fn record_format() -> String {
    mowa_core::RECORD_FORMAT.to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn flow_json() -> Value {
        json!({
            "id": "F", "version": "1", "status": "ACTIVE", "startNode": "A",
            "startActors": ["SYSTEM"], "effectiveFrom": 0,
            "declaredFacts": {
                "doc:invoice": ["VERIFIED", "MISSING"]
            },
            "nodes": {
                "A": {
                    "id": "A", "type": "t", "tier": "T1",
                    "transitions": {
                        "go": {
                            "to": "B", "allowedActors": ["SYSTEM"],
                            "guard": {"op": "status_is", "target": "doc:invoice", "status": "VERIFIED"},
                            "onGuardFail": "B"
                        }
                    }
                },
                "B": {"id": "B", "type": "t", "tier": "T1", "terminal": true}
            }
        })
    }

    fn event_json(event_type: &str) -> Value {
        json!({
            "id": "E", "type": event_type, "source": "t", "caseId": "C", "timestamp": 1,
            "idempotencyKey": "k", "actor": {"type": "SYSTEM", "id": "x"}, "payload": {}
        })
    }

    fn ctx_json() -> Value {
        json!({"asOf": 10, "contextRefs": {"snapshotId": "S1"}})
    }

    fn call(f: fn(&str) -> String, req: &Value) -> Value {
        serde_json::from_str(&f(&req.to_string())).unwrap()
    }

    fn started_session() -> Value {
        let req = json!({
            "sessionId": "S", "event": event_json("OPEN"),
            "flow": flow_json(), "ctx": ctx_json()
        });
        let out = call(start_json_impl, &req);
        assert_eq!(out["status"], "OK");
        out["commit"]["newSession"].clone()
    }

    fn advance_request(session: Value, event_type: &str, facts: Value) -> Value {
        json!({
            "session": session, "event": event_json(event_type), "flow": flow_json(),
            "facts": facts, "ctx": ctx_json()
        })
    }

    #[test]
    fn start_then_advance_round_trip() {
        let session = started_session();
        assert_eq!(session["state"], "A");
        assert_eq!(session["version"], 0);

        let facts = json!({"facts": {"doc:invoice": "VERIFIED"}});
        let out = call(advance_json_impl, &advance_request(session, "go", facts));
        assert_eq!(out["status"], "OK");
        assert_eq!(out["commit"]["newSession"]["state"], "B");
        assert_eq!(out["commit"]["expectedSessionVersion"], 0);
    }

    #[test]
    fn cached_flow_handle_works_for_start_and_advance() {
        let load_out = call(load_flow_json_impl, &flow_json());
        assert_eq!(load_out["status"], "OK");
        let handle = load_out["flowHandle"].as_str().unwrap();

        let start_req = json!({
            "sessionId": "S_CACHED", "event": event_json("OPEN"),
            "flow": handle, "ctx": ctx_json()
        });
        let start_out = call(start_json_impl, &start_req);
        assert_eq!(start_out["status"], "OK");
        let session = start_out["commit"]["newSession"].clone();

        let adv_req = json!({
            "session": session, "event": event_json("go"), "flow": handle,
            "facts": {"facts": {"doc:invoice": "VERIFIED"}}, "ctx": ctx_json()
        });
        let adv_out = call(advance_json_impl, &adv_req);
        assert_eq!(adv_out["status"], "OK");
        assert_eq!(adv_out["commit"]["newSession"]["state"], "B");
    }

    #[test]
    fn missing_flow_handle_returns_bad_request() {
        let adv_req = json!({
            "session": started_session(), "event": event_json("go"), "flow": "nonexistent_handle",
            "facts": {}, "ctx": ctx_json()
        });
        let out = call(advance_json_impl, &adv_req);
        assert_eq!(out["status"], "FLOW_HANDLE_NOT_FOUND");
        assert_eq!(out["handle"], "nonexistent_handle");
    }

    #[test]
    fn start_commit_is_an_insert() {
        let req = json!({
            "sessionId": "S", "event": event_json("OPEN"),
            "flow": flow_json(), "ctx": ctx_json()
        });
        let out = call(start_json_impl, &req);
        assert_eq!(out["commit"]["expectedSessionVersion"], Value::Null);
        assert_eq!(out["commit"]["audit"]["fromState"], Value::Null);
    }

    #[test]
    fn errors_are_structured_not_panics() {
        let out = call(
            advance_json_impl,
            &advance_request(started_session(), "nope", json!({})),
        );
        assert_eq!(out["status"], "KERNEL_ERROR");
        assert_eq!(out["error"]["code"], "NO_TRANSITION");

        let out: Value = serde_json::from_str(&advance_json_impl("{not json")).unwrap();
        assert_eq!(out["status"], "BAD_REQUEST");
    }

    #[test]
    fn dedup_key_matches_the_commit() {
        let session = started_session();
        let facts = json!({"facts": {"doc:invoice": "VERIFIED"}});
        let commit = call(advance_json_impl, &advance_request(session, "go", facts));
        let req = json!({"op": "ADVANCE", "sessionId": "S", "event": event_json("go")});
        let out = call(dedup_key_json_impl, &req);
        assert_eq!(out["status"], "OK");
        assert_eq!(out["dedupKey"], commit["commit"]["dedupKey"]);
        assert!(out["intentHash"].is_string());
    }

    #[test]
    fn a_flow_with_a_key_twice_is_refused() {
        // Two transitions named "go" from A: JSON parsers keep one, so the text a person
        // reviews and the flow that runs could differ.
        let text = flow_json().to_string().replacen(
            r#""go":{"#,
            r#""go":{"to":"A","allowedActors":["SYSTEM"]},"go":{"#,
            1,
        );
        assert!(
            text.contains(r#""go":{"to":"A""#),
            "the test text has the duplicate"
        );
        let out: Value = serde_json::from_str(&load_flow_json_impl(&text)).unwrap();
        assert_eq!(out["status"], "BAD_REQUEST");
        assert!(out["reason"]
            .as_str()
            .unwrap()
            .contains("duplicate key 'go'"));
        // The same flow, inline in a start request, is refused too.
        let req = format!(
            r#"{{"sessionId":"S","event":{},"flow":{},"ctx":{{"asOf":1,"contextRefs":{{}}}}}}"#,
            event_json("init"),
            text
        );
        let out: Value = serde_json::from_str(&start_json_impl(&req)).unwrap();
        assert_eq!(out["status"], "BAD_REQUEST");
        // Without the duplicate, it loads.
        let ok: Value =
            serde_json::from_str(&load_flow_json_impl(&flow_json().to_string())).unwrap();
        assert_eq!(ok["status"], "OK");
    }
}
