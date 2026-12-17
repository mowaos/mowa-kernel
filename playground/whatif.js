// "What if the rules changed?": a seeded history of past cases on an AI tool-call flow
// with a cost limit, and the candidate flows to replay it under. No DOM, so the Node
// tests and the page run the same code. The diff itself is @mowaos/verify's diffBundles
// and diffSession, the same code as `mowa-verify diff` (docs/replay-diff.md).

export const HISTORY_SEED = 20261217;
export const HISTORY_CASES = 200;
export const DEFAULT_LIMIT = 500;
export const APPROVERS = ["HUMAN", "SUPERVISOR"];
// A fixed clock: the same history, with the same hashes, on every machine.
const T0 = Date.UTC(2026, 0, 1);

export const WHATIF_FLOW = {
  id: "example.ai-tool-cost-limit",
  version: "1",
  status: "ACTIVE",
  description: "An AI agent proposes a tool call. Calls over the cost limit, or failing a policy check, go to review; a person approves the rest.",
  startNode: "waiting",
  startActors: ["SYSTEM"],
  declaredFacts: {
    "policy:allowlist": ["PASS", "FAIL"],
    "call:cost_cents": { type: "int", min: 0, max: 1_000_000 },
  },
  nodes: {
    waiting: {
      id: "waiting", type: "intake", tier: "T1",
      transitions: {
        PROPOSE_TOOL_CALL: {
          to: "proposed",
          allowedActors: ["AI"],
          guard: {
            op: "all_of",
            guards: [
              { op: "none_with_status", prefix: "policy:", status: "FAIL" },
              { op: "fact_compare", target: "call:cost_cents", cmp: "le", value: DEFAULT_LIMIT },
            ],
          },
          onGuardFail: "blocked",
        },
      },
    },
    proposed: {
      id: "proposed", type: "approval", tier: "T2",
      transitions: {
        APPROVE_CALL: { to: "executed", allowedActors: ["HUMAN"] },
        REJECT_CALL: { to: "waiting", allowedActors: ["HUMAN"] },
      },
    },
    blocked: {
      id: "blocked", type: "review", tier: "T2",
      onEnter: [{ kind: "flag_for_review", payload: { reason: "policy or cost" } }],
      transitions: { DISMISS: { to: "waiting", allowedActors: ["HUMAN"] } },
    },
    executed: {
      id: "executed", type: "action", tier: "T0",
      onEnter: [{ kind: "call_tool", payload: { tool: "web_search" } }],
      transitions: { NEXT_TASK: { to: "waiting", allowedActors: ["SYSTEM"] } },
    },
  },
  effectiveFrom: 0,
};

/** Small seeded generator (mulberry32): the same numbers on every machine. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Record `cases` past cases on the real kernel, as a host would, and return them as a
 * verification bundle. Same seed, same bundle, byte for byte.
 */
export function generateHistory(kernel, { seed = HISTORY_SEED, cases = HISTORY_CASES } = {}) {
  const random = seeded(seed);
  const loaded = JSON.parse(kernel.loadFlowJson(JSON.stringify(WHATIF_FLOW)));
  if (loaded.status !== "OK") throw new Error(`what-if flow: ${JSON.stringify(loaded)}`);
  const sessions = [];
  for (let c = 0; c < cases; c++) {
    const sessionId = `past-${String(c + 1).padStart(3, "0")}`;
    const caseId = `case-${String(c + 1).padStart(3, "0")}`;
    const cost = 50 + Math.floor(random() * 146) * 10; // 50 to 1,500 cents
    const allowlist = random() < 0.1 ? "FAIL" : "PASS";
    const approve = random() < 0.8;
    const facts = { facts: { "policy:allowlist": allowlist, "call:cost_cents": cost } };
    const steps = [];
    let session = null;
    const fire = (type, actorType, payload = {}) => {
      const n = steps.length;
      const timestamp = T0 + c * 60_000 + n * 1_000;
      const event = {
        id: `${sessionId}-e${n}`, type, source: "playground", caseId, timestamp,
        idempotencyKey: `${sessionId}-k${n}`, actor: { type: actorType, id: `${actorType.toLowerCase()}-1` }, payload,
      };
      const ctx = { asOf: timestamp, contextRefs: {} };
      const step = n === 0 ? { call: "start", event, ctx } : { call: "advance", event, facts, ctx };
      const req = n === 0 ? { sessionId, event, flow: WHATIF_FLOW, ctx } : { session, event, flow: WHATIF_FLOW, facts, ctx };
      const out = JSON.parse(n === 0 ? kernel.startJson(JSON.stringify(req)) : kernel.advanceJson(JSON.stringify(req)));
      if (out.status !== "OK") throw new Error(`history ${sessionId} step ${n}: ${JSON.stringify(out)}`);
      steps.push({ ...step, commit: out.commit });
      session = out.commit.newSession;
      return session.state;
    };
    fire("TASK_RECEIVED", "SYSTEM");
    const state = fire("PROPOSE_TOOL_CALL", "AI", { tool: "web_search", cost_cents: cost });
    if (state === "blocked") {
      fire("DISMISS", "HUMAN");
    } else if (approve) {
      fire("APPROVE_CALL", "HUMAN");
      fire("NEXT_TASK", "SYSTEM");
    } else {
      fire("REJECT_CALL", "HUMAN");
    }
    sessions.push({ sessionId, steps });
  }
  return {
    format: "mowa.verification-bundle/1",
    kernelVersion: kernel.kernelVersion(),
    flows: { [loaded.flowHash]: WHATIF_FLOW },
    sessions,
  };
}

/** The candidate flow for the simple controls: a cost limit and who may approve. */
export function candidateFlow({ limit = DEFAULT_LIMIT, approver = "HUMAN" } = {}) {
  const f = JSON.parse(JSON.stringify(WHATIF_FLOW));
  f.version = "what-if";
  f.nodes.waiting.transitions.PROPOSE_TOOL_CALL.guard.guards[1].value = limit;
  f.nodes.proposed.transitions.APPROVE_CALL.allowedActors = [approver];
  return f;
}

/** Plain words for one outcome of a diff (verify's DiffOutcome). */
export function describeOutcome(o) {
  if (!o) return "—";
  if ("refusal" in o) return `refused: ${o.refusal}`;
  const effects = o.effects.map((e) => e.kind);
  return `${o.toState}${o.guardFailed ? " (a check failed)" : ""}${effects.length ? ` + ${effects.join(", ")}` : ""}`;
}
