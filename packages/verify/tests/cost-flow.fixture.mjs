// The made-up agent tool-call flow with a cost limit, shared by the diff and migration tests.
export const baseFlow = {
  id: "example.agent-cost-guardrail",
  version: "1",
  status: "ACTIVE",
  description: "An agent proposes a tool call; cheap calls run at once, others wait for a person.",
  startNode: "waiting",
  startActors: ["AI", "HUMAN"],
  declaredFacts: {
    "policy:allowlist": ["PASS", "FAIL"],
    "call:cost_cents": { type: "int", min: 0, max: 10_000_000 },
  },
  nodes: {
    waiting: {
      id: "waiting", type: "intake", tier: "T1",
      transitions: {
        PROPOSE_TOOL_CALL: {
          to: "auto_approved",
          allowedActors: ["AI"],
          guard: {
            op: "all_of",
            guards: [
              { op: "none_with_status", prefix: "policy:", status: "FAIL" },
              { op: "fact_compare", target: "call:cost_cents", cmp: "le", value: 500 },
            ],
          },
          onGuardFail: "proposed",
        },
        CLOSE: { to: "closed", allowedActors: ["HUMAN"] },
      },
    },
    proposed: {
      id: "proposed", type: "approval", tier: "T2",
      transitions: {
        APPROVE_CALL: { to: "executed", allowedActors: ["HUMAN"] },
        REJECT_CALL: { to: "waiting", allowedActors: ["HUMAN"] },
      },
    },
    auto_approved: {
      id: "auto_approved", type: "action", tier: "T0",
      onEnter: [{ kind: "call_tool", payload: { approved: "auto" } }],
      transitions: { REPORT_RESULT: { to: "waiting", allowedActors: ["AI"] } },
    },
    executed: {
      id: "executed", type: "action", tier: "T0",
      onEnter: [{ kind: "call_tool", payload: { approved: "person" } }],
      transitions: { REPORT_RESULT: { to: "waiting", allowedActors: ["AI"] } },
    },
    closed: { id: "closed", type: "outcome", tier: "T0", terminal: true },
  },
  effectiveFrom: 0,
};

export const ai = { type: "AI", id: "agent:test" };
export const human = { type: "HUMAN", id: "person:reviewer" };
export const facts = (cost, extra = {}) => ({ facts: { "policy:allowlist": "PASS", "call:cost_cents": cost, ...extra } });

