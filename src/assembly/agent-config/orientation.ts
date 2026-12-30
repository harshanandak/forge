import {
  requireAgentConfig,
  type Claims,
  type HookInput,
} from "../../registration.ts";
import { commandsFor, type McpCandidate } from "../../contract/mcp.ts";
import { isObject } from "../../core/config/pointer.ts";
import { withAgentConfigLock } from "./trust-store.ts";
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
import { requireWorkReads } from "../../registration.ts";
import type { TrackerItem } from "../../generated/types.ts";
import {
  matchAdoptedDecisions,
  withPredecessorLinks,
} from "../decision-links.ts";
import { harnessIdentity, sessionIdentity } from "../identity.ts";
import { lazy } from "../lazy.ts";
import { collectStableDecisions } from "../project-preflight.ts";

const loadCloudBinding = lazy(() => import("../cloud-binding.ts"));

function connectionKey(binding?: {
  origin: string;
  identity: string;
  project: string;
}) {
  return (
    binding &&
    JSON.stringify([binding.origin, binding.identity, binding.project])
  );
}

async function connectionOf(target: string) {
  const { cloudBinding } = await loadCloudBinding();
  const { readRemovableBinding } = await import("../cloud-profile.ts");
  let shared = target;
  const binding = cloudBinding(
    target,
    undefined,
    undefined,
    undefined,
    (root) => {
      shared = root;
    },
  );
  const connection = connectionKey(
    binding.kind === "bound" ? binding : undefined,
  );
  return {
    connection,
    unchanged: () => {
      try {
        return (
          connectionKey(readRemovableBinding(shared)?.binding) === connection
        );
      } catch {
        return false;
      }
    },
  };
}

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
  const command = requireAgentConfig().shellCommand(
    input.tool_name ?? input.toolCall?.name ?? "",
    input.tool_input ?? input.toolCall?.args ?? {},
  );
  for (const dirs of requireAgentConfig().pushTargets(command ?? "")) {
    try {
      const gate = pending(root, device, input, env, dirs);
      if (gate) return { decision: "deny", message: gate };
    } catch {
      return { decision: "deny", message: "Cannot verify push project." };
    }
  }
  const session = sessionId(input, env);
  return requireAgentConfig().orientationDecision(input, root, (path) => {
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
class RecheckTimeout extends Error {}
type StopContext = {
  operations: readonly Operation[] | undefined;
  warn: (message: string) => void;
};
const RECHECK_TIMEOUT_MS = 3500;
const RECHECK_UNAVAILABLE = {
  decision: "allow",
  message:
    "Obligation recheck unavailable; verify docs and decisions before merge.",
};

type Run = { stdout: string; exitCode: number | null };
type Operation = Pick<
  McpCandidate,
  "blockId" | "declaredOp" | "op" | "declaration"
>;
type BaselineEntry = { revision: number; pendingCount: number };
export type DecisionBaseline = ReadonlyMap<string, BaselineEntry>;

const pendingTargetsOf = (row: unknown): string[] =>
  isObject(row) && Array.isArray(row.pendingDocTargets)
    ? row.pendingDocTargets.filter(
        (t): t is string => typeof t === "string" && t.length > 0,
      )
    : [];

function baselineFromRows(rows: readonly unknown[]): DecisionBaseline {
  const map = new Map<string, BaselineEntry>();
  for (const row of rows) {
    if (
      isObject(row) &&
      typeof row.id === "string" &&
      typeof row.revision === "number"
    )
      map.set(row.id, {
        revision: row.revision,
        pendingCount: pendingTargetsOf(row).length,
      });
  }
  return map;
}

function readBaseline(
  file: string,
  connection: string | undefined,
): DecisionBaseline | undefined {
  if (!entryIdentity(file)) return undefined;
  try {
    const saved: unknown = JSON.parse(
      readPrivateText(dirname(file), file, 262144),
    );
    const shared = isObject(saved) ? saved : undefined;
    if (shared?.connection !== connection) return undefined;
    const raw = shared ? shared.decisions : saved;
    if (!Array.isArray(raw)) return undefined;
    const map = new Map<string, BaselineEntry>();
    for (const row of raw as unknown[]) {
      if (!Array.isArray(row)) return undefined;
      const [id, revision, pendingCount] = row as unknown[];
      if (
        typeof id !== "string" ||
        typeof revision !== "number" ||
        typeof pendingCount !== "number"
      )
        return undefined;
      map.set(id, { revision, pendingCount });
    }
    return map;
  } catch {
    return undefined;
  }
}

const findOp = (
  ops: readonly Operation[],
  blockId: string,
  declaredOp: string,
) => ops.find((e) => e.blockId === blockId && e.declaredOp === declaredOp)?.op;

const serializeBaseline = (
  baseline: DecisionBaseline,
  connection: string | undefined,
): string => {
  const decisions = [...baseline].map(([id, e]) => [
    id,
    e.revision,
    e.pendingCount,
  ]);
  return JSON.stringify(
    connection === undefined ? decisions : { connection, decisions },
  );
};

function createCliRunner(
  root: string,
  session: string,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: { readonly daemon?: "0" | "existing"; readonly device?: string },
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined,
    ),
  );
  env.FORGE_SESSION = session;
  if (options?.device !== undefined) env.FORGE_DEVICE_ROOT = options.device;
  env.FORGE_DAEMON =
    process.env.FORGE_DAEMON === "0" ? "0" : (options?.daemon ?? "0");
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
  return async (args: string[], remainingMs = timeoutMs): Promise<Run> => {
    if (remainingMs <= 0) throw new RecheckTimeout("Issue command timed out");
    const run = await port.run(
      { kind: "resolved", path: process.execPath },
      [cli, ...args, "--json"],
      {
        cwd: root,
        env,
        timeoutMs: remainingMs,
        maxOutputBytes: 4194304,
        ...(signal ? { signal } : {}),
      },
    );
    if (run.timedOut) throw new RecheckTimeout("Issue command timed out");
    if (run.truncated) throw new Error("Issue command failed");
    return run;
  };
}

