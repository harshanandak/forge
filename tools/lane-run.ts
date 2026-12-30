import { comparisonBase } from "./checks/comparison-base.ts";
import { privateLocation } from "../src/adapters/fs/private-location.ts";
import { spawn, spawnSync } from "node:child_process";
import { gitExecutable } from "./git-executable.ts";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { laneTier, type LaneTier, type ReviewTier } from "./lane-tier.ts";
import { cloudBinding } from "../src/assembly/cloud-binding.ts";
import type { openBoundRunner } from "./lane-control.ts";

export function refuseBoundRunner(root: string) {
  const binding = cloudBinding(root, privateLocation(process.env));
  if (binding.kind === "bound")
    throw new Error(
      "Bound lane dispatch requires the fresh control boundary in PR 2b.",
    );
}
const canonicalIssue = (id: unknown) =>
  typeof id === "string" ? id.replace(/^.*-(\d+)$/, "work-$1") : null;

export type RunOptions = {
  worktree: string;
  folder: string;
  model: string;
  effort: string;
  prompt: string;
  resume?: string;
  readOnly?: boolean;
  started?: (pid: number) => void;
  beforeSpawn?: () => Promise<void>;
};
const defaultTiming = {
  replyGraceMs: 90_000,
  pollMs: 1_000,
  retryDelayMs: 60_000,
};
export function runCodex(options: RunOptions, timing = defaultTiming) {
  return runHarness("codex", options, timing);
}
export function runClaude(options: RunOptions, timing = defaultTiming) {
  return runHarness("claude", options, timing);
}
async function runHarness(
  harness: "codex" | "claude",
  options: RunOptions,
  timing: typeof defaultTiming,
) {
  const { worktree, folder, model, effort } = options;
  mkdirSync(folder, { recursive: true });
  const reply = join(folder, "reply.md"),
    log = join(folder, "log.txt");
  if (existsSync(reply))
    throw new Error("reply already exists; use a fresh run folder");
  writeFileSync(join(folder, "start.txt"), new Date().toISOString() + "\n");
  let session = options.resume ?? null,
    retries = 0,
    stoppedAfterReply = false;
  let exit: number | null;
  const controller = new AbortController(),
    signals = ["SIGINT", "SIGTERM"] as const;
  let stop = () => {};
  const interrupt = () => {
    controller.abort();
    stop();
  };
  for (const signal of signals) process.on(signal, interrupt);
  try {
    for (;;) {
      const offset = retries ? readFileSync(log, "utf8").length : 0;
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-m",
        model,
        "-c",
        `model_reasoning_effort=${JSON.stringify(effort)}`,
        "-c",
        `service_tier=${JSON.stringify(retries ? "default" : "priority")}`,
        "-o",
        reply,
      ];
      if (harness === "claude") {
        args.splice(
          0,
          args.length,
          "-p",
          "--model",
          model,
          "--effort",
          effort,
          "--output-format",
          "stream-json",
          "--verbose",
        );
        if (options.readOnly)
          args.push(
            "--permission-mode",
            "plan",
            "--tools",
            "Read,Glob,Grep",
            "--strict-mcp-config",
          );
        else args.push("--dangerously-skip-permissions");
        if (session) args.push("--resume", session);
      } else {
        if (options.readOnly) args.push("-c", 'sandbox_mode="read-only"');
        else args.push("--dangerously-bypass-approvals-and-sandbox");
        if (session) args.push("resume", session);
        args.push("-");
      }
      let command: string = harness;
      if (process.platform === "win32") {
        const path =
          Object.entries(process.env).find(
            ([key]) => key.toLowerCase() === "path",
          )?.[1] ?? "";
        const shim = path
          .split(delimiter)
          .flatMap((part) => {
            const candidate = join(part.replace(/^"|"$/g, ""), harness);
            return harness === "claude"
              ? [candidate + ".exe", candidate]
              : [candidate];
          })
          .find(existsSync);
        if (!shim)
          throw new Error(
            `${harness} shell shim not found on PATH; install ${harness === "codex" ? "Codex" : "Claude"} CLI`,
          );
        if (harness === "claude" && shim.endsWith(".exe")) command = shim;
        else {
          args.unshift(shim);
          command = "sh";
        }
      }
      const output = openSync(log, retries ? "a" : "w");
      const promptPath = join(folder, retries ? "continue.txt" : "brief.md");
      writeFileSync(
        promptPath,
        retries
          ? "Continue the same task after the capacity error. All original rules and the final reply format still apply.\n"
          : options.prompt,
      );
      const promptFile = openSync(promptPath, "r");
      let seen: number | undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      let pending = "",
        capacity = false;
      const event = (line: string) => {
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          return;
        }
        if (!object(value)) return;
        if (typeof value.session_id === "string") session = value.session_id;
        if (value.is_error === true || value.error || value.type === "error")
          capacity ||= /rate.limit|overload/i.test(line);
        if (
          value.type === "rate_limit_event" &&
          object(value.rate_limit_info) &&
          value.rate_limit_info.status === "rejected"
        )
          capacity = true;
        if (
          value.type === "result" &&
          !value.is_error &&
          typeof value.result === "string"
        )
          writeFileSync(reply, value.result);
      };
      try {
        await options.beforeSpawn?.();
        controller.signal.throwIfAborted();
        exit = await new Promise<number | null>((done, fail) => {
          const child = spawn(command, args, {
            cwd: worktree,
            stdio: [promptFile, harness === "claude" ? "pipe" : output, output],
            windowsHide: true,
            detached: true,
          });
          if (harness === "claude") {
            child.stdout!.setEncoding("utf8");
            child.stdout!.on("data", (chunk: string) => {
              writeSync(output, chunk);
              pending += chunk;
              let newline: number;
              while ((newline = pending.indexOf("\n")) >= 0) {
                event(pending.slice(0, newline));
                pending = pending.slice(newline + 1);
              }
            });
          }
          stop = () => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            if (process.platform === "win32")
              spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
                windowsHide: true,
                stdio: "ignore",
                timeout: 10_000,
              });
            else if (child.pid) process.kill(-child.pid, "SIGKILL");
          };
          child.once("error", fail);
          child.once("close", done);
          try {
            if (child.pid) options.started?.(child.pid);
          } catch {
            interrupt();
          }
          timer = setInterval(() => {
            if (seen === undefined && existsSync(reply)) seen = Date.now();
            if (
              seen !== undefined &&
              Date.now() - seen >= timing.replyGraceMs &&
              child.exitCode === null
            ) {
              stoppedAfterReply = true;
              stop();
            }
          }, timing.pollMs);
        });
      } finally {
        clearInterval(timer);
        stop = () => {};
        closeSync(promptFile);
        closeSync(output);
      }
      if (harness === "claude" && pending) event(pending);
      if (controller.signal.aborted) throw new Error("lane run interrupted");
      const text = readFileSync(log, "utf8").slice(offset);
      session ??=
        text.match(
          /"type"\s*:\s*"thread.started"[^\n]*?"thread_id"\s*:\s*"([^"]+)"/,
        )?.[1] ??
        text.match(/session id: (\S+)/)?.[1] ??
        null;
      if (
        existsSync(reply) ||
        !(harness === "claude"
          ? capacity
          : text.slice(-4000).includes("Selected model is at capacity")) ||
        !session ||
        retries >= 3
      )
        break;
      if (options.beforeSpawn)
        throw new Error(
          "Bound lane dispatch capacity retry remains unavailable until PR 2b-2.",
        );
      retries++;
      await delay(timing.retryDelayMs * retries, undefined, {
        signal: controller.signal,
      });
    }
    return { session, reply, log, exit, retries, stoppedAfterReply };
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
    writeFileSync(join(folder, "end.txt"), new Date().toISOString() + "\n");
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
type RunRecord = {
  harness?: string;
  head?: string;
  completionHead?: string;
  tier?: ReviewTier;
  role: string;
  round: number | null;
  model: string;
  effort: string;
  start: string;
  end: string | null;
  verdict: string;
  session: string | null;
  reply: string;
};
type KnownRun = RunRecord & {
  role: "builder" | "fixer" | "reviewer" | "tester";
};
type UnknownRun = { role: "unknown"; folder: string };
export function laneHistory(
  common: string,
  id: string,
): (KnownRun | UnknownRun)[] {
  const root = join(common, "forge-lane-runs", id);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry): KnownRun | UnknownRun => {
      const folder = join(root, entry.name);
      try {
        const value: unknown = JSON.parse(
          readFileSync(join(folder, "run.json"), "utf8"),
        );
        if (
          !object(value) ||
          !["role", "model", "effort", "start", "verdict", "reply"].every(
            (key) => typeof value[key] === "string",
          ) ||
          !["builder", "fixer", "reviewer", "tester"].includes(
            String(value.role),
          ) ||
          !(value.role === "tester"
            ? Number.isInteger(value.round) &&
              Number(value.round) >= 1 &&
              Number(value.round) <= 10
            : value.round === null) ||
          !["started", "completed", "failed", "interrupted"].includes(
            String(value.verdict),
          ) ||
          !(value.verdict === "started"
            ? value.end === null
            : typeof value.end === "string") ||
          !(value.session === null || typeof value.session === "string")
        )
          throw new Error("invalid lane run record");
        return value as KnownRun;
      } catch {
        return { role: "unknown", folder };
      }
    })
    .sort((a, b) =>
      (a.role === "unknown" ? "" : a.start).localeCompare(
        b.role === "unknown" ? "" : b.start,
      ),
    );
}
// Caller holds the lane lock: no live owner or harness can still be writing.
export function interruptLaneRuns(common: string, id: string) {
  for (const record of laneHistory(common, id)) {
    if (record.role === "unknown" || record.verdict !== "started") continue;
    const file = join(record.reply, "..", "run.json"),
      temp = `${file}.${randomUUID()}.tmp`;
    let log = "";
    try {
      log = readFileSync(join(file, "..", "log.txt"), "utf8");
    } catch {
      /* A step may die before spawning. */
    }
    record.session ??=
      log.match(
        /"type"\s*:\s*"thread.started"[^\n]*?"thread_id"\s*:\s*"([^"]+)"/,
      )?.[1] ??
      log.match(/session id: (\S+)/)?.[1] ??
      log.match(/"session_id"\s*:\s*"([^"]+)"/)?.[1] ??
      null;
    record.verdict = "interrupted";
    record.end = new Date().toISOString();
    try {
      writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
function completed(record: RunRecord, auto: boolean) {
  return (
    record.verdict === "completed" &&
    record.end !== null &&
    ((auto && ["tester", "reviewer"].includes(record.role)) ||
      (existsSync(record.reply) &&
        readFileSync(record.reply, "utf8").trim().length > 0))
  );
}
function git(worktree: string, args: string[]) {
  const result = spawnSync(gitExecutable(), args, {
    shell: false,
    cwd: worktree,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0)
    throw new Error("git command failed while assembling role brief");
  return result.stdout.trim();
}
function roleBrief(
  role: string,
  worktree: string,
  branch: string,
  id: string,
  round: number | null,
  records: RunRecord[],
  classification: LaneTier,
  pr?: string,
  report?: string,
) {
  if (role !== "tester" && role !== "reviewer" && !report)
    return readFileSync(join(import.meta.dirname, "lane-brief.md"), "utf8");
  const base = git(worktree, [
    "merge-base",
    comparisonBase({ cwd: worktree }),
    "HEAD",
  ]);
  let roundText = "";
  if (role === "tester") {
    const previous = records
      .filter((record) => record.role === "tester")
      .at(-1);
    const fix = records
      .filter(
        (record) =>
          ["builder", "fixer"].includes(record.role) &&
          (!previous || record.start >= previous.end!),
      )
      .at(-1);
    const path = (record: RunRecord) => record.reply.replaceAll("\\", "/");
    roundText = !previous
      ? `This is test round ${round}.${fix ? ` The builder's reply is ${path(fix)}: treat every claim in it as unverified until you run it.` : " No completed builder or fixer reply is available; treat every implementation claim as unverified until you run it."}${round !== 1 ? " No classified previous tester report is available." : ""}`
      : `This is test round ${round}. The previous report is ${path(previous)}${fix ? ` and the builder's fix reply is ${path(fix)}` : ""}. First re-run every earlier repro and say for each finding whether it is fixed. Then re-run the checks and look for regressions the fixes introduced. New findings are welcome.${!fix ? " No completed builder or fixer reply is available; treat every implementation claim as unverified until you run it." : ""}`;
    const review = records
      .filter(
        (record) =>
          record.role === "reviewer" &&
          (!previous || record.start >= previous.end!),
      )
      .at(-1);
    if (review)
      roundText += ` The reviewer report is ${path(review)}. Read it and verify every P0/P1 finding by re-running its repro, even if the fixer reply omits it. Only return Verdict: PASS after verifying each is fixed; an unreadable report or an unresolved finding requires Verdict: FAIL.`;
  }
  const values = {
    WT: worktree.replaceAll("\\", "/"),
    BRANCH: branch,
    BASE: base,
    HEAD: git(worktree, ["rev-parse", "HEAD"]),
    ID: id,
    ROUND: roundText,
    PR: pr ? `PR #${pr}, ` : "",
    TIER: `Tier: ${classification.tier} (because ${classification.because}). Reviews: ${classification.reviews.join(", ")}.`,
    THREAT:
      classification.tier === "security"
        ? "First write a three-line threat model (threat, cause, out of scope). Review against that threat model."
        : "",
    REPORT: report?.replaceAll("\\", "/") ?? "",
  };
  return readFileSync(
    join(
      import.meta.dirname,
      role === "tester"
        ? "lane-test.md"
        : role === "fixer"
          ? "lane-fix.md"
          : "lane-review.md",
    ),
    "utf8",
  ).replace(
    /\{\{(WT|BRANCH|BASE|HEAD|ID|ROUND|PR|TIER|THREAT|REPORT)\}\}/g,
    (_, key: keyof typeof values) => values[key],
  );
}

export async function laneRun(
  argv: string[],
  context: {
    common: string;
    configRoot: string;
    lanes: { issue: string; worktree: string; branch: string; brief: string }[];
    issue: (id: string) => string;
    lock: (id: string) => (pid?: number) => void;
    report?: (json: string) => void;
    fixReport?: string;
    auto?: boolean;
  },
) {
  let role: string | null = null,
    tier: ReviewTier | null = null,
    harness: string | null = null,
    model: string | null = null,
    effort: string | null = null,
    folder: string | null = null;
  let unlock: ((pid?: number) => void) | undefined;
  let record: RunRecord | undefined;
  let spawned = false;
  let bound: Awaited<ReturnType<typeof openBoundRunner>>;
  const settle = (success: boolean) => {
    const current = bound;
    bound = undefined;
    return current?.finish(spawned, success, role ?? undefined);
  };
  const save = () => {
    if (!record || !folder) return;
    const file = join(folder, "run.json"),
      temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  };
  const report = (data: Record<string, unknown>) =>
    (context.report ?? console.log)(
      JSON.stringify({
        verdict: "refused",
        role,
        tier,
        harness,
        model,
        effort,
        session: null,
        reply: folder ? join(folder, "reply.md") : null,
        log: folder ? join(folder, "log.txt") : null,
        folder,
        exit: null,
        retries: 0,
        stoppedAfterReply: false,
        next: "correct the input or role table and retry",
        ...data,
      }),
    );
  try {
    const [id, ...flags] = argv,
      values = new Map<string, string>();
    for (let i = 0; i < flags.length; i += 2) {
      const key = flags[i]!,
        value = flags[i + 1];
      if (
        !["--role", "--prompt", "--resume", "--round-cap", "--pr"].includes(
          key,
        ) ||
        !value ||
        values.has(key)
      )
        throw new Error("invalid, duplicate, or missing run option");
      values.set(key, value);
    }
    role = values.get("--role") ?? null;
    if (!id || !role)
      throw new Error(
        "usage: run <issue-id> --role <role> [--prompt <file>] [--resume <session>] [--round-cap 1..10] [--pr N]",
      );
    const cap = values.get("--round-cap") ?? "2",
      pr = values.get("--pr");
    if (!/^(?:[1-9]|10)$/.test(cap))
      throw new Error("round-cap must be an integer from 1 to 10");
    if (pr && (!/^[1-9]\d*$/.test(pr) || !Number.isSafeInteger(Number(pr))))
      throw new Error("pr must be a positive integer");
    const config = Bun.YAML.parse(
      readFileSync(join(context.configRoot, ".forge/config.yaml"), "utf8"),
    );
    const roles: unknown =
      object(config) && object(config.values) && object(config.values.lanes)
        ? config.values.lanes.roles
        : undefined;
    if (!object(roles))
      throw new Error("missing values.lanes.roles table in .forge/config.yaml");
    const entry: unknown = Object.hasOwn(roles, role) ? roles[role] : undefined;
    if (!object(entry))
      throw new Error(`unknown role: ${role}; add it to values.lanes.roles`);
    if (
      !["harness", "model", "effort"].every(
        (key) => typeof entry[key] === "string" && String(entry[key]).trim(),
      )
    )
      throw new Error(
        `invalid role: ${role}; specify harness, model and effort`,
      );
    harness = String(entry.harness);
    model = String(entry.model);
    effort = String(entry.effort);
    if (harness !== "codex" && harness !== "claude")
      throw new Error(
        `unsupported harness: ${harness}; configure codex or claude`,
      );
    const lane = context.lanes.find(
      (item) => !("attempt" in item) && item.issue === id,
    );
    if (!lane) throw new Error(`no active lane for ${id}; use start first`);
    const classification = laneTier(lane.worktree),
      attached =
        cloudBinding(lane.worktree, privateLocation(process.env)).kind ===
        "bound";
    tier = classification.tier;
    unlock = context.lock(id);
    interruptLaneRuns(context.common, id);
    const allHistory = laneHistory(context.common, id),
      last = allHistory.at(-1);
    const history = role === "tester" ? allHistory : [];
    const unknown = history.flatMap((item) =>
      item.role === "unknown" ? [item.folder] : [],
    );
    const records = history
      .filter((item): item is KnownRun => item.role !== "unknown")
      .filter((record) => completed(record, context.auto === true));
    const round =
      role === "tester"
        ? records.filter((record) => record.role === "tester").length +
          unknown.length +
          1
        : null;
    if (round !== null && round > Number(cap)) {
      const next = `Test round ${round} exceeds the cap (${cap}). Write a three-line threat model, then choose ship, simplify or park.`;
      report({
        reasons: [
          next,
          ...unknown.map((folder) => `Unknown run folder: ${folder}`),
        ],
        next,
      });
      return 1;
    }
    const custom = values.get("--prompt"),
      resume =
        values.get("--resume") ??
        (last?.role === role &&
        last.role !== "unknown" &&
        last.verdict === "interrupted"
          ? (last.session ?? undefined)
          : undefined);
    const issue: unknown = custom ? null : JSON.parse(context.issue(id));
    if (
      !custom &&
      (!object(issue) ||
        issue.ok !== true ||
        !object(issue.result) ||
        (attached
          ? canonicalIssue(issue.result.id) !== canonicalIssue(id)
          : issue.result.id !== id))
    )
      throw new Error(
        "forge issue show did not return the requested issue successfully",
      );
    const prompt = custom
      ? readFileSync(resolve(custom), "utf8")
      : [
          roleBrief(
            role,
            lane.worktree,
            lane.branch,
            id,
            round,
            records,
            classification,
            pr,
            role === "fixer" ? context.fixReport : undefined,
          ),
          "\nIssue:\n",
          JSON.stringify(issue),
          "\nLane contract (takes precedence):\n",
          readFileSync(lane.brief, "utf8"),
        ].join("\n");
    if (attached)
      bound = await (
        await import("./lane-control.ts")
      ).openBoundRunner(
        lane.worktree,
        id,
        git(lane.worktree, ["rev-parse", "HEAD"]),
      );
    if (!bound) refuseBoundRunner(context.configRoot);
    if (bound && resume)
      throw new Error(
        "Bound lane dispatch resume remains unavailable until PR 2b-2.",
      );
    folder = join(context.common, "forge-lane-runs", id, randomUUID());
    mkdirSync(folder, { recursive: true });
    record = {
      harness,
      role,
      tier: classification.tier,
      round,
      model,
      effort,
      start: new Date().toISOString(),
      end: null,
      verdict: "started",
      session: resume ?? null,
      reply: join(folder, "reply.md"),
      head: git(lane.worktree, ["rev-parse", "HEAD"]),
    };
    save();
    const result = await (harness === "claude" ? runClaude : runCodex)({
      worktree: lane.worktree,
      folder,
      model,
      effort,
      prompt,
      started: (pid) => {
        spawned = true;
        unlock?.(pid);
      },
      readOnly: role === "reviewer",
      ...(bound ? { beforeSpawn: bound.beforeSpawn } : {}),
      ...(resume ? { resume } : {}),
    });
    let hasReply = false;
    try {
      hasReply = readFileSync(result.reply, "utf8").trim().length > 0;
    } catch {
      /* Missing or unreadable replies have no content. */
    }
    const success =
      (result.exit === 0 &&
        (hasReply ||
          (context.auto === true && ["tester", "reviewer"].includes(role)))) ||
      (hasReply && result.stoppedAfterReply);
    Object.assign(record, {
      completionHead: git(lane.worktree, ["rev-parse", "HEAD"]),
      end: new Date().toISOString(),
      verdict: success ? "completed" : "failed",
      session: result.session,
    });
    save();
    await settle(success);
    report({
      ...result,
      verdict: success ? "completed" : "failed",
      ...(!hasReply && !success ? { reasons: ["no reply was written"] } : {}),
      next: success
        ? "read the reply and follow the contract stop point"
        : "inspect the log and retry with --resume when a session is available",
    });
    return success ? 0 : 1;
  } catch (caught) {
    let error = caught;
    try {
      await settle(false);
    } catch (recordError) {
      error = recordError;
    }
    if (record) {
      record.end = new Date().toISOString();
      record.verdict = "failed";
      save();
    }
    report({
      reasons: [error instanceof Error ? error.message : "lane run failed"],
      next:
        error instanceof Error ? error.message : "inspect the log and retry",
    });
    return 1;
  } finally {
    unlock?.();
  }
}
