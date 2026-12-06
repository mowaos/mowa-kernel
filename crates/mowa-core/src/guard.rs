use mowa_flow::Guard;

use crate::error::KernelError;
use crate::types::{DecisionFacts, FactValue};

/// What a guard can read: the declared facts, the step's `asOf` and the session's
/// `stateEnteredAt` (kernel-spec.md, section 5.2).
#[derive(Debug, Clone, Copy)]
pub struct GuardEnv<'a> {
    pub facts: &'a DecisionFacts,
    pub as_of: i64,
    pub state_entered_at: i64,
}

/// Total, pure evaluation of a guard. Recursion depth is bounded by
/// `mowa_flow::MAX_GUARD_DEPTH`, enforced when the flow is validated.
///
/// Evaluation never short-circuits: every node is evaluated, depth-first, children in
/// order, so the first `GUARD_OVERFLOW` in that order is reported whatever the other
/// branches decide. A comparison on a fact that is missing or of the other kind is
/// false; `advance` rules out both before evaluating.
pub fn eval_guard(guard: &Guard, env: &GuardEnv<'_>) -> Result<bool, KernelError> {
    Ok(match guard {
        Guard::AllOf { guards } => {
            let mut all = true;
            for g in guards {
                all &= eval_guard(g, env)?;
            }
            all
        }
        Guard::AnyOf { guards } => {
            let mut any = false;
            for g in guards {
                any |= eval_guard(g, env)?;
            }
            any
        }
        Guard::Not { guard } => !eval_guard(guard, env)?,
        Guard::StatusIs { target, status } => matches!(
            env.facts.facts.get(target),
            Some(FactValue::Status(s)) if s == status
        ),
        Guard::NoneWithStatus { prefix, status } => !env.facts.facts.iter().any(|(k, v)| {
            k.starts_with(prefix.as_str()) && matches!(v, FactValue::Status(s) if s == status)
        }),
        Guard::FactCompare { target, cmp, value } => match env.facts.facts.get(target) {
            Some(FactValue::Int(f)) => cmp.holds(*f, value.0),
            _ => false,
        },
        Guard::AsofCompare {
            target,
            cmp,
            offset_ms,
        } => match env.facts.facts.get(target) {
            Some(FactValue::Int(f)) => {
                let shifted = f.checked_add(offset_ms.0).ok_or_else(|| overflow(guard))?;
                cmp.holds(env.as_of, shifted)
            }
            _ => false,
        },
        Guard::StateAge { cmp, ms } => {
            let age = env
                .as_of
                .checked_sub(env.state_entered_at)
                .ok_or_else(|| overflow(guard))?;
            cmp.holds(age, ms.0)
        }
    })
}

fn overflow(guard: &Guard) -> KernelError {
    KernelError::GuardOverflow {
        op: guard.op().to_owned(),
    }
}
