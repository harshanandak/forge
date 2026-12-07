import { expect } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LeaseRecord } from "../../src/generated/types.ts";
import {
  laneCommands,
  laneGit,
} from "../blocks/l7-work/lane-repository-fixture.ts";
import { openEvidenceStore } from "../blocks/work/lane-evidence-fixture.ts";
import { gitFixtureDirectory } from "../fixtures/git-resolution.ts";
import {
  copyLaneFixtureTree,
  emptyLaneFixtureDirectory,
} from "./lane-fixture-copy.ts";
import {
  cliFixture,
  cliFixtureSeed,
  expectedContext,
  prepareLaneStepRepository,
  readFixtureLane,
  restoredCliFixture,
  seededCliFixture,
} from "./lane-step-fixture.ts";

export const pr = "https://github.com/example/project/pull/7";
const preload = new URL("./lane-evidence-consumer-fixture.ts", import.meta.url);

type FixtureTemplate = {
  files: string;
  seed: ReturnType<typeof cliFixtureSeed>;
};

export function evidenceConsumerFixture() {
  const roots = new Set<string>();
  const repositoryTemplates = new Map<string, string>();
  const fixtureTemplates = new Map<string, FixtureTemplate>();
  let templatesRoot: string | undefined;
  let sharedRoot: string | undefined;
  let sharedHomeRoot: string | undefined;
  const defaultRoot = () =>
    (sharedRoot ??= realpathSync(
      mkdtempSync(join(tmpdir(), "forge-ci-observe-")),
    ));
  const homeRoot = () =>
    (sharedHomeRoot ??= gitFixtureDirectory("forge-ci-observe-home-"));
  function cleanTests() {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.clear();
  }
  function cleanTemplates() {
    if (templatesRoot) rmSync(templatesRoot, { recursive: true, force: true });
  }
  function templates() {
    templatesRoot ??= mkdtempSync(join(tmpdir(), "forge-evidence-templates-"));
    return templatesRoot;
  }

  function copyPreparedRepository(
    key: string,
  ): typeof prepareLaneStepRepository {
    return (root, brief, configure) => {
      let template = repositoryTemplates.get(key);
      if (!template) {
        template = mkdtempSync(join(templates(), "repo-"));
        prepareLaneStepRepository(template, brief, configure);
        repositoryTemplates.set(key, template);
      }
      for (const name of ["project", "origin.git", "bin"])
        cpSync(join(template, name), join(root, name), { recursive: true });
      const repo = join(root, "project");
      const origin = join(root, "origin.git");
      laneGit(["remote", "set-url", "origin", origin], repo);
      return { repo, origin };
    };
  }

  function capture(root: string, cli: ReturnType<typeof cliFixture>) {
    const container = mkdtempSync(join(templates(), "fixture-"));
    const files = join(container, "files");
    cpSync(root, files, { recursive: true });
    return { files, seed: cliFixtureSeed(cli) };
  }

  function restore(template: FixtureTemplate, root: string) {
    copyLaneFixtureTree(template.files, root);
    return restoredCliFixture(root, template.seed);
  }

  function setup(budgets?: object, root = defaultRoot(), gate = false) {
    roots.add(root);
    const repositoryKey = JSON.stringify({ gate, budgets });
    const key = JSON.stringify({ root, gate, budgets, seeded: false });
    let template = fixtureTemplates.get(key);
    let cli: ReturnType<typeof cliFixture>;
    if (template) cli = restore(template, root);
    else {
      emptyLaneFixtureDirectory(root);
      cli = cliFixture(
        root,
        configureConsumer(budgets, gate),
        copyPreparedRepository(repositoryKey),
      );
      template = capture(root, cli);
      fixtureTemplates.set(key, template);
    }
    return consumer(root, cli, gate);
  }

  async function setupSeeded(budgets: object) {
    const root = defaultRoot();
    roots.add(root);
    const repositoryKey = JSON.stringify({ gate: false, budgets });
    const key = JSON.stringify({ root, budgets, seeded: true });
    let template = fixtureTemplates.get(key);
    let cli: ReturnType<typeof cliFixture>;
    if (template) cli = restore(template, root);
    else {
      emptyLaneFixtureDirectory(root);
      cli = await seededCliFixture(
        root,
        configureConsumer(budgets, false),
        copyPreparedRepository(repositoryKey),
      );
      template = capture(root, cli);
      fixtureTemplates.set(key, template);
    }
    return consumer(root, cli, false);
  }

  function configureConsumer(budgets: object | undefined, gate: boolean) {
    const config = gate
      ? {
          commands: {
            probe: { argv: ["git", "--version"], report: "exit-code" },
          },
          environment: ["PATH", "PATHEXT", "SystemRoot"],
          gate: {
            requiredChecks: ["build"],
            receiptChecks: ["probe"],
            requiredReviews: [{ kind: "merge-gate", reviewer: "review-agent" }],
          },
        }
      : { commands: {}, environment: ["GH_REPO", "GH_CONFIG_DIR"] };
    const check = `  check:\n    source: { builtin: forge/check }\n    bind: { state: core }\n    config: ${JSON.stringify(config)}\n`;
    return (config: string) =>
      config.replace(
        "lanes: {",
        `lanes: {"autopilot": ${JSON.stringify({ budgets })}, `,
      ) + check;
  }

  function consumer(
    root: string,
    cli: ReturnType<typeof cliFixture>,
    gate: boolean,
  ) {
    const { issue, workspace } = cli.request;
    laneGit(
      ["remote", "set-url", "origin", "https://github.com/example/project.git"],
      workspace,
    );
    const context = expectedContext(cli.request);
    let pinnedGeneration = cli.generation;
    const show = async () => {
      const db = await openEvidenceStore(cli.repo, ".forge/state.sqlite", true);
      try {
        const suffix = issue.split("-").at(-1);
        const lease = db.owner.lease("forge/work", `issue:work-${suffix}`);
        if (lease) pinnedGeneration = lease.generation;
        return {
          lease,
          evidence: db.owner.get("forge/work", `lane-evidence:work-${suffix}`),
        };
      } finally {
        await db.close();
      }
    };
    const generation = async () =>
      ((await show()).lease as LeaseRecord).generation;
    const { issue: id, ...binding } = context;
    const seed = async (kind: string, result?: string, head = context.head) => {
      const commands = await laneCommands(root, cli.repo, "lane-step-fixture");
      try {
        const evidence = (changes: object) =>
          commands.good(
            "lane.evidence",
            {
              ...binding,
              id,
              pr,
              generation: pinnedGeneration,
              ...changes,
            },
            "lane-step-builder",
          );
        const reserve = await evidence({
          kind,
          head,
          transition: "reserve",
          expectRevision: 0,
        });
        if (result)
          await evidence({
            kind,
            head,
            result,
            transition: "settle",
            reservation: 1,
            expectRevision: reserve.revision,
          });
      } finally {
        await commands.dispose();
      }
    };
    async function run(
      fault = "",
      bucket = "pass",
      input?: unknown,
      env?: Record<string, string>,
    ) {
      const step = {
        kind: gate ? "gate" : "ci-observe",
        pr,
        generation: pinnedGeneration,
      };
      const log = join(root, "consumer.log");
      writeFileSync(log, "");
      writeFileSync(
        join(root, "consumer.json"),
        JSON.stringify({
          fault,
          context,
          pr,
          generation: step.generation,
          bucket,
          gate,
        }),
      );
      const output = await cli.run(
        input ?? { context, step },
        fault === "race" ? [] : ["--preload", fileURLToPath(preload)],
        ["consume"],
        cli.repo,
        {
          GH_REPO: "foreign/project",
          GH_HOST: "foreign.example",
          ...env,
        },
        fault === "race" ? fileURLToPath(preload) : undefined,
      );
      expect(output.timedOut).toBe(false);
      const result = JSON.parse(output.stdout) as Record<string, unknown>;
      const events = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((row) => JSON.parse(row) as { event: string; data?: unknown });
      const data = (name: string) =>
        events.filter((e) => e.event === name).map((e) => e.data);
      return { result, exit: output.exitCode, stderr: output.stderr, data };
    }
    async function receipt() {
      const commands = await laneCommands(root, cli.repo, "lane-step-fixture");
      try {
        const reply = await commands.cli(["check", "run"], "lane-step-builder");
        expect(reply.result).toMatchObject({
          status: "PASS",
          subject: context.head,
        });
        expect(reply.ok).toBe(true);
        return reply.result.id;
      } finally {
        await commands.dispose();
      }
    }
    const read = () => readFixtureLane(root, cli.repo, issue);
    return { cli, context, show, read, generation, seed, run, receipt };
  }

  return { setup, setupSeeded, homeRoot, cleanTests, cleanTemplates };
}

type Setup = ReturnType<typeof evidenceConsumerFixture>["setup"];
export type Run = Awaited<ReturnType<ReturnType<Setup>["run"]>>;
export function refused(out: Run, stage: string, code: string, next = "stop") {
  expect(out.result).toMatchObject({ status: "refused", stage, code, next });
  expect(out.exit).toBe(2);
  expect(out.data("launch")).toEqual([]);
}

export function writes(out: Run) {
  return out.data("lane.evidence").map((row) => {
    const { input, generation } = row as {
      input: Record<string, unknown>;
      generation: number;
    };
    expect(input.generation).toBe(generation);
    return input;
  });
}