async function readOperations(
  command: (args: string[]) => Promise<Run>,
): Promise<Operation[]> {
  const catalog = await command(["--help"]);
  if (catalog.exitCode !== 0) throw new Error("Catalog unavailable");
  return (JSON.parse(catalog.stdout) as { result: { operations: Operation[] } })
    .result.operations;
}

async function invokeOp(
  command: (args: string[]) => Promise<Run>,
  op: string,
  input: unknown,
): Promise<unknown> {
  const run = await command([
    ...op.split("."),
    "--input",
    JSON.stringify(input),
  ]);
  if (run.exitCode !== 0) throw new Error("Operation failed: " + op);
  const reply = JSON.parse(run.stdout) as { ok?: unknown; result?: unknown };
  if (reply.ok !== true) throw new Error("Operation failed: " + op);
  return reply.result;
}

const decisionInvoker =
  (command: (args: string[]) => Promise<Run>, connection: string | undefined) =>
  (op: string, input: unknown): Promise<unknown> =>
    invokeOp(
      command,
      op,
      connection === undefined
        ? input
        : { ...(input as object), level: "project" },
    );

export function parsePreflightResult(run: Run):
  | {
      pack: string;
      snapshotRev: string;
      incarnation?: string;
      visibility?: string;
    }
  | undefined {
  if (run.exitCode !== 0) return;
  const { ok, result } = JSON.parse(run.stdout) as {
    ok?: unknown;
    result?: {
      snapshot_rev?: unknown;
      pack?: unknown;
      incarnation?: unknown;
      visibility?: unknown;
    };
  };
  const rev = result?.snapshot_rev;
  const pack = result?.pack;
  if (
    ok === true &&
    typeof rev === "string" &&
    snapshotRevPattern.test(rev) &&
    typeof pack === "string" &&
    pack.length > 0 &&
    encoder.encode(pack).length <= requireWorkReads().PREFLIGHT_MAX_BYTES
  ) {
    return {
      pack,
      snapshotRev: rev,
      ...(typeof result?.incarnation === "string"
        ? { incarnation: result.incarnation }
        : {}),
      ...(typeof result?.visibility === "string"
        ? { visibility: result.visibility }
        : {}),
    };
  }
}

