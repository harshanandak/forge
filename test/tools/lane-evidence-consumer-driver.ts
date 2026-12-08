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
import { laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import {
  arrangeLane,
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

  async function setup(
    budgets?: object,
    root = realpathSync(mkdtempSync(join(tmpdir(), "forge-ci-observe-"))),
    gate = false,
  ) {
    roots.push(root);
    const cli = await seededCliFixture(
      root,
      configureConsumer(budgets, gate),
      copyPreparedRepository(JSON.stringify({ gate, budgets })),
    );
    return consumer(root, cli, gate);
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
    cli: Awaited<ReturnType<typeof seededCliFixture>>,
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
    const evidenceInput = (changes: object) => ({
      ...binding,
      id,
      pr,
      generation: pinnedGeneration,
      ...changes,
    });
    const seed = (kind: string, result?: string, head = context.head) =>
      arrangeLane(root, cli.repo, async (good) => {
        const reserve = await good(
          "lane.evidence",
          evidenceInput({
            kind,
            head,
            transition: "reserve",
            expectRevision: 0,
          }),
        );
        if (result)
          await good(
            "lane.evidence",
            evidenceInput({
              kind,
              head,
              result,
              transition: "settle",
              reservation: 1,
              expectRevision: reserve.revision,
            }),
          );
      });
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
      const reply = await arrangeLane(root, workspace, async (good) => {
        const reply = await good("check.run");
        expect(reply).toMatchObject({
          status: "PASS",
          subject: context.head,
        });
        return reply;
      });
      return reply.id;
    }
    const read = () => readFixtureLane(root, cli.repo, issue);
    const arrange = <Result>(use: Parameters<typeof arrangeLane<Result>>[2]) =>
      arrangeLane(root, cli.repo, use);
    return {
      cli,
      context,
      show,
      read,
      generation,
      seed,
      run,
      receipt,
      arrange,
    };
  }

  return { setup, cleanTests, cleanTemplates };
}

type Setup = ReturnType<typeof evidenceConsumerFixture>["setup"];
export type Run = Awaited<ReturnType<Awaited<ReturnType<Setup>>["run"]>>;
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
