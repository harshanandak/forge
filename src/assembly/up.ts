import { ForgeFailure } from "../contract/failure.ts";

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
  readonly showConfig: () => Promise<{
    readonly configured: boolean;
    readonly valid: boolean;
    readonly problems: readonly string[];
  }>;
  readonly detect: () => void;
  readonly importTemplate: (template: string) => Promise<void>;
  readonly manifestExists: () => boolean;
  readonly readManifest: () => { readonly id: string } | undefined;
  readonly approveAndInitManifest: (
    name?: string,
  ) => Promise<{ readonly id: string }>;
  readonly isCloudBound: () => boolean;
  readonly localStoreExists: () => boolean;
  readonly checkLocalStore: () => Promise<string | undefined>;
  readonly hasSkillsTargets: () => boolean;
  readonly syncSkills: () => Promise<{
    readonly ok: boolean;
    readonly detail: string;
  }>;
  readonly reconcile: () => Promise<{
    readonly ready: boolean;
    readonly blocks: readonly {
      readonly status: string;
      readonly next: readonly string[];
    }[];
  }>;
}

const addUnique = (target: string[], items: readonly string[]) => {
  for (const item of items) if (!target.includes(item)) target.push(item);
};

export async function runUp(deps: UpDeps, input: UpInput): Promise<UpResult> {
  const dryRun = input.dryRun === true || input.check === true;
  const template = input.template ?? DEFAULT_UP_TEMPLATE;
  const steps: UpStep[] = [];
  const next: string[] = [];
  const step = (id: string, status: UpStepStatus, detail: string) => {
    steps.push({ id, status, detail });
  };

  const shown = await deps.showConfig();
  const hasManifest = deps.manifestExists();
  deps.detect();
  if (shown.configured && !shown.valid)
    throw new ForgeFailure({
      code: "CONFIG_INVALID",
      message: shown.problems.join("\n") || "Configuration is invalid",
      retry: "never",
    });
  step(
    "detect",
    "done",
    shown.configured ? "existing config detected" : "no config file detected",
  );

  if (shown.configured) step("config", "skipped", "existing config preserved");
  else if (dryRun)
    step("config", "planned", `would import template ${template}`);
  else {
    await deps.importTemplate(template);
    step("config", "done", `imported template ${template}`);
  }

  let projectId: string | undefined;
  if (hasManifest) {
    projectId = deps.readManifest()?.id;
    step("manifest", "skipped", "existing project manifest preserved");
  } else if (dryRun)
    step("manifest", "planned", "would create .forge/project.json");
  else {
    projectId = (await deps.approveAndInitManifest(input.name)).id;
    step("manifest", "done", "created .forge/project.json");
  }

  const cloudBound = deps.isCloudBound();
  const storage: "local" | "cloud" = cloudBound ? "cloud" : "local";
  if (cloudBound)
    step("storage", "skipped", "cloud-bound; local store not created");
  else if (dryRun) {
    const exists = deps.localStoreExists();
    step(
      "storage",
      exists ? "skipped" : "planned",
      exists ? "local store present" : "local store checked after setup",
    );
  } else {
    const issue = await deps.checkLocalStore();
    if (issue !== undefined) {
      step("storage", "needs_action", issue);
      addUnique(next, ["forge store reinit"]);
    } else
      step(
        "storage",
        deps.localStoreExists() ? "done" : "skipped",
        deps.localStoreExists()
          ? "local store readable"
          : "local store not created yet",
      );
  }

  if (!deps.hasSkillsTargets())
    step("skills", "skipped", "no skills targets configured");
  else if (dryRun) step("skills", "planned", "would sync skills");
  else {
    const synced = await deps.syncSkills();
    step("skills", synced.ok ? "done" : "needs_action", synced.detail);
    if (!synced.ok) addUnique(next, ["forge skills sync"]);
  }

  const reconciled = await deps.reconcile();
  if (reconciled.ready)
    step(
      "blocks",
      reconciled.blocks.length > 0 ? "done" : "skipped",
      reconciled.blocks.length > 0
        ? "custom blocks ready"
        : "no custom blocks configured",
    );
  else {
    for (const block of reconciled.blocks)
      if (block.status !== "ready") addUnique(next, block.next);
    if (next.length === 0) addUnique(next, ["forge block reconcile"]);
    step("blocks", "needs_action", "custom blocks require action");
  }

  return {
    ready: steps.every((s) => s.status === "done" || s.status === "skipped"),
    steps,
    ...(projectId === undefined ? {} : { projectId }),
    storage,
    next,
  };
}