function decisionSnapshotPairs(
  rows: readonly unknown[],
): { id: string; revision: number }[] {
  const pairs: { id: string; revision: number }[] = [];
  for (const row of rows) {
    if (
      isObject(row) &&
      typeof row.id === "string" &&
      typeof row.revision === "number" &&
      (row.status === undefined || row.status === "adopted")
    )
      pairs.push({ id: row.id, revision: row.revision });
  }
  return pairs;
}

const BASELINE_MISMATCH_LINE =
  "Decision changes will not be rechecked at stop because the baseline did not match the preflight snapshot.";

export async function readPreflight(
  op: string | undefined,
  decisionListOp: string | undefined,
  command: (args: string[]) => Promise<Run>,
  connection?: string,
): Promise<
  | { text: string; snapshotRev?: string; baseline?: DecisionBaseline }
  | undefined
> {
  if (op === undefined) return;
  const args = op.split(".");
  let lastRead: ReturnType<typeof parsePreflightResult>;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const read = await command(args)
      .then(parsePreflightResult)
      .catch(() => undefined);
    if (!read)
      return {
        text: `Project preflight unavailable; run forge ${args.join(" ")}.`,
      };
    lastRead = read;
    if (!decisionListOp)
      return { text: read.pack, snapshotRev: read.snapshotRev };
    const rows = await collectStableDecisions(
      decisionListOp,
      decisionInvoker(command, connection),
    ).catch(() => undefined);
    if (
      rows !== undefined &&
      read.incarnation !== undefined &&
      read.visibility !== undefined &&
      requireWorkReads().computeSnapshotRev(
        read.incarnation,
        read.visibility,
        decisionSnapshotPairs(rows),
      ) === read.snapshotRev
    )
      return {
        text: read.pack,
        snapshotRev: read.snapshotRev,
        baseline: baselineFromRows(rows),
      };
  }
  return {
    text: `${lastRead!.pack}\n\n${BASELINE_MISMATCH_LINE}`,
    snapshotRev: lastRead!.snapshotRev,
  };
}

async function orient(
  root: string,
  device: string,
  session: string,
  connection: string | undefined,
  signal?: AbortSignal,
): Promise<{
  body: string;
  preflight: Awaited<ReturnType<typeof readPreflight>>;
}> {
  const command = createCliRunner(root, session, 10000, signal, {
    daemon: "existing",
    device,
  });
  const operations = await readOperations(command);
  const nouns = operations
    .filter(
      (entry) =>
        entry.blockId === "forge/work" && entry.declaredOp === "issue.orient",
    )
    .map((entry) => entry.op.split(".")[0]);
  const noun = nouns.includes("issue") ? "issue" : nouns[0];
  if (!noun) throw new Error("Missing work block");
  const hasMemory = operations.some((e) => e.blockId === "forge/memory");
  const preflightOp = hasMemory
    ? findOp(operations, "forge/work", "issue.preflight")
    : undefined;
  const decisionListOp = preflightOp
    ? findOp(operations, "forge/memory", "decision.list")
    : undefined;
  const preflight = () =>
    readPreflight(preflightOp, decisionListOp, command, connection);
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
      preflight: await preflight(),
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
          preflight: await preflight(),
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
    preflight: await preflight(),
  };
}

export async function sessionStart(
  root: string,
  device: string,
  input: HookInput,
  _approve: unknown,
  signal?: AbortSignal,
): Promise<object> {
  return startWithOrientation(root, device, input, orient, signal);
}

