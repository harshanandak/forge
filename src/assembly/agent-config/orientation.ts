import { isObject } from "../../core/config/pointer.ts";
import { withAgentConfigLock } from "./trust-store.ts";
import {
  outcome,
  settle,
  type Claims,
} from "../../blocks/agent-config/write-back.ts";
import {
  pushTargets,
  shellCommand,
} from "../../blocks/agent-config/hook-targets.ts";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  entryIdentity,
  readPrivateText,
  removeDurable,
  writePrivateTextAtomic,
} from "../../adapters/fs/durable-io.ts";
import { nodeProjectPathProbe } from "../../adapters/fs/project-files.ts";
import { createProcessPort } from "../../adapters/process/index.ts";
import { ensurePrivateDirectory } from "../../adapters/store-sqlite/file-ops.ts";
import {
  orientationDecision,
  type HookInput,
} from "../../blocks/agent-config/orientation.ts";
import { PREFLIGHT_MAX_BYTES } from "../../blocks/work/project-preflight.ts";
import type { TrackerItem } from "../../generated/types.ts";
import { harnessIdentity, sessionIdentity } from "../identity.ts";

function stamp(device: string, root: string, session: string): string {
  const key = createHash("sha256")
    .update(JSON.stringify([root, session]))
    .digest("hex");
  return join(device, "orientation", key);
}

function project(path: string): string | undefined {
  if (!isAbsolute(path)) return;
  let current = path;
  while (!entryIdentity(current)) {
    if (current === dirname(current)) return;
    current = dirname(current);
  }
  const real = nodeProjectPathProbe(current).realRoot();
  if (!real) return;
  current = entryIdentity(real)?.isDirectory() ? real : dirname(real);
  while (!entryIdentity(join(current, ".forge", "config.yaml"))) {
    if (current === dirname(current)) return;
    current = dirname(current);
  }
  return current;
}

function sessionId(input: HookInput, env: NodeJS.ProcessEnv = process.env) {
  const native = input.session_id?.trim();
  const harness = harnessIdentity(env);
  if (
    native &&
    harness === "codex" &&
    !env.CODEX_THREAD_ID?.trim() &&
    !env.CODEX_SESSION_ID?.trim()
  )
    return sessionIdentity({ ...env, CODEX_THREAD_ID: native }, "");
  if (
    native &&
    (harness === "local-cli" || harness === "claude-code") &&
    !env.CLAUDE_CODE_SESSION_ID?.trim()
  )
    return sessionIdentity({ ...env, CLAUDE_CODE_SESSION_ID: native }, "");
  return sessionIdentity(env, native ?? input.conversationId ?? "");
}

export function preToolUse(
  root: string,
  device: string,
  input: HookInput,
  env: NodeJS.ProcessEnv = process.env,
): object {
  const command = shellCommand(
    input.tool_name ?? input.toolCall?.name ?? "",
    input.tool_input ?? input.toolCall?.args ?? {},
  );
  for (const dirs of pushTargets(command ?? "")) {
    try {
      const gate = pending(root, device, input, env, dirs);
      if (gate) return { decision: "deny", message: gate };
    } catch {
      return { decision: "deny", message: "Cannot verify push project." };
    }
  }
  const session = sessionId(input, env);
  return orientationDecision(input, root, (path) => {
    try {
      const target = project(path);
      if (!session || !target) return false;
      const file = stamp(device, target, session);
      return readPrivateText(dirname(file), file, 8) === "ready";
    } catch {
      return false;
    }
  });
}

export function claimedContext(
  claim: Pick<TrackerItem, "id" | "title">,
  run: { stdout: string; exitCode: number | null },
): string {
  const response = JSON.parse(run.stdout) as
    | { ok: true; result: { pack: string } }
    | { ok: false; error: { code: string } };
  if (
    run.exitCode === 1 &&
    response.ok === false &&
    response.error.code === "UNSUPPORTED"
  )
    return "Active claim " + claim.id + " " + claim.title.slice(0, 180);
  if (run.exitCode !== 0 || !response.ok) throw new Error("Orientation failed");
  return response.result.pack.slice(0, 3000);
}

