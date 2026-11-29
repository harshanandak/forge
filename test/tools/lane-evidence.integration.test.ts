import { expect, setDefaultTimeout, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import { cliFixture, expectedContext } from "./lane-step-fixture.ts";

setDefaultTimeout(30_000);

const { operations } = JSON.parse(
  readFileSync(
    new URL("../../src/blocks/work/forge.block.json", import.meta.url),
    "utf8",
  ),
) as { operations: Record<string, unknown> };
const hasEvidence = Object.hasOwn(operations, "lane.evidence");
const session = "lane-step-builder";
const pr = "https://github.com/fixture/repo/pull/7";

async function store(repo: string) {
  const opened = await createSqliteStore(repo).open({
    path: join(repo, ".forge/state.sqlite"),
    readOnly: true,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const { image: _image, ...snapshot } = new StateOwner(opened.handle.value, {
      now: Date.now,
    }).export();
    return snapshot;
  } finally {
    await opened.handle.close();
  }
}

async function withEvidence(
  use: (f: Awaited<ReturnType<typeof evidenceFixture>>) => Promise<void>,
) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-lane-evidence-")),
  );
  try {
    await use(await evidenceFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function evidenceFixture(root: string) {
  const f = cliFixture(root);
  const { issue: id, workspace } = f.request;
  mkdirSync(join(workspace, ".forge"));
  copyFileSync(
    join(f.repo, ".forge/config.yaml"),
    join(workspace, ".forge/config.yaml"),
  );
  laneGit(["add", "-f", ".forge/config.yaml"], workspace);
  laneGit(["commit", "-m", "bind linked checkout config"], workspace);
  const context = expectedContext({ ...f.request, expectedHead: f.head() });
  const verified = await f.run(
    { context, step: { kind: "verify-brief" } },
    [],
    ["consume"],
  );
  expect(verified.exitCode, verified.stdout || verified.stderr).toBe(0);
  expect(JSON.parse(verified.stdout)).toEqual({ status: "verified" });

  const shown = f.forge(["lane", "show", id]);
  const { generation } = shown.lease as { generation: number };
  expect(generation).toBeGreaterThan(0);
  const { issue: _issue, ...binding } = context;
  const input = {
    id,
    ...binding,
    pr,
    generation,
    expectRevision: 0,
    transition: "reserve",
    kind: "gate",
  };
  const log = join(root, "effects.log");
  const observer = join(root, "observe.mjs");
  writeFileSync(log, "");
  writeFileSync(
    observer,
    `import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const launch = cp[method];
  cp[method] = function (file, args, ...options) {
    const exe = String(file).split(/[\\\\/]/).at(-1).toLowerCase().replace(/\\.(exe|cmd)$/, "");
    const flags = Array.isArray(args) ? args : [];
    if (exe === "git") appendFileSync(${JSON.stringify(log)}, "git\\n");
    if (/^(claude|codex|opencode|pi|forge|gh)$/.test(exe) ||
        (exe === "git" && flags.some((arg) => /^(merge|push|commit|remove)$/.test(arg))) ||
        flags.some((arg) => /(?:^|[/\\\\])forge\\.js$/.test(arg)))
      appendFileSync(${JSON.stringify(log)}, "effect\\n");
    return launch.call(this, file, args, ...options);
  };
}
syncBuiltinESMExports();`,
  );
  const call = (args: string[], cwd = workspace) =>
    laneCli(
      root,
      cwd,
      args,
      session,
      { FORGE_DEVICE_ID: "lane-step-fixture" },
      ["--import", pathToFileURL(observer).href],
    );
  expect(call(["lane", "show", id]).ok).toBe(true);
  expect(readFileSync(log, "utf8")).toContain("git\n");
  const evidence = (changes: Record<string, unknown> = {}) => {
    const candidate = { ...input, ...changes };
    const body = hasEvidence
      ? candidate
      : {
          id,
          mergeGate: {
            head: candidate.head,
            verdict: "MERGE",
            reviewer: "RED witness",
          },
        };
    writeFileSync(log, "");
    const response = call([
      "lane",
      hasEvidence ? "evidence" : "record",
      "--input",
      JSON.stringify(body),
    ]);
    expect(readFileSync(log, "utf8").split("\n")).not.toContain("effect");
    return response;
  };
  const state = () => store(f.repo);
  const snapshot = async () => ({ ...f.snapshot(), state: await state() });
  return { f, call, evidence, snapshot, state, input, id, workspace };
}

for (const fault of [
  "release",
  "head",
  "branch",
  "dirty",
  "stop",
  "stop-all",
] as const) {
  const row =
    fault === "release" ? "B4" : fault.startsWith("stop") ? "B7" : "B6";
  test(`${row} evidence refuses after successful consume and ${fault}`, () =>
    withEvidence(async ({ f, evidence, snapshot, id, workspace, input }) => {
      if (fault === "release") {
        f.forge(["issue", "release", id]);
        expect(f.forge(["issue", "show", id]).lease).toBeUndefined();
      } else if (fault === "head") {
        laneGit(
          ["commit", "--allow-empty", "-m", "move after consume"],
          workspace,
        );
        expect(f.head()).not.toBe(input.head);
      } else if (fault === "branch") {
        laneGit(["switch", "-c", "feat/switched"], workspace);
        expect(laneGit(["branch", "--show-current"], workspace)).toBe(
          "feat/switched",
        );
        expect(f.head()).toBe(input.head);
      } else if (fault === "dirty") {
        writeFileSync(join(workspace, "after-consume"), "untracked");
        expect(laneGit(["status", "--porcelain"], workspace)).toContain(
          "?? after-consume",
        );
      } else {
        const stopped = f.forge(
          fault === "stop" ? ["lane", "stop", id] : ["lane", "stop", "--all"],
        );
        expect(stopped.stopped).toBe(fault === "stop-all" ? "all" : id);
      }

      const before = await snapshot();
      const result = evidence();
      const after = await snapshot();
      expect(
        [result.exit, result.ok, after.state],
        `refusal after ${fault} must leave the owner state unchanged`,
      ).toEqual([4, false, before.state]);
      expect(result.error?.code).toBe(
        fault === "release" ? "LEASE_NOT_HELD" : "INPUT_CONFLICT",
      );
      expect(after).toEqual(before);
    }));
}

test("B9 only one writer can use the same expected evidence revision", () =>
  withEvidence(async ({ evidence, state }) => {
    const before = await state();
    const [first, second] = await Promise.all([
      Promise.resolve().then(() => evidence()),
      Promise.resolve().then(() => evidence()),
    ]);
    const after = await state();
    expect(
      [first.exit, second.exit],
      "the second writer must lose the expected revision",
    ).toEqual([0, 4]);
    expect(second.error?.code).toBe("REVISION_CONFLICT");
    const rows = after.records.filter(({ key }) =>
      key.startsWith("lane-evidence:"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      revision: 1,
      value: { reservation: 1, phase: "reserved" },
    });
    expect(
      after.records.filter(({ key }) => !key.startsWith("lane-evidence:")),
    ).toEqual([...before.records]);
    expect(after.leases).toEqual(before.leases);
    expect(
      after.events.filter(({ key }) => !key.startsWith("lane-evidence:")),
    ).toEqual([...before.events]);
  }));
