import {
  requireMemory,
  type DocSyncEnvironment,
  type DocSyncProcess,
} from "../registration.ts";
import {
  decisionText,
  matchAdoptedDecisions,
  withPredecessorLinks,
} from "./decision-links.ts";
import { pullRequestUrl } from "./issue-why.ts";
import { collectStableDecisions } from "./project-preflight.ts";
import type { ResultEnvelope } from "../generated/types.ts";

type ErrCode = "INPUT_CONFLICT" | "HEAD_MOVED" | "UNAVAILABLE";
type Missing = readonly {
  readonly decisionId: string;
  readonly paths: readonly string[];
}[];
export type DocCoverageResult =
  | { readonly ok: true; readonly head?: string }
  | {
      readonly ok: false;
      readonly code: ErrCode;
      readonly detail: string;
      readonly missing: Missing;
    };
export interface DocCoverageInput {
  readonly pr: number | string;
  readonly expectHead?: string | undefined;
  readonly process: DocSyncProcess;
  readonly environment: DocSyncEnvironment;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly memoryUnavailable?: boolean | undefined;
  readonly readDecisions?: () => Promise<readonly unknown[]>;
  readonly issueLinks?: (url: string) => Promise<unknown>;
  readonly issueShow?: (
    id: string,
  ) => Promise<Readonly<Record<string, unknown>> | undefined>;
}

class Stop extends Error {
  readonly code: ErrCode;
  constructor(code: ErrCode, message: string) {
    super(message);
    this.code = code;
  }
}
const obj = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const normPath = (raw: string) => {
  if (!raw.trim() || /[\0\\]|^\/|\/$|^[A-Za-z]:/.test(raw)) return undefined;
  const parts = raw.split("/").filter((p) => p !== ".");
  return !parts.length || parts.some((p) => !p || p === "..")
    ? undefined
    : parts.join("/");
};
const matchesUrl = (d: Readonly<Record<string, unknown>>, url: string) => {
  const norm = url.trim().replace(/\/+$/, "").toLowerCase();
  const urls =
    decisionText(d)
      .toLowerCase()
      .match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  return urls.some((u) => u.replace(/[.,;:]+$|\/+$/g, "") === norm);
};
const failStop = (code: string, msg: string): never => {
  throw new Stop(
    code === "HEAD_MOVED" || code === "INPUT_CONFLICT" ? code : "UNAVAILABLE",
    msg,
  );
};
const err = (code: ErrCode, detail: string): DocCoverageResult => ({
  ok: false,
  code,
  detail,
  missing: [],
});

async function canonicalPrUrl(
  input: DocCoverageInput,
  prNumber: number,
): Promise<string | undefined> {
  if (typeof input.pr === "string" && input.pr.includes("/"))
    return input.pr.trim().replace(/\/+$/, "");
  const env = input.environment.select(["PATH", "PATHEXT", "SystemRoot"]);
  const git = input.process.resolve("git", env);
  if (git.kind !== "resolved") return undefined;
  const out = await input.process.run(
    git,
    ["config", "--get", "remote.origin.url"],
    {
      cwd: input.process.cwd,
      env,
      signal: input.signal,
      timeoutMs: Math.max(1, Math.min(5000, input.deadline - Date.now())),
      maxOutputBytes: 8192,
    },
  );
  if (out.exitCode !== 0 || out.timedOut || out.truncated) return undefined;
  return pullRequestUrl(out.stdout.trim().replace(/\/+$/, ""), prNumber);
}

export async function checkDocCoverage(
  input: DocCoverageInput,
): Promise<DocCoverageResult> {
  if (input.memoryUnavailable)
    return err("UNAVAILABLE", "Memory block is unavailable");
  if (!input.readDecisions) return { ok: true };
  const { pullReference, readOpenPrFiles, CLEARING_STATUSES } = requireMemory();
  let ref;
  try {
    ref = pullReference(input.pr, failStop);
  } catch (e) {
    if (e instanceof Stop) return err(e.code, e.message);
    throw e;
  }
  let decisions: readonly unknown[];
  try {
    decisions = await input.readDecisions();
  } catch {
    return err("UNAVAILABLE", "Adopted decisions could not be read");
  }
  const withTargets = decisions.filter((row) => {
    const d = obj(row);
    return (
      d?.status === "adopted" &&
      Array.isArray(d.pendingDocTargets) &&
      d.pendingDocTargets.length > 0
    );
  });
  if (!withTargets.length) return { ok: true };
  const url = await canonicalPrUrl(input, ref.number);
  if (!url)
    return err("UNAVAILABLE", "Origin repository could not be resolved");
  const linkedIssues = new Set<string>();
  if (input.issueLinks) {
    try {
      const records = obj(await input.issueLinks(url))?.records;
      for (const rec of Array.isArray(records) ? records : []) {
        const v = obj(obj(rec)?.value);
        if (v?.relation === "delivers" && typeof v.id === "string")
          linkedIssues.add(v.id.toLowerCase());
      }
    } catch {
      return err("UNAVAILABLE", "Issue links could not be read");
    }
  }
  let byIssue: Set<string>;
  try {
    byIssue = new Set(
      (
        await matchAdoptedDecisions(
          withTargets,
          [...linkedIssues],
          input.issueShow ?? (() => Promise.resolve(undefined)),
        )
      ).map((d) => String(d.id)),
    );
  } catch {
    return err("UNAVAILABLE", "Issue alias lookup failed for doc-sync check");
  }
  const matched = withTargets
    .map((row) => obj(row)!)
    .filter((d) => byIssue.has(String(d.id)) || matchesUrl(d, url));
  if (!matched.length) return { ok: true };
  const uncovered = matched.map((d) => ({
    decisionId: String(d.id),
    targets: (Array.isArray(d.pendingDocTargets)
      ? d.pendingDocTargets
      : []
    ).filter((t): t is string => typeof t === "string"),
  }));
  let changed: Set<string>;
  let head: string;
  try {
    const prFiles = await readOpenPrFiles({
      process: input.process,
      environment: input.environment,
      ref: pullReference(url, failStop),
      expectHead: input.expectHead,
      signal: input.signal,
      deadline: input.deadline,
      fail: failStop,
    });
    head = prFiles.head;
    changed = new Set(
      prFiles.files
        .filter((f) => CLEARING_STATUSES.has(f.status))
        .map((f) => normPath(f.filename))
        .filter((p): p is string => p !== undefined),
    );
  } catch (e) {
    if (e instanceof Stop) return err(e.code, e.message);
    throw e;
  }
  const missing = uncovered.flatMap((item) => {
    const paths = item.targets.filter((t) => !changed.has(normPath(t) ?? t));
    return paths.length ? [{ decisionId: item.decisionId, paths }] : [];
  });
  if (!missing.length) return { ok: true, head };
  return {
    ok: false,
    code: "INPUT_CONFLICT",
    detail: missing
      .map(
        (m) =>
          `decision ${m.decisionId} missing doc targets: ${m.paths.join(", ")}`,
      )
      .join("; "),
    missing,
  };
}