const snapshotRevPattern = /^sha256:[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export type PreflightOutcome =
  { ok: true; pack: string; snapshotRev: string } | { ok: false; line: string };

export function parsePreflightResult(
  run: { stdout: string; exitCode: number | null },
  commandText: string,
): PreflightOutcome {
  const fallback: PreflightOutcome = {
    ok: false,
    line: `Project preflight unavailable; run ${commandText}.`,
  };
  if (run.exitCode !== 0) return fallback;
  try {
    const response = JSON.parse(run.stdout) as {
      ok?: unknown;
      result?: { snapshot_rev?: unknown; pack?: unknown };
    };
    const rev = response.result?.snapshot_rev;
    const pack = response.result?.pack;
    if (
      response.ok !== true ||
      typeof rev !== "string" ||
      !snapshotRevPattern.test(rev) ||
      typeof pack !== "string" ||
      pack.length === 0 ||
      encoder.encode(pack).length > PREFLIGHT_MAX_BYTES
    )
      return fallback;
    return { ok: true, pack, snapshotRev: rev };
  } catch {
    return fallback;
  }
}

async function readPreflight(
  op: string[] | undefined,
  command: (
    args: string[],
  ) => Promise<{ stdout: string; exitCode: number | null }>,
  hasMemory: boolean,
): Promise<PreflightOutcome> {
  const parts = op && (op.length === 1 || op.length === 2) ? op : ["preflight"];
  const commandText = `forge ${parts.join(" ")}`;
  const fallback: PreflightOutcome = {
    ok: false,
    line: `Project preflight unavailable; run ${commandText}.`,
  };
  if (!hasMemory || !op || (op.length !== 1 && op.length !== 2))
    return fallback;
  try {
    return parsePreflightResult(await command(parts), commandText);
  } catch {
    return fallback;
  }
}

async function orient(root: string, session: string, signal?: AbortSignal) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined,
    ),
  );
  env.FORGE_SESSION = session;
  env.FORGE_DAEMON = "0";
  const cli = process.argv[1];
  if (!cli || !isAbsolute(cli)) throw new Error("Missing Forge CLI entrypoint");
  const port = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 5000,
      pollIntervalMs: 25,
      drainTimeoutMs: 250,
      maxConcurrent: 1,
    },
  });
  const command = async (args: string[]) => {
    const run = await port.run(
      { kind: "resolved", path: process.execPath },
      [cli, ...args, "--json"],
      {
        cwd: root,
        env,
        timeoutMs: 10000,
        maxOutputBytes: 4194304,
        ...(signal ? { signal } : {}),
      },
    );
    if (run.truncated || run.timedOut) throw new Error("Issue command failed");
    return run;
  };
  const catalog = await command(["--help"]);
  if (catalog.exitCode !== 0) throw new Error("Catalog unavailable");
  const {
    result: { operations },
  } = JSON.parse(catalog.stdout) as {
    result: {
      operations: { blockId: string; declaredOp: string; op: string }[];
    };
  };
  const nouns = operations
    .filter(
      (entry) =>
        entry.blockId === "forge/work" && entry.declaredOp === "issue.orient",
    )
    .map((entry) => entry.op.split(".")[0]);
  const noun = nouns.includes("issue") ? "issue" : nouns[0];
  if (!noun) throw new Error("Missing work block");
  const preflightOp = operations
    .find(
      (entry) =>
        entry.blockId === "forge/work" &&
        entry.declaredOp === "issue.preflight",
    )
    ?.op.split(".");
  const hasMemory = operations.some(
    (entry) => entry.blockId === "forge/memory",
  );
  const issue = (verb: string, args: string[]) =>
    command([noun, verb, ...args]);
  const list = async (verb: "list" | "ready", args: string[]) => {
    const run = await issue(verb, args);
    if (run.exitCode !== 0) throw new Error("Issue command failed");
    const response = JSON.parse(run.stdout) as {
      ok: boolean;
      result: { items: TrackerItem[]; truncated: boolean };
    };
    if (!response.ok) throw new Error("Orientation failed");
    return response.result;
  };
  const open = await list("list", ["--status", "open", "--limit", "1000"]);
  const claim = open.items.find(
    ({ lease }) =>
      lease &&
      !lease.releasedAt &&
      lease.holder.session.id === session &&
      Date.parse(lease.expiresAt) > Date.now(),
  );
  if (claim)
    return {
      body: claimedContext(claim, await issue("orient", [claim.id])),
      preflight: await readPreflight(preflightOp, command, hasMemory),
    };
  let incomplete = false;
  if (open.truncated) {
    let cursor: string | undefined;
    for (;;) {
      const run = await issue("board", cursor ? ["--cursor", cursor] : []);
      const response = JSON.parse(run.stdout) as
        | { ok: false; error: { code: string; message: string } }
        | {
            ok: true;
            result: {
              items: (Pick<TrackerItem, "id" | "title"> & {
                leaseState?: string;
                holder?: { session: { id: string } };
              })[];
              truncated: boolean;
              cursor?: string;
            };
          };
      if (
        run.exitCode === 6 &&
        !response.ok &&
        response.error.code === "INPUT_INVALID" &&
        response.error.message.includes("cloud-bound project")
      ) {
        incomplete = true;
        break;
      }
      if (run.exitCode !== 0 || !response.ok)
        throw new Error("Claim lookup failed");
      const page = response.result;
      const held = page.items.find(
        (row) =>
          row.leaseState === "live" && row.holder?.session.id === session,
      );
      if (held)
        return {
          body: claimedContext(held, await issue("orient", [held.id])),
          preflight: await readPreflight(preflightOp, command, hasMemory),
        };
      if (!page.truncated) break;
      if (!page.cursor || page.cursor === cursor)
        throw new Error("Missing board cursor");
      cursor = page.cursor;
    }
  }
  const ready = await list("ready", ["--limit", "5"]);
  return {
    body: [
      incomplete
        ? "Claim lookup incomplete. Check your active claim on Forge Cloud."
        : "No active claim. Use forge " + noun + " claim <id> to start work.",
      ...ready.items.map((item) => item.id + " " + item.title.slice(0, 180)),
      ...(ready.items.length
        ? []
        : ["No ready issues. Check forge " + noun + " blocked."]),
    ].join("\n"),
    preflight: await readPreflight(preflightOp, command, hasMemory),
  };
}

