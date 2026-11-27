/// Port of Distributed Saga Orchestrator with Compensating Rollback Stack (MIT License).
/// Spec: Hector Garcia-Molina & Kenneth Salem (SIGMOD 1987) — Sagas.
///
/// Formally verified durable Saga execution statechart:
/// - Executes forward workflow steps (`step_ok(step_id, comp_action)`), pushing each
///   completed step's compensation onto `comp_stack`.
/// - On `step_failed(reason)`, transitions to `compensating` and unwinds `comp_stack` in
///   strict LIFO reverse order via `emit compensate(step_id, comp_action)` until empty,
///   then transitions to `rolled_back`!
/// - Formal `invariant`s prove `steps_completed >= 0`, `compensations_run <= steps_completed`,
///   and `comp_stack.len <= steps_completed` at every single transition!

var steps_completed: int = 0
var compensations_run: int = 0
var comp_stack: list = []
var failure_reason: str = ""

invariant steps_completed >= 0
invariant compensations_run >= 0
invariant compensations_run <= steps_completed
invariant comp_stack.len <= steps_completed

view status(): record = {
  steps_completed: steps_completed,
  compensations_run: compensations_run,
  pending_compensations: comp_stack.len,
  failure_reason: failure_reason,
}

state running {
  on step_ok(step_id: str, comp_action: str) {
    steps_completed += 1
    comp_stack = [...comp_stack, { step_id: step_id, action: comp_action }]
    emit recorded(step_id, steps_completed)
  }
  on finish() {
    comp_stack = []
    -> committed(steps_completed)
  }
  on step_failed(reason: str) {
    failure_reason = reason
    if comp_stack.len == 0 {
      -> rolled_back(reason, 0)
    }
    -> compensating
  }
}

state compensating {
  on run_next_compensation() {
    if comp_stack.len == 0 {
      -> rolled_back(failure_reason, compensations_run)
    }
    top = comp_stack[comp_stack.len - 1]
    comp_stack = comp_stack.slice(0, comp_stack.len - 1)
    compensations_run += 1
    emit compensate(top.step_id, top.action)
    if comp_stack.len == 0 {
      -> rolled_back(failure_reason, compensations_run)
    }
  }
}

final state committed(total_steps)
final state rolled_back(reason, compensated_count)
