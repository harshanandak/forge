import {
  acceptanceCases,
  acceptancePassCases,
  acceptanceTable,
} from "./lane-brief-fixture.ts";
import { laneBrief as text } from "./lane-repository-fixture.ts";
import {
  call,
  configure,
  git,
  issue,
  repo,
  spawnedStart,
  start,
} from "./lane-start-fixture.ts";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

for (const [name, body, problem] of acceptanceCases) {
  test(`lane acceptance table refuses ${name} without creating anything`, async () => {
    await configure(100);
    const id = await issue(),
      file = `.worktrees/briefs/${id}.md`;
    writeFileSync(join(repo, file), text.replaceAll(acceptanceTable, body));
    const registry = join(repo, ".git/forge-lanes.json");
    const before = existsSync(registry) ? readFileSync(registry, "utf8") : null;
    const trees = git(["worktree", "list", "--porcelain"]);
    const run = spawnedStart(id, { brief: file });
    expect(run).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID", message: problem },
    });
    expect(run.exit).toBe(6);
    expect(git(["branch", "--list", `feat/${id}`])).toBe("");
    expect(git(["worktree", "list", "--porcelain"])).toBe(trees);
    expect(existsSync(join(repo, ".worktrees", id))).toBe(false);
    expect(existsSync(registry) ? readFileSync(registry, "utf8") : null).toBe(
      before,
    );
  }, 30000);
}

for (const [name, table] of [
  [
    "reordered mixed headers and extra columns",
    "| Extra | eLiGiBiLiTy | EXIT | Status | Input | Case | Unchanged |\n|---|:---|---:|---|---|---|---|\n| extra | lane | 0 | OK | brief | sample | existing |",
  ],
  ...acceptancePassCases,
] as const) {
  test(`lane acceptance table accepts ${name}`, async () => {
    await configure(100);
    const id = await issue(),
      file = `.worktrees/briefs/${id}.md`;
    writeFileSync(join(repo, file), text.replaceAll(acceptanceTable, table));
    const run = spawnedStart(id, { brief: file });
    expect(run.ok, JSON.stringify(run)).toBe(true);
    expect(run.exit).toBe(0);
    expect(existsSync(String(run.result.worktree))).toBe(true);
    expect((await call("lane.show", { id })).result).toMatchObject(run.result);
  }, 30000);
}

test("stored lane briefs without tables keep show and next output", async () => {
  await configure(100);
  const id = await issue(),
    file = `.worktrees/briefs/${id}.md`;
  writeFileSync(join(repo, file), text);
  const started = await start(id, { brief: file });
  expect(started.ok, JSON.stringify(started)).toBe(true);
  const shown = await call("lane.show", { id });
  const next = await call("lane.next", { id });
  expect(next.ok, JSON.stringify(next)).toBe(true);
  writeFileSync(
    join(repo, file),
    text.replaceAll(acceptanceTable, "Concrete prose only."),
  );
  expect(await call("lane.show", { id })).toEqual(shown);
  expect(await call("lane.next", { id })).toEqual(next);
}, 30000);