export async function sessionStart(
  root: string,
  device: string,
  input: HookInput,
  _approve: unknown,
  signal?: AbortSignal,
): Promise<object> {
  try {
    const session = sessionId(input);
    const target = project(input.cwd ?? root);
    if (!session || !target) throw new Error("Missing session or project");
    const file = stamp(device, target, session);
    const preflightFile = file + ".preflight";
    const rel = relative(target, file);
    if (!isAbsolute(rel) && !rel.startsWith(".." + sep))
      throw new Error("Device storage inside project");
    if (entryIdentity(file)) removeDurable(file);
    if (entryIdentity(preflightFile)) removeDurable(preflightFile);
    const { body, preflight } = await orient(target, session, signal);
    signal?.throwIfAborted();
    ensurePrivateDirectory(dirname(file));
    writePrivateTextAtomic(file, "ready");
    if (preflight.ok)
      writePrivateTextAtomic(preflightFile, preflight.snapshotRev);
    const header = preflight.ok ? preflight.pack : preflight.line;
    return { decision: "context", message: `${header}\n\n${body}` };
  } catch {
    return {
      decision: "context",
      message:
        "Forge orientation failed. Check the session id and project configuration, then retry hook.session-start.",
    };
  }
}

type StateProject = { session: string; target: string };

function stateProject(
  root: string,
  input: HookInput,
  env: NodeJS.ProcessEnv = process.env,
  dirs?: string[] | null,
): StateProject | undefined {
  const session = sessionId(input, env);
  const args = input.tool_input ?? input.toolCall?.args;
  const dir =
    typeof args === "object"
      ? (args.workdir ?? args.cwd ?? args.Cwd)
      : undefined;
  if (dir !== undefined && typeof dir !== "string") return;
  if (dirs === null || dirs?.some((d) => /[$\x60*?~]/.test(d))) return;
  const cwd = resolve(input.cwd ?? root, dir ?? "", ...(dirs ?? []));
  if (dirs && !entryIdentity(cwd)?.isDirectory()) return;
  const target = project(cwd);
  if (!session || !target) return;
  return { session, target };
}

function claimFile(device: string, { session, target }: StateProject) {
  const file = stamp(device, target, session) + ".claims";
  const rel = relative(target, file);
  if (!isAbsolute(rel) && !rel.startsWith(".." + sep))
    throw new Error("Device storage inside project");
  return file;
}

