import { entryKind } from "../adapters/fs/index.ts";
import { quoteDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { ForgeError, ResultEnvelope } from "../generated/types.ts";
import {
  PROJECT_MANIFEST,
  initProjectManifest,
  projectManifestExists,
  readProjectManifest,
} from "./project-manifest.ts";

export const DEFAULT_UP_TEMPLATE = "delivery";
const CHECK_COMMANDS_POINTER = "/blocks/check/config/commands";
const DELIVERY_COMMANDS_REPAIR =
  "If this is a Node project, finding Node scripts needs a recognized packageManager field in package.json or a lockfile. After updating config with config apply, run forge template import delivery --expect-revision <revision> using the new revision returned by config apply, because forge up keeps an existing config.";

function deliveryImportRepair(
  template: string,
  error: ForgeError,
): string | undefined {
  if (
    template !== DEFAULT_UP_TEMPLATE ||
    error.code !== "INPUT_INVALID" ||
    error.pointer !== CHECK_COMMANDS_POINTER
  )
    return error.repair;
  return error.repair
    ? `${error.repair}\n${DELIVERY_COMMANDS_REPAIR}`
    : DELIVERY_COMMANDS_REPAIR;
}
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
  validateTemplate(template: string): Promise<void>;
  importTemplate(template: string): Promise<void>;
  manifestExists(): boolean;
  readManifest(): { id: string } | undefined;
  approveManifest(): Promise<void>;
  initManifest(name?: string): { id: string };
  isCloudBound(): boolean;
  localStoreExists(): boolean;
  checkLocalStore(): Promise<string | undefined>;
  hasSkillsTargets(): boolean;
  syncSkills(check: boolean): Promise<{ ok: boolean; detail: string }>;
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

function templateNextStep(reference: string): string {
  const template = reference.startsWith("-") ? `./${reference}` : reference;
  if (/^[\w.][\w./@+-]*$/u.test(template))
    return `forge up --template ${template}`;
  if (
    /^[\w.@][\w./@+ \\-]*$/u.test(template) &&
    !template.endsWith("\\") &&
    !template.includes("\\\\")
  )
    return `forge up --template "${template}"`;
  return "Run forge up with the same template";
}

export async function runUp(deps: UpDeps, input: UpInput): Promise<UpResult> {
  const dry = input.dryRun === true || input.check === true;
  const tpl = input.template ?? DEFAULT_UP_TEMPLATE;
  const source = /[\\/]/u.test(tpl) ? "the given template" : `template ${tpl}`;
  const steps: UpStep[] = [];
  const next: string[] = [];
  const add = (id: string, status: UpStepStatus, detail: string) =>
    steps.push({ id, status, detail });
  const shown = await deps.showConfig();
  const hasManifest = deps.manifestExists();
  if (shown.configured && !shown.valid)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: shown.problems.join("\n") || "Configuration is invalid",
      retry: "never",
    });
  add("detect", "done", shown.configured ? "config found" : "no config");
  if (!shown.configured && input.template !== undefined)
    await deps.validateTemplate(tpl);
  if (input.check && (!shown.configured || !hasManifest))
    next.push(
      !shown.configured && input.template !== undefined
        ? templateNextStep(tpl)
        : "forge up",
    );
  if (!hasManifest && !dry) await deps.approveManifest();
  if (shown.configured) add("config", "skipped", "existing config preserved");
  else if (dry) add("config", "planned", `would import ${source}`);
  else {
    await deps.importTemplate(tpl);
    add("config", "done", `imported ${source}`);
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
  else {
    const msg = await deps.checkLocalStore();
    if (msg !== undefined) add("storage", "needs_action", msg);
    else {
      const ok = deps.localStoreExists();
      add("storage", ok ? "done" : "skipped", ok ? "readable" : "not created");
    }
  }
  if (!deps.hasSkillsTargets()) add("skills", "skipped", "no skills targets");
  else if (dry && input.check !== true)
    add("skills", "planned", "would sync skills");
  else {
    const s = await deps.syncSkills(input.check === true);
    add("skills", s.ok ? "done" : "needs_action", s.detail);
    if (!s.ok) addUnique(next, ["forge skills sync"]);
  }
  const r = await deps.reconcile();
  if (r.error !== undefined) add("blocks", "needs_action", r.error);
  else if (r.ready) {
    const n = r.blocks.length;
    add("blocks", n ? "done" : "skipped", n ? "ready" : "none configured");
  } else {
    const own: string[] = [];
    for (const b of r.blocks) if (b.status !== "ready") addUnique(own, b.next);
    addUnique(next, own.length ? own : ["forge block reconcile"]);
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

function hideRoot(text: string, root: string): string {
  const spelled = root
    .split(/[\\/]+/u)
    .map((part) => part.replace(/[.*+?^${}()|[\]]/gu, "\\$&"))
    .join("[\\\\/]+");
  return text.replace(new RegExp(spelled, "giu"), "[project]");
}

export function buildUpDeps(host: UpHost): UpDeps {
  const { manifestRoot, stateRoot } = host;
  const hide = (text: string) =>
    hideRoot(hideRoot(text, manifestRoot), stateRoot);
  const ask = (p: string) =>
    `Create ${PROJECT_MANIFEST} with a new random project id for ${p}.`;
  return {
    showConfig: async () => {
      const res = await host.runOp("config.show", {});
      const v = rec(res.result);
      if (!res.ok && v?.configured !== true)
        throw new ForgeFailure({
          ...res.error,
          message: hide(res.error.message),
        });
      const p = strs(v?.problems);
      return {
        configured: v?.configured === true,
        valid: res.ok && v?.valid !== false,
        problems: (p.length ? p : res.ok ? [] : [res.error.message]).map(hide),
      };
    },
    validateTemplate: async (template) => {
      const res = await host.runOp("template.show", { template });
      if (!res.ok)
        throw new ForgeFailure({
          ...res.error,
          message: hide(res.error.message),
        });
      if (rec(res.result)?.template === null)
        throw new ForgeFailure({
          code: "INPUT_INVALID",
          message: hide(`no installed template is named ${template}`),
          retry: "never",
          repair: "Run forge template list to see installed templates.",
        });
    },
    importTemplate: async (template) => {
      const res = await host.runOp("template.import", { template });
      if (!res.ok) {
        const repair = deliveryImportRepair(template, res.error);
        throw new ForgeFailure({
          ...res.error,
          message: hide(res.error.message),
          ...(repair === undefined ? {} : { repair }),
        });
      }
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
      entryKind(stateRoot, ".forge/state.sqlite") === "file",
    checkLocalStore: async () => {
      try {
        await host.checkLocalStore();
        return undefined;
      } catch (e) {
        if (e instanceof ForgeFailure) return hide(e.error.message);
        throw e;
      }
    },
    hasSkillsTargets: host.hasSkillsTargets,
    syncSkills: async (check) => {
      const res = await host.runOp("skills.sync", check ? { check } : {});
      if (!res.ok) return { ok: false, detail: hide(res.error.message) };
      const problems = res.warnings
        .filter(({ code }) => code.startsWith("SKILLS_"))
        .map(({ message }) => message);
      return problems.length
        ? { ok: false, detail: hide(problems.join("\n")) }
        : { ok: true, detail: check ? "in sync" : "synced" };
    },
    reconcile: async () => {
      const res = await host.runOp("block.reconcile", {});
      const v = rec(res.result);
      if (!res.ok && !Array.isArray(v?.blocks))
        return { ready: false, error: hide(res.error.message), blocks: [] };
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
