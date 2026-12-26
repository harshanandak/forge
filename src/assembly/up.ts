import { existsSync } from "node:fs";
import { join } from "node:path";
import { quoteDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
  projectManifestExists,
  readProjectManifest,
} from "./project-manifest.ts";

export const DEFAULT_UP_TEMPLATE = "delivery";
export type UpStepStatus = "done" | "skipped" | "needs_action" | "planned";
export interface UpStep {
  readonly id: string;
  readonly status: UpStepStatus;
  readonly detail: string;
}
export interface UpInput {
  readonly template?: string;
  readonly name?: string;
  readonly dryRun?: boolean;
  readonly check?: boolean;
}
export interface UpResult {
  readonly ready: boolean;
  readonly steps: readonly UpStep[];
  readonly projectId?: string;
  readonly storage: "local" | "cloud";
  readonly next: readonly string[];
}
export interface UpDeps {
  showConfig(): Promise<{
    configured: boolean;
    valid: boolean;
    problems: readonly string[];
  }>;
  importTemplate(template: string): Promise<void>;
  manifestExists(): boolean;
  readManifest(): { id: string } | undefined;
  approveManifest(): Promise<void>;
  initManifest(name?: string): { id: string };
  isCloudBound(): boolean;
  localStoreExists(): boolean;
  checkLocalStore(): Promise<
    { message: string; next?: readonly string[] } | undefined
  >;
  hasSkillsTargets(): boolean;
  syncSkills(): Promise<{ ok: boolean; detail: string }>;
  reconcile(): Promise<{
    ready: boolean;
    error?: string;
    blocks: readonly { status: string; next: readonly string[] }[];
  }>;
}
export interface UpHost extends Pick<
  UpDeps,
  "isCloudBound" | "hasSkillsTargets"
> {
  manifestRoot: string;
  stateRoot: string;
  runOp(op: string, input: Record<string, unknown>): Promise<ResultEnvelope>;
  approve(ask: string, displayAsk: string): Promise<void>;
  checkLocalStore(): Promise<void>;
  checkCancelled(): void;
}

const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const strs = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const addUnique = (out: string[], items: readonly string[]) => {
  for (const x of items) if (!out.includes(x)) out.push(x);
};
const repairCmds = (repair?: string) =>
  [
    ...new Set(repair?.match(/\bforge\s+[a-z0-9-]+(?:\s+[a-z0-9-]+)*/g) ?? []),
  ].filter((c) => !/\bstore\s+reinit\b/.test(c));

export async function runUp(deps: UpDeps, input: UpInput): Promise<UpResult> {
  const dry = input.dryRun === true || input.check === true;
  const tpl = input.template ?? DEFAULT_UP_TEMPLATE;
  const steps: UpStep[] = [];
  const next: string[] = [];
  const add = (id: string, status: UpStepStatus, detail: string) =>
    steps.push({ id, status, detail });
  const shown = await deps.showConfig();
  const hasManifest = deps.manifestExists();
  if (shown.configured && !shown.valid)
    throw new ForgeFailure({
      code: "CONFIG_INVALID",
      message: shown.problems.join("\n") || "Configuration is invalid",
      retry: "never",
    });
  add("detect", "done", shown.configured ? "config found" : "no config");
  if (!hasManifest && !dry) await deps.approveManifest();
  if (shown.configured) add("config", "skipped", "existing config preserved");
  else if (dry) add("config", "planned", `would import template ${tpl}`);
  else {
    await deps.importTemplate(tpl);
    add("config", "done", `imported template ${tpl}`);
  }
  const projectId = hasManifest
    ? deps.readManifest()?.id
    : dry
      ? undefined
      : deps.initManifest(input.name).id;
  add(
    "manifest",
    hasManifest ? "skipped" : dry ? "planned" : "done",
    hasManifest ? "manifest preserved" : dry ? "would create" : "created",
  );
  const cloud = deps.isCloudBound();
  if (cloud) add("storage", "skipped", "cloud-bound; local store not created");
  else if (dry) {
    const ok = deps.localStoreExists();
    add("storage", ok ? "skipped" : "planned", ok ? "present" : "checked");
  } else {
    const issue = await deps.checkLocalStore();
    if (issue) {
      add("storage", "needs_action", issue.message);
      if (issue.next) addUnique(next, issue.next);
    } else {
      const ok = deps.localStoreExists();
      add("storage", ok ? "done" : "skipped", ok ? "readable" : "not created");
    }
  }
  if (!deps.hasSkillsTargets()) add("skills", "skipped", "no skills targets");
  else if (dry) add("skills", "planned", "would sync skills");
  else {
    const s = await deps.syncSkills();
    add("skills", s.ok ? "done" : "needs_action", s.detail);
    if (!s.ok) addUnique(next, ["forge skills sync"]);
  }
  const r = await deps.reconcile();
  if (r.error !== undefined) add("blocks", "needs_action", r.error);
  else if (r.ready) {
    const n = r.blocks.length;
    add("blocks", n ? "done" : "skipped", n ? "ready" : "none configured");
  } else {
    for (const b of r.blocks) if (b.status !== "ready") addUnique(next, b.next);
    if (!next.length) addUnique(next, ["forge block reconcile"]);
    add("blocks", "needs_action", "custom blocks require action");
  }
  return {
    ready: steps.every((s) => s.status === "done" || s.status === "skipped"),
    steps,
    ...(projectId === undefined ? {} : { projectId }),
    storage: cloud ? "cloud" : "local",
    next,
  };
}

