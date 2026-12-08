import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { advisoryProjects, laneGit } from "./lane-repository-fixture.ts";
import {
  advisoryGit,
  brief,
  hasIncompleteMap,
  laneInput,
  mapWarnings,
  observedCli,
  planned,
} from "./file-overlap-fixture.ts";

const overlap = advisoryProjects(brief);
const project = overlap.project;
beforeAll(async () => {
  await overlap.setup();
}, 30000);
afterAll(() => overlap.teardown(), 30000);

test("a short grant skips the advisory process", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    const { reply, calls } = observedCli(root, repo, [
      "issue",
      "claim",
      "--input",
      JSON.stringify({ id, ttlSeconds: 1 }),
    ]);
    expect(reply.ok).toBe(true);
    expect(calls.filter(advisoryGit)).toEqual([]);
    expect(mapWarnings(reply)[0]?.message ?? "").toContain(
      "claim lease is too short",
    );
  });
}, 30_000);

test("a branch collision refuses before any advisory reads", async () => {
  await project(async ({ good }, repo, root) => {
    const id = String((await good("issue.create", planned)).id);
    laneGit(["branch", `feat/${id}`], repo);
    const { reply, calls } = observedCli(root, repo, [
      "lane",
      "start",
      "--input",
      JSON.stringify(laneInput(id)),
    ]);
    expect(reply.error?.code).toBe("INPUT_CONFLICT");
    expect(calls.filter(advisoryGit)).toEqual([]);
  });
}, 30_000);

test("lane starts never launch an advisory-owned remote helper", async () => {
  await project(async ({ good }, repo, root) => {
    const first = String((await good("issue.create", planned)).id);
    const second = String(
      (
        await good("issue.create", {
          ...planned,
          expectedFiles: ["elsewhere.rs"],
        })
      ).id,
    );
    const remote = laneGit(["remote", "get-url", "origin"], repo);
    laneGit(["remote", "set-url", "origin", pathToFileURL(remote).href], repo);
    for (const id of [first, second]) {
      const { reply, calls } = observedCli(root, repo, [
        "lane",
        "start",
        "--input",
        JSON.stringify(laneInput(id)),
      ]);
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(existsSync(join(String(reply.result.worktree), ".git"))).toBe(
        true,
      );
      expect(calls.filter(advisoryGit)).toEqual([]);
      expect(mapWarnings(reply)[0]?.message ?? "").toContain(
        "trusted default policy unavailable",
      );
    }
  });
}, 30_000);

for (const mode of [
  "adoption",
  "configured base",
  "short grant",
  "disjoint",
  "release",
  "short re-grant",
] as const)
  test(`a lane start reports the available overlap evidence for ${mode}`, async () => {
    await project(async ({ call, good }, repo, root) => {
      const id = String((await good("issue.create", planned)).id);
      const claim = await call("issue.claim", { id });
      expect(claim.ok).toBe(true);
      const sha = laneGit(["rev-parse", "HEAD"], repo);
      let base = sha;
      const grantChanged = mode === "release" || mode === "short re-grant";
      const configPath = join(repo, ".forge/config.yaml");
      const config = readFileSync(configPath, "utf8");
      if (mode === "adoption")
        laneGit(
          [
            "worktree",
            "add",
            "-b",
            laneInput(id).branch,
            join(repo, ".worktrees", id),
            sha,
          ],
          repo,
        );
      if (mode === "configured base") {
        laneGit(["switch", "-c", "alternate"], repo);
        laneGit(["commit", "--allow-empty", "-m", "alternate tip"], repo);
        base = laneGit(["rev-parse", "HEAD"], repo);
        laneGit(["push", "origin", "alternate"], repo);
        laneGit(["switch", "main"], repo);
        expect(base).not.toBe(sha);
        writeFileSync(
          configPath,
          config.replace('"max":3', '"max":3,"base":"alternate"'),
        );
      }
      const { reply, calls } = observedCli(
        root,
        repo,
        ["lane", "start", "--input", JSON.stringify(laneInput(id))],
        {
          snapshot: { sha: base, config },
          ...(grantChanged
            ? { grantChange: { id, regrant: mode === "short re-grant" } }
            : {}),
          ...(mode === "short grant"
            ? { now: Date.parse(String(claim.result.expiresAt)) - 1000 }
            : {}),
        },
      );
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      expect(reply.result).toMatchObject({
        issue: id,
        base,
        lease: {
          expiresAt: claim.result.expiresAt,
          generation: claim.result.generation,
        },
      });
      const shown = await call("lane.show", { id });
      expect(shown.ok).toBe(true);
      if (grantChanged) {
        const { lease: _prior, ...lane } = reply.result;
        const { lease: current, ...saved } = shown.result;
        expect(saved).toEqual(lane);
        if (mode === "release") expect(current).toBeUndefined();
        else
          expect(current).toMatchObject({
            generation: Number(claim.result.generation) + 1,
          });
        expect(hasIncompleteMap(reply)).toBe(true);
        expect(calls.filter(advisoryGit)).toEqual([]);
        return;
      }
      expect(reply.result).toEqual(shown.result);
      expect(calls.flat()).not.toContain("ls-remote");
      if (mode === "disjoint") {
        expect(mapWarnings(reply)).toEqual([]);
        expect(calls.filter(advisoryGit).length).toBeGreaterThan(0);
        return;
      }
      const reason =
        mode === "short grant"
          ? "claim lease is too short"
          : "trusted default policy unavailable";
      expect(mapWarnings(reply)).toEqual([
        {
          code: "WORK_FILE_MAP_INCOMPLETE",
          message: `File overlap map incomplete (${reason}). Some overlap may be missing.`,
        },
      ]);
      expect(calls.filter(advisoryGit)).toEqual([]);
    });
  }, 30_000);