export async function startWithOrientation(
  root: string,
  device: string,
  input: HookInput,
  readOrientation: typeof orient,
  signal?: AbortSignal,
): Promise<object> {
  try {
    const session = sessionId(input);
    const target = project(input.cwd ?? root);
    if (!session || !target) throw new Error("Missing session or project");
    const file = stamp(device, target, session);
    const preflightFile = file + ".preflight";
    const decisionsFile = file + ".decisions";
    const shownFile = file + ".stop-shown";
    const rel = relative(target, file);
    if (!isAbsolute(rel) && !rel.startsWith(".." + sep))
      throw new Error("Device storage inside project");
    if (entryIdentity(file)) removeDurable(file);
    if (entryIdentity(preflightFile)) removeDurable(preflightFile);
    if (entryIdentity(decisionsFile)) removeDurable(decisionsFile);
    if (entryIdentity(shownFile)) removeDurable(shownFile);
    const { connection, unchanged } = await connectionOf(target);
    const { body, preflight: read } = await readOrientation(
      target,
      device,
      session,
      connection,
      signal,
    );
    signal?.throwIfAborted();
    const preflight =
      read && !unchanged()
        ? {
            text: "Project preflight unavailable because the project connection changed. Retry hook.session-start.",
          }
        : read;
    ensurePrivateDirectory(dirname(file));
    if (preflight?.snapshotRev) {
      writePrivateTextAtomic(preflightFile, preflight.snapshotRev);
      if (preflight.baseline)
        writePrivateTextAtomic(
          decisionsFile,
          serializeBaseline(preflight.baseline, connection),
        );
    }
    writePrivateTextAtomic(file, "ready");
    return {
      decision: "context",
      message: preflight ? `${preflight.text}\n\n${body}` : body,
    };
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
  const found = requireAgentConfig().outcome(input);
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
    if (requireAgentConfig().settle(claims, found, unchanged ? live : null)) {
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

const findingDigest = (id: string, rev: number, target: string): string =>
  createHash("sha256")
    .update(JSON.stringify([id, rev, target]))
    .digest("hex");

function readShownDigests(file: string): Set<string> | undefined {
  if (!entryIdentity(file)) return new Set();
  try {
    const raw: unknown = JSON.parse(
      readPrivateText(dirname(file), file, 262144),
    );
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    for (const item of raw as unknown[]) {
      if (typeof item !== "string") return undefined;
      seen.add(item);
    }
    return seen;
  } catch {
    return undefined;
  }
}

function collectStopFindings(
  matched: readonly Readonly<Record<string, unknown>>[],
  baseline: DecisionBaseline | undefined,
  operations: readonly Operation[] = [],
): { messages: string[]; keys: string[] } {
  const messages: string[] = [];
  const keys: string[] = [];
  for (const decision of matched) {
    const id = typeof decision.id === "string" ? decision.id : undefined;
    const rev =
      typeof decision.revision === "number" ? decision.revision : undefined;
    if (!id || rev === undefined) continue;
    const missing = pendingTargetsOf(decision);
    if (missing.length > 0) {
      messages.push(
        `${id}@r${rev} missing docs: ${missing.join(", ")}. Next: update docs and run ${commandsFor(operations, "decision.doc-sync", (e) => e.blockId === "forge/memory")[0] ?? "forge decision doc-sync"} ${id} --expect-revision ${rev} --pr <pr> after merge (obligations clear only on verified merge).`,
      );
      for (const target of missing) keys.push(findingDigest(id, rev, target));
      continue;
    }
    if (!baseline) continue;
    const prior = baseline.get(id);
    if (
      prior === undefined ||
      (prior.revision !== rev && prior.pendingCount === 0)
    ) {
      messages.push(
        `${id}@r${rev} changed after session start. Next: review ${id} against the work before stopping.`,
      );
      keys.push(findingDigest(id, rev, ""));
    }
  }
  return { messages, keys };
}

export function evaluateStopFindings(
  matched: readonly Readonly<Record<string, unknown>>[],
  baseline: DecisionBaseline | undefined,
  operations: readonly Operation[] = [],
): string[] {
  return collectStopFindings(matched, baseline, operations).messages;
}

type Matched = readonly Readonly<Record<string, unknown>>[];
type StopCatalog = { matched: Matched; operations: readonly Operation[] };
export type StopReader = (
  target: string,
  session: string,
  touchedIds: readonly string[],
  signal?: AbortSignal,
  connection?: string,
  catalog?: readonly Operation[],
  deadline?: number,
) => Promise<Matched | StopCatalog>;

export async function readIssueForMatch(
  command: (args: string[]) => Promise<Run>,
  issueShowOp: string | undefined,
  id: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (!issueShowOp) return undefined;
  const run = await command([
    ...issueShowOp.split("."),
    "--input",
    JSON.stringify({ id }),
  ]);
  const reply = JSON.parse(run.stdout) as {
    ok?: unknown;
    result?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  if (run.exitCode === 0 && reply.ok === true)
    return isObject(reply.result) ? reply.result : undefined;
  if (
    reply.ok === false &&
    (reply.error?.code === "NOT_FOUND" || reply.error?.code === "INPUT_INVALID")
  )
    return undefined;
  throw new Error(
    typeof reply.error?.message === "string"
      ? reply.error.message
      : "Issue lookup failed: " + id,
  );
}

async function readMatchedDecisions(
  target: string,
  session: string,
  touchedIds: readonly string[],
  signal?: AbortSignal,
  connection?: string,
  catalog?: readonly Operation[],
  deadline = Date.now() + RECHECK_TIMEOUT_MS,
): Promise<Matched | StopCatalog> {
  const run = createCliRunner(target, session, RECHECK_TIMEOUT_MS, signal);
  const command = (args: string[]) => run(args, deadline - Date.now());
  const operations = catalog ?? (await readOperations(command));
  if (!operations.some((e) => e.blockId === "forge/memory")) return [];
  const decisionListOp = findOp(operations, "forge/memory", "decision.list");
  if (!decisionListOp) return [];
  const issueShowOp = findOp(operations, "forge/work", "issue.show");
  const invoke = decisionInvoker(command, connection);
  const adopted = await collectStableDecisions(decisionListOp, invoke);
  const linked = await withPredecessorLinks(
    adopted,
    () => collectStableDecisions(decisionListOp, invoke, "superseded"),
    { allSuccessors: true },
  );
  return {
    operations,
    matched: await matchAdoptedDecisions(linked, touchedIds, (id) =>
      readIssueForMatch(command, issueShowOp, id),
    ),
  };
}

export async function recheckStop(
  root: string,
  device: string,
  input: HookInput,
  reader: StopReader = readMatchedDecisions,
  signal?: AbortSignal,
  now: () => number = Date.now,
  context?: StopContext,
): Promise<object> {
  function unavailable(reason: string) {
    context?.warn(reason);
    return RECHECK_UNAVAILABLE;
  }
  const message = pending(root, device, input);
  if (message) return { decision: "block", message };
  const at = stateProject(root, input);
  if (!at) return allow;
  const touchedIds = [...claimsAt(claimFile(device, at)).keys()];
  if (touchedIds.length === 0) return allow;
  const base = stamp(device, at.target, at.session);
  const deadline = now() + RECHECK_TIMEOUT_MS;
  let baseline: DecisionBaseline | undefined;
  let result: Matched | StopCatalog;
  try {
    const { connection, unchanged } = await connectionOf(at.target);
    baseline = readBaseline(base + ".decisions", connection);
    result = await reader(
      at.target,
      at.session,
      touchedIds,
      signal,
      connection,
      at.target === root ? context?.operations : undefined,
      deadline,
    );
    if (!unchanged())
      return unavailable(
        "Project connection changed during the obligation recheck.",
      );
  } catch (error) {
    return unavailable(
      signal?.aborted
        ? "Obligation recheck cancelled."
        : error instanceof RecheckTimeout || now() >= deadline
          ? "Obligation recheck timed out."
          : "Could not read project obligations.",
    );
  }
  if (now() >= deadline) return unavailable("Obligation recheck timed out.");
  const { matched, operations } =
    "matched" in result ? result : { matched: result, operations: [] };
  const { messages, keys } = collectStopFindings(matched, baseline, operations);
  if (messages.length === 0) return allow;
  const reminder = messages.join(" ").replace(/\s+/g, " ").trim();
  const shownFile = base + ".stop-shown";
  const seen = readShownDigests(shownFile);
  if (!seen || keys.every((key) => seen.has(key)))
    return { decision: "allow", message: reminder };
  const merged = new Set([...seen, ...keys]);
  try {
    ensurePrivateDirectory(dirname(shownFile));
    writePrivateTextAtomic(shownFile, JSON.stringify([...merged]));
  } catch {
    return { decision: "allow", message: reminder };
  }
  return { decision: "block", message: reminder };
}

export function stopHook(
  root: string,
  device: string,
  input: HookInput,
  signal?: AbortSignal,
  context?: StopContext,
): Promise<object> {
  return recheckStop(
    root,
    device,
    input,
    readMatchedDecisions,
    signal,
    Date.now,
    context,
  );
}
