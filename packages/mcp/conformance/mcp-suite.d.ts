/** One MCP session over some transport. */
export interface McpConnection {
  /** Sends a JSON-RPC request and resolves to its response. */
  send(method: string, params?: Record<string, unknown>): Promise<{ result?: any; error?: { code: number; message: string; data?: any } }>;
  /** Sends a JSON-RPC notification (no response). */
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

export interface McpSuiteOptions {
  /** Opens a new MCP session. */
  connect(): Promise<McpConnection>;
  /** The actor id the host must record for this agent, e.g. "ai:agent-1". */
  agentId: string;
  /** The host decides with these facts from now on. */
  setFacts(facts: Record<string, string>): void | Promise<void>;
  /** A person takes a move on a case, outside MCP. */
  personAct(caseId: string, event: string): Promise<unknown>;
  /** A person confirms an effect; resolves to its receipt (with resultHash). */
  personConfirm(effectId: string): Promise<{ resultHash: string }>;
  /** The case's verification bundle. */
  exportBundle(caseId: string): Promise<unknown>;
  /**
   * Does the host give agents a case's full bundle (`mowa://case/{id}/bundle`)? Default
   * true. A host that keeps bundles for people says false, and the suite checks that the
   * agent's read is refused instead.
   */
  agentBundles?: boolean;
}

/** The example flow every host under test serves for new cases. */
export const EXAMPLE_FLOW: string;
/** Per-request metadata the suite sends (clientInfo name "suite-agent"). */
export const META: Record<string, unknown>;

/** Registers the MCP conformance tests (node:test) for one host and transport. */
export function mcpSuite(name: string, options: McpSuiteOptions): void;
