// The commands that record a person's decision (act as a person, confirm, reject) need a
// person at a terminal (host-contract.md, section 7). An agent with a shell that runs as
// the same OS user could otherwise run them and have a "human" approval recorded. The
// command runs only in an interactive terminal, and only after the person types the case
// id back. This raises the bar; it is not a cryptographic proof of a person. The strong
// setup is to run `mowa-mcp serve` as an OS user the agent is not (docs in the README).

/** What the check needs: whether stdin is a terminal, the environment, and a way to ask. */
export interface PersonCheckIo {
  isTTY: boolean;
  env: Record<string, string | undefined>;
  ask(question: string): Promise<string>;
  warn(message: string): void;
}

export type PersonCheck = { ok: true } | { ok: false; message: string };

/** Opts out of the check, for scripts on a machine where no agent has a shell. */
export const UNATTENDED_ENV = "MOWA_MCP_UNATTENDED";

/**
 * Asks the person to type `caseId` back before `what` (for example "confirm effect
 * ef-1"). Refuses without an interactive terminal unless MOWA_MCP_UNATTENDED=1.
 */
export async function checkPerson(caseId: string, what: string, io: PersonCheckIo): Promise<PersonCheck> {
  if (io.env[UNATTENDED_ENV] === "1") {
    io.warn(`${UNATTENDED_ENV}=1: recording a person's decision without asking at a terminal. Use this only where no agent has a shell.`);
    return { ok: true };
  }
  if (!io.isTTY) {
    return {
      ok: false,
      message:
        `refused: '${what}' records a person's decision, so it runs only in an interactive terminal, ` +
        `where you type the case id to confirm. An agent's tool call cannot answer that. ` +
        `For scripts on a machine where no agent has a shell, set ${UNATTENDED_ENV}=1.`,
    };
  }
  const answer = (await io.ask(`To ${what} on case ${caseId}, type the case id: `)).trim();
  if (answer !== caseId) return { ok: false, message: `refused: you typed '${printable(answer)}', not '${caseId}'. Nothing was recorded.` };
  return { ok: true };
}

/**
 * Text from the store, made safe to print in a terminal: control characters (which could
 * forge lines or move the cursor) are shown as \u escapes.
 */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
