import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  laneCli,
  laneCommands,
  laneGit,
  laneRepository,
} from "../blocks/l7-work/lane-repository-fixture.ts";

export const seededDevice = "lane-seeded-fixture";
export const seededSession = "lane-seeded-builder";

export interface SeededRequest {
  readonly issue: string;
  readonly workspace: string;
  readonly branch: string;
  readonly brief: { readonly path: string; readonly digest: string };
  readonly expectedHead: string;
}

const digest = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function expectedContext(request: SeededRequest) {
  return {
    issue: request.issue,
    workspace: request.workspace,
    branch: request.branch,
    head: request.expectedHead,
    digest: request.brief.digest,
  };
}

export function prepareSeededRepository(
  root: string,
  relativeBrief: string,
  configure?: (config: string) => string,
) {
  return laneRepository(root, relativeBrief, configure ? { configure } : {});
}

const relativeBrief = ".worktrees/briefs/lane.md";
const branch = "feat/inspect";

function fixtureGeneration(value: unknown): number {
  if (typeof value !== "number") throw new Error("Expected a lease generation");
  return value;
}

function fixtureCommand(root: string, repo: string) {
  return (args: string[]) => {
    const reply = laneCli(root, repo, args, seededSession, {
      FORGE_DEVICE_ID: seededDevice,
    });
    if (!reply.ok) throw new Error(JSON.stringify(reply));
    return reply.result;
  };
}

export async function seededCliFixture(
  root: string,
  configure?: (config: string) => string,
  prepare = prepareSeededRepository,
) {
  const { repo } = prepare(root, relativeBrief, configure);
  const commands = await laneCommands(root, repo, seededDevice);
  try {
    const issue = String(
      (
        await commands.good(
          "issue.create",
          { title: "Inspect lane" },
          seededSession,
        )
      ).id,
    );
    const claim = await commands.good(
      "issue.claim",
      { id: issue },
      seededSession,
    );
    const generation = fixtureGeneration(claim.generation);
    const lane = await commands.good(
      "lane.start",
      { id: issue, branch, brief: relativeBrief },
      seededSession,
    );
    return laneFixture(root, repo, issue, generation, lane);
  } finally {
    await commands.dispose();
  }
}

export function cliFixture(
  root: string,
  configure?: (config: string) => string,
  prepare = prepareSeededRepository,
) {
  const { repo } = prepare(root, relativeBrief, configure);
  const forge = fixtureCommand(root, repo);
  const issue = String(
    forge(["issue", "create", "--title", "Inspect lane"]).id,
  );
  const generation = fixtureGeneration(
    forge(["issue", "claim", issue]).generation,
  );
  const lane = forge([
    "lane",
    "start",
    issue,
    "--branch",
    branch,
    "--brief",
    relativeBrief,
  ]);
  return laneFixture(root, repo, issue, generation, lane);
}

function laneFixture(
  root: string,
  repo: string,
  issue: string,
  generation: number,
  lane: Record<string, unknown>,
) {
  const forge = fixtureCommand(root, repo);
  const path = String(lane.brief);
  const workspace = String(lane.worktree);
  const request: SeededRequest = {
    issue,
    brief: { path, digest: digest(readFileSync(path)) },
    workspace,
    branch,
    expectedHead: laneGit(["rev-parse", "HEAD"], workspace),
  };
  let gitDirectory: string | undefined;
  const snapshot = () => ({
    registry: readFileSync(join(repo, ".git", "forge-lanes.json"), "utf8"),
    brief: readFileSync(path),
    index: readFileSync(
      join(
        (gitDirectory ??= laneGit(
          ["rev-parse", "--absolute-git-dir"],
          workspace,
        )),
        "index",
      ),
    ),
    refs: laneGit(["show-ref"], repo),
    branch: laneGit(["symbolic-ref", "HEAD"], workspace),
    status: laneGit(
      ["--no-optional-locks", "status", "--porcelain"],
      workspace,
    ),
    issue: forge(["issue", "show", issue]),
  });
  const head = () => laneGit(["rev-parse", "HEAD"], workspace);
  return {
    repo,
    request,
    snapshot,
    head,
    forge,
    generation,
  };
}