export function buildUpDeps(host: UpHost): UpDeps {
  const { manifestRoot, stateRoot } = host;
  const runOp = (op: string, input: Record<string, unknown>) =>
    host.runOp(op, input);
  const ask = (p: string) =>
    `Create ${PROJECT_MANIFEST} with a new random project id for ${p}.`;
  return {
    showConfig: async () => {
      const res = await runOp("config.show", {});
      const v = rec(res.result);
      if (!res.ok && v?.configured !== true) throw new ForgeFailure(res.error);
      const p = strs(v?.problems);
      return {
        configured: v?.configured === true,
        valid: res.ok && v?.valid !== false,
        problems: p.length ? p : res.ok ? [] : [res.error.message],
      };
    },
    importTemplate: async (template) => {
      const res = await runOp("template.import", { template });
      if (!res.ok) throw new ForgeFailure(res.error);
    },
    manifestExists: () => projectManifestExists(manifestRoot),
    readManifest: () => readProjectManifest(manifestRoot),
    approveManifest: async () => {
      await host.approve(
        ask(manifestRoot),
        ask(quoteDisplayText(manifestRoot)),
      );
      host.checkCancelled();
    },
    initManifest: (name) => initProjectManifest(manifestRoot, name),
    isCloudBound: host.isCloudBound,
    localStoreExists: () =>
      existsSync(join(stateRoot, ".forge", "state.sqlite")),
    checkLocalStore: async () => {
      try {
        await host.checkLocalStore();
        return undefined;
      } catch (e) {
        if (e instanceof ForgeFailure)
          return { message: e.error.message, next: repairCmds(e.error.repair) };
        throw e;
      }
    },
    hasSkillsTargets: host.hasSkillsTargets,
    syncSkills: async () => {
      const res = await runOp("skills.sync", {});
      return { ok: res.ok, detail: res.ok ? "synced" : res.error.message };
    },
    reconcile: async () => {
      const res = await runOp("block.reconcile", {});
      if (!res.ok)
        return { ready: false, error: res.error.message, blocks: [] };
      const v = rec(res.result);
      const rows = Array.isArray(v?.blocks) ? v.blocks : [];
      return {
        ready: v?.ready === true,
        blocks: rows.map((i) => ({
          status:
            typeof rec(i)?.status === "string"
              ? String(rec(i)?.status)
              : "invalid",
          next: strs(rec(i)?.next),
        })),
      };
    },
  };
}

export const executeUp = (
  host: UpHost,
  input: Record<string, unknown>,
  dryRun?: boolean,
): Promise<UpResult> =>
  runUp(buildUpDeps(host), {
    ...(typeof input.template === "string" ? { template: input.template } : {}),
    ...(typeof input.name === "string" ? { name: input.name } : {}),
    ...(dryRun === true || input.dryRun === true ? { dryRun: true } : {}),
    ...(input.check === true ? { check: true } : {}),
  });
