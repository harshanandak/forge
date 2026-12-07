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
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import {
  cliFixture,
  expectedContext,
  prepareLaneStepRepository,
  readFixtureLane,
  seededCliFixture,
} from "./lane-step-fixture.ts";

export const pr = "https://github.com/example/project/pull/7";
const preload = new URL("./lane-evidence-consumer-fixture.ts", import.meta.url);

export function evidenceConsumerFixture() {
  const roots: string[] = [];
  const repositoryTemplates = new Map<string, string>();
  let templatesRoot: string | undefined;
  function cleanTests() {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  }
  function cleanTemplates() {
    if (templatesRoot) rmSync(templatesRoot, { recursive: true, force: true });
  }

  function copyPreparedRepository(
    key: string,
  ): typeof prepareLaneStepRepository {
    return (root, brief, configure) => {
      let template = repositoryTemplates.get(key);
      if (!template) {
        templatesRoot ??= mkdtempSync(
          join(tmpdir(), "forge-evidence-templates-"),
        );
        template = mkdtempSync(join(templatesRoot, "repo-"));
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

  function setup(
    budgets?: object,
    root = realpathSync(mkdtempSync(join(tmpdir(), "forge-ci-observe-"))),
    gate = false,
  ) {
    roots.push(root);
    const cli = cliFixture(
      root,
      configureConsumer(budgets, gate),
      copyPreparedRepository(JSON.stringify({ gate, budgets })),
    );
    return consumer(root, cli, gate);
  }

  async function setupSeeded(budgets: object) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-ci-observe-")));
    roots.push(root);
    const cli = await seededCliFixture(root, configureConsumer(budgets, false));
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
    const show = () => {
      const lane = cli.forge(["lane", "show", issue]);
      const lease = lane.lease as LeaseRecord | undefined;
      if (lease) pinnedGeneration = lease.generation;
      return lane;
    };
    const generation = () => (show().lease as LeaseRecord).generation;
    const { issue: id, ...binding } = context;
    const evidence = (changes: object) =>
      cli.forge([
        "lane",
        "evidence",
        "--input",
        JSON.stringify({
          ...binding,
          id,
          pr,
          generation: pinnedGeneration,
          ...changes,
        }),
      ]);
    const seed = (kind: string, result?: string, head = context.head) => {
      const reserve = evidence({
        kind,
        head,
        transition: "reserve",
        expectRevision: 0,
      });
      if (result)
        evidence({
          kind,
          head,
          result,
          transition: "settle",
          reservation: 1,
          expectRevision: reserve.revision,
        });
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
    function receipt() {
      const reply = laneCli(
        root,
        workspace,
        ["check", "run"],
        "lane-step-builder",
        {
          FORGE_DEVICE_ID: "lane-step-fixture",
        },
      );
      expect(reply.result).toMatchObject({
        status: "PASS",
        subject: context.head,
      });
      expect(reply.ok).toBe(true);
      return reply.result.id;
    }
    const read = () => readFixtureLane(root, cli.repo, issue);
    return { cli, context, show, read, generation, seed, run, receipt };
  }

  return { setup, setupSeeded, cleanTests, cleanTemplates };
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