export async function runWithDocCoverage(args: {
  readonly checkOp: string;
  readonly input: Readonly<Record<string, unknown>> | undefined;
  readonly op: string;
  readonly cloudBound: boolean;
  readonly memoryUnavailable: boolean;
  readonly decisionListOps: readonly string[];
  readonly issueLinksOp?: string | undefined;
  readonly issueShowOp?: string | undefined;
  readonly gateOp?: string | undefined;
  readonly runNested: (op: string, input: unknown) => Promise<ResultEnvelope>;
  readonly process: DocSyncProcess;
  readonly environment: DocSyncEnvironment;
  readonly signal: AbortSignal;
  readonly runTarget: (head?: string) => Promise<ResultEnvelope>;
}): Promise<ResultEnvelope> {
  const pr = args.input?.pr;
  if (
    args.cloudBound ||
    typeof pr !== "number" ||
    (!args.memoryUnavailable && !args.decisionListOps.length)
  )
    return args.runTarget();
  const nestedValue = async (op: string, input: unknown) => {
    const r = await args.runNested(op, input);
    if (!r.ok) throw new Error(r.error.message);
    return r.result;
  };
  const check = (expectHead?: string) =>
    checkDocCoverage({
      pr,
      expectHead,
      process: args.process,
      environment: args.environment,
      signal: args.signal,
      deadline: Date.now() + 30_000,
      memoryUnavailable: args.memoryUnavailable,
      readDecisions: async () =>
        (
          await Promise.all(
            args.decisionListOps.map(async (op) =>
              withPredecessorLinks(
                await collectStableDecisions(op, nestedValue),
                () => collectStableDecisions(op, nestedValue, "superseded"),
              ),
            ),
          )
        ).flat(),
      ...(args.issueLinksOp
        ? {
            issueLinks: (url: string) =>
              nestedValue(args.issueLinksOp!, { url }),
          }
        : {}),
      ...(args.issueShowOp
        ? {
            issueShow: async (id: string) => {
              const r = await args.runNested(args.issueShowOp!, { id });
              if (r.ok) return obj(r.result);
              if (
                r.error.code === "NOT_FOUND" ||
                r.error.code === "INPUT_INVALID"
              )
                return undefined;
              throw new Error(r.error.message);
            },
          }
        : {}),
    });
  let checkedHead: string | undefined;
  if (args.checkOp === "pr.merge") {
    const head = typeof args.input?.head === "string" ? args.input.head : "";
    const pre = await check(head || undefined);
    if (!pre.ok) {
      const g = args.gateOp
        ? await args.runNested(args.gateOp, args.input ?? {})
        : undefined;
      const gate =
        g?.ok && (g.result as { verdict?: string })?.verdict === "REFUSED"
          ? g.result
          : {
              verdict: "REFUSED",
              head,
              checks: [],
              unresolvedThreads: 0,
              doorPaths: [],
              reasons: [{ code: pre.code, detail: pre.detail }],
            };
      return {
        ok: true,
        op: args.op,
        status: "OK",
        result: { outcome: "REFUSED", pr, head, gate },
        warnings: [],
      };
    }
    if (!head) checkedHead = pre.head;
  }
  const result = await args.runTarget(checkedHead);
  if (
    args.checkOp === "check.gate" &&
    result.ok &&
    (result.result as { verdict?: string })?.verdict === "PASS"
  ) {
    const gate = result.result as { head?: string };
    const cov = await check(gate.head);
    if (!cov.ok)
      return {
        ...result,
        result: {
          ...gate,
          verdict: "REFUSED",
          reasons: [{ code: cov.code, detail: cov.detail }],
        },
      };
  }
  return result;
}
