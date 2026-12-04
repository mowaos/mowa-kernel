// The commands that record a person's decision (act as a person, confirm, reject) need a
// person at a terminal (host-contract.md, section 7). An agent with a shell that runs as
// the same OS user could otherwise run them and have a "human" approval recorded. The
// command runs only in an interactive terminal, and only after the person types the case
// id back. This raises the bar; it is not a cryptographic proof of a person. The strong
// setup is to run `mowa-mcp serve` as an OS user the agent is not (docs in the README).

import { dirname } from "node:path";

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

/** Parses `PPid:` and the real UID from Linux `/proc/<pid>/status`. */
export function procStatusIds(statusText: string): { ppid?: number; uid?: number } {
  const ppidMatch = /^PPid:\s+(\d+)/m.exec(statusText);
  const uidMatch = /^Uid:\s+(\d+)/m.exec(statusText);
  return {
    ...(ppidMatch ? { ppid: Number(ppidMatch[1]) } : {}),
    ...(uidMatch ? { uid: Number(uidMatch[1]) } : {}),
  };
}

/**
 * Finds the UID of the OS user that launched `serve` (docs/host-contract.md, section 7):
 * `SUDO_UID` when started via `sudo -u`, otherwise walking up parent processes (up to 3
 * hops past `npx`/`sh` wrappers) to see whether a supervisor of another UID (`systemd`,
 * `runuser`, `doas`) started it or the serving user's own session did.
 */
export function resolveLauncherUid(options: {
  servingUid: number | undefined;
  ppid: number;
  env: Record<string, string | undefined>;
  readProcStatus?: (pid: number) => string | null;
  psUid?: (pid: number) => number | null;
}): number | undefined {
  const { servingUid, env } = options;
  if (servingUid === undefined) return undefined;
  if (env.SUDO_UID !== undefined && /^\d+$/.test(env.SUDO_UID)) {
    return Number(env.SUDO_UID);
  }
  let pid = options.ppid;
  for (let hop = 0; hop < 3 && pid > 0; hop++) {
    const text = options.readProcStatus?.(pid) ?? null;
    if (text !== null) {
      const info = procStatusIds(text);
      if (info.uid !== undefined && info.uid !== servingUid) return info.uid;
      if (!info.ppid || info.ppid === pid || pid === 1) break;
      pid = info.ppid;
      continue;
    }
    const uid = options.psUid?.(pid) ?? null;
    if (uid !== null && uid !== servingUid) return uid;
    break;
  }
  return servingUid;
}

/**
 * Checks whether an agent running as the launching OS user could reach `serve`'s files:
 * - `serve` itself runs as the launching OS user (`servingUid === launcherUid`), or
 * - a protected file or its folder is writable by group/others, or owned by a non-root
 *   launching OS user.
 * The server owning its own database (`0600` in a `0700`/`0755` folder) when started as a
 * separate OS user passes with zero problems.
 */
export function serveIsolationProblems(params: {
  servingUid: number | undefined;
  launcherUid: number | undefined;
  files: [string, string | undefined][];
  stat: (path: string) => { uid: number; mode: number } | null;
}): string[] {
  const { servingUid, launcherUid, files, stat } = params;
  if (servingUid === undefined) return [];
  const problems: string[] = [];
  const push = (msg: string) => {
    if (!problems.includes(msg)) problems.push(msg);
  };
  if (launcherUid !== undefined && launcherUid === servingUid) {
    push("serve is running as the same OS user that started it");
  }
  const checkLauncherOwner = launcherUid !== undefined && launcherUid !== 0 && launcherUid !== servingUid;
  for (const [what, filePath] of files) {
    if (!filePath) continue;
    const st = stat(filePath);
    if (st) {
      if ((st.mode & 0o022) !== 0) push(`the ${what} ${filePath} is writable by group or others`);
      else if (checkLauncherOwner && st.uid === launcherUid) push(`the ${what} ${filePath} is owned by the launching OS user`);
    }
    const dir = dirname(filePath);
    const dst = stat(dir);
    if (dst) {
      if ((dst.mode & 0o022) !== 0) push(`the folder ${dir} of the ${what} is writable by group or others`);
      else if (checkLauncherOwner && dst.uid === launcherUid) push(`the folder ${dir} of the ${what} is owned by the launching OS user`);
    }
  }
  return problems;
}