function stateFile(
  root: string,
  device: string,
  input: HookInput,
  env: NodeJS.ProcessEnv = process.env,
  dirs?: string[] | null,
) {
  const at = stateProject(root, input, env, dirs);
  return at && claimFile(device, at);
}

function claimsAt(file: string): Claims {
  const claims: Claims = new Map();
  if (!entryIdentity(file)) return claims;
  const rows: unknown = JSON.parse(
    readPrivateText(dirname(file), file, 1048576),
  );
  if (!Array.isArray(rows)) throw new Error("Invalid claim state");
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) throw new Error("Invalid claim entry");
    const [id, value] = row as unknown[];
    if (
      typeof id !== "string" ||
      !isObject(value) ||
      typeof value.generation !== "number" ||
      typeof value.written !== "boolean"
    )
      throw new Error("Invalid claim record");
    claims.set(id, { generation: value.generation, written: value.written });
  }
  return claims;
}

const allow = { decision: "allow", message: "" };

export function postToolUse(
  root: string,
  device: string,
  input: HookInput & Record<string, unknown>,
): Promise<object> {
  return settleClaims(root, device, input, readLease);
}

export type LeaseReader = (
  project: string,
  session: string,
  id: string,
) => Promise<number | null | undefined>;

export async function settleClaims(
  root: string,
  device: string,
  input: HookInput & Record<string, unknown>,
  leases: LeaseReader,
): Promise<object> {
  const found = outcome(input);
  if (!found) return allow;
  const at = stateProject(root, input);
  if (!at) throw new Error("Missing session or project");
  const file = claimFile(device, at);
  const observed = claimsAt(file).get(found.id);
  const waiting = found.generation === undefined && observed?.written === false;
  const live = waiting ? await leases(at.target, at.session, found.id) : null;
  return withAgentConfigLock(device, () => {
    const claims = claimsAt(file);
    const current = claims.get(found.id);
    const unchanged =
      current?.generation === observed?.generation &&
      current?.written === observed?.written;
    if (settle(claims, found, unchanged ? live : null)) {
      ensurePrivateDirectory(dirname(file));
      writePrivateTextAtomic(file, JSON.stringify([...claims]));
    }
    return allow;
  });
}

async function readLease(
  project: string,
  session: string,
  id: string,
): Promise<number | null | undefined> {
  const cli = process.argv[1];
  if (!cli || !isAbsolute(cli)) return null;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined,
    ),
  );
  env.FORGE_SESSION = session;
  env.FORGE_DAEMON = "0";
  try {
    const port = createProcessPort({
      supervision: {
        cleanupTimeoutMs: 5000,
        pollIntervalMs: 25,
        drainTimeoutMs: 250,
        maxConcurrent: 1,
      },
    });
    const run = await port.run(
      { kind: "resolved", path: process.execPath },
      [cli, "issue", "show", id, "--json"],
      {
        cwd: project,
        env,
        timeoutMs: 10000,
        maxOutputBytes: 4194304,
      },
    );
    if (run.exitCode !== 0 || run.truncated || run.timedOut) return null;
    const response = JSON.parse(run.stdout) as {
      ok?: unknown;
      result?: {
        lease?: {
          generation?: unknown;
          expiresAt?: unknown;
          releasedAt?: unknown;
        };
      };
    };
    if (response.ok !== true) return null;
    const lease = response.result?.lease;
    if (lease === undefined || lease === null) return undefined;
    if (
      typeof lease.generation !== "number" ||
      typeof lease.expiresAt !== "string"
    )
      return null;
    return !lease.releasedAt && Date.parse(lease.expiresAt) > Date.now()
      ? lease.generation
      : undefined;
  } catch {
    return null;
  }
}

function pending(
  root: string,
  device: string,
  input: HookInput,
  env: NodeJS.ProcessEnv = process.env,
  dirs?: string[] | null,
) {
  const file = stateFile(root, device, input, env, dirs);
  if (!file) return dirs === undefined ? undefined : "Unknown push project.";
  for (const [id, claim] of claimsAt(file)) {
    if (!claim.written)
      return `Comment on or close ${id} for claim generation ${claim.generation} before stopping or pushing.`;
  }
}

export function stop(root: string, device: string, input: HookInput): object {
  const message = pending(root, device, input);
  return message ? { decision: "block", message } : allow;
}
