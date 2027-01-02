import { createHash } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GIT_LOCATION_VARIABLES } from "../../../src/adapters/vcs-git/index.ts";
import { foreground } from "../../../src/assembly/agent-config/commands.ts";
import {
  isAncestor,
  type GitRunner,
} from "../../../src/assembly/agent-config/git-sync.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };
import pushInput from "../../../src/blocks/agent-config/schemas/push-input.json" with { type: "json" };
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";

setDefaultTimeout(60_000);

const schemas: Readonly<Record<string, SchemaObject>> = {
  "setup.init": initInput,
  "setup.push": pushInput,
};
const approvalToken = Object.freeze({}) as OwnerApproval;
const approve = () => Promise.resolve(approvalToken);

const MANIFEST = `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
`;

const targetFor = (op: string): McpCandidate => ({
  op,
  admitted: true,
  declaration: manifest.operations[
    op as keyof typeof manifest.operations
  ] as unknown as OperationDeclaration,
  docs: { title: op, summary: `Run ${op}` },
  inputSchema: schemas[op]!,
});

function git(cwd: string, home: string, args: readonly string[]): string {
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env))
    if (GIT_LOCATION_VARIABLES.has(key.toUpperCase()))
      Reflect.deleteProperty(env, key);
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    windowsHide: true,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString()}`,
    );
  return result.stdout.toString();
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-setup-push-ancestor-")),
  );
  const gitHome = join(work, "git-home");
  const bare = join(work, "remote.git");
  const root = join(work, "config");
  const deviceRoot = join(work, "device");
  mkdirSync(gitHome, { recursive: true });
  mkdirSync(root, { recursive: true });
  git(work, gitHome, ["init", "--bare", "-b", "main", bare]);
  writeText(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
      },
    }),
  );
  writeText(join(root, "agent-config.yaml"), MANIFEST);
  writeText(join(root, "instructions/shared/behavior.md"), "First.\n");
  git(root, gitHome, ["init", "-b", "main"]);
  git(root, gitHome, ["config", "user.name", "Test"]);
  git(root, gitHome, ["config", "user.email", "test@example.test"]);
  git(root, gitHome, ["config", "commit.gpgsign", "false"]);
  git(root, gitHome, ["remote", "add", "origin", bare]);

  const run = async (
    op: string,
    input: Record<string, unknown> = {},
    targetRoot = root,
  ): Promise<ResultEnvelope> => {
    const request: InvocationRequest = {
      schemaVersion: "forge.invocation/1",
      requestId: `req-${op}`,
      op,
      input,
      caller: "human",
      context: {
        actor: { kind: "human", id: "owner" },
        device: { id: deviceRoot },
      },
    };
    try {
      return await foreground.get(op)!(request, targetFor(op), {
        root: targetRoot,
        stateRoot: targetRoot,
        manifestRoot: targetRoot,
        deviceRoot,
        attendedApproval: approve,
      });
    } catch (error) {
      if (error instanceof ForgeFailure)
        return {
          ok: false,
          op,
          status: "FAIL",
          error: error.error,
          warnings: [],
        };
      throw error;
    }
  };

  const acceptedRecordPath = (targetRoot = root): string => {
    const key = createHash("sha256")
      .update(JSON.stringify([targetRoot, "origin", "refs/heads/main"]))
      .digest("hex");
    return join(deviceRoot, `agent-config-upstream-${key}.json`);
  };

  const acceptedCommit = (targetRoot = root): string => {
    const parsed = JSON.parse(
      readFileSync(acceptedRecordPath(targetRoot), "utf8"),
    ) as { commit: string };
    return parsed.commit;
  };

  const cleanup = () => rmSync(work, { recursive: true, force: true });

  return {
    work,
    gitHome,
    bare,
    root,
    deviceRoot,
    run,
    acceptedRecordPath,
    acceptedCommit,
    cleanup,
  };
}

test("first push with no record creates the remote branch and records the commit", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first push" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;
    expect(f.acceptedCommit()).toBe(firstCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(firstCommit);
  } finally {
    f.cleanup();
  }
});

test("normal push advances the accepted commit record", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    const second = await f.run("setup.push", { message: "second" });
    expect(second.ok).toBe(true);
    const secondCommit = (second.result as { commit: string }).commit;
    expect(secondCommit).not.toBe(firstCommit);
    expect(f.acceptedCommit()).toBe(secondCommit);
  } finally {
    f.cleanup();
  }
});

function expectFailure(res: ResultEnvelope) {
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("expected failure envelope");
  return res.error;
}

test("push refuses when HEAD is reset before the accepted commit even if fetch sees it", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    const second = await f.run("setup.push", { message: "second" });
    expect(second.ok).toBe(true);
    const secondCommit = (second.result as { commit: string }).commit;

    git(f.root, f.gitHome, ["reset", "--hard", firstCommit]);
    const error = expectFailure(
      await f.run("setup.push", { message: "rewound" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain(secondCommit);
    expect(error.message.toLowerCase()).toContain("accepted commit");
    expect(f.acceptedCommit()).toBe(secondCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(secondCommit);
  } finally {
    f.cleanup();
  }
});

test("push with no commit and no upstream reports both instead of git config failed", async () => {
  const f = fixture();
  try {
    expect((await f.run("setup.init")).ok).toBe(true);
    const error = expectFailure(
      await f.run("setup.push", { message: "no upstream" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).not.toContain("git config failed");
    expect(error.message).toContain("no commit yet");
    expect(error.message).toContain("no upstream branch is set");
  } finally {
    f.cleanup();
  }
});

test("push with a local commit and no upstream reports no upstream and a working push -u hint", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["add", "-A"]);
    git(f.root, f.gitHome, ["commit", "-m", "initial"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const error = expectFailure(
      await f.run("setup.push", { message: "no upstream" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain("no upstream branch set");
    expect(error.repair).toContain("git push -u");
    expect(error.repair).toContain("git branch --set-upstream-to");

    git(f.root, f.gitHome, ["push", "-u", "origin", "HEAD"]);
    const after = await f.run("setup.push", { message: "after upstream" });
    expect(after.ok).toBe(true);
  } finally {
    f.cleanup();
  }
});

test("push refusal leaves git status unchanged with a file already staged", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    const second = await f.run("setup.push", { message: "second" });
    expect(second.ok).toBe(true);
    const secondCommit = (second.result as { commit: string }).commit;

    git(f.root, f.gitHome, ["reset", "--hard", firstCommit]);
    writeText(join(f.root, "instructions/shared/behavior.md"), "Staged.\n");
    git(f.root, f.gitHome, ["add", "instructions/shared/behavior.md"]);
    writeText(
      join(f.root, "instructions/shared/behavior.md"),
      "Staged and unstaged.\n",
    );
    const statusBefore = git(f.root, f.gitHome, [
      "status",
      "--porcelain=v1",
      "-uall",
    ]);

    const error = expectFailure(
      await f.run("setup.push", { message: "rewound with staged" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain(secondCommit);
    expect(error.message.toLowerCase()).toContain("accepted commit");
    expect(git(f.root, f.gitHome, ["status", "--porcelain=v1", "-uall"])).toBe(
      statusBefore,
    );
    expect(f.acceptedCommit()).toBe(secondCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(secondCommit);
  } finally {
    f.cleanup();
  }
});

test("push refuses diverged history and leaves remote untouched", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    const second = await f.run("setup.push", { message: "second" });
    expect(second.ok).toBe(true);
    const secondCommit = (second.result as { commit: string }).commit;

    git(f.root, f.gitHome, ["reset", "--hard", firstCommit]);
    writeText(join(f.root, "instructions/shared/behavior.md"), "Diverged.\n");
    git(f.root, f.gitHome, ["add", "-A"]);
    git(f.root, f.gitHome, ["commit", "-m", "diverged"]);

    const error = expectFailure(
      await f.run("setup.push", { message: "diverged" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message).toContain(secondCommit);
    expect(error.message.toLowerCase()).toContain("accepted commit");
    expect(f.acceptedCommit()).toBe(secondCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(secondCommit);
  } finally {
    f.cleanup();
  }
});

test("push refuses in a shallow clone when the accepted commit is missing", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    expect((await f.run("setup.push", { message: "second" })).ok).toBe(true);

    const shallow = join(f.work, "shallow");
    git(f.work, f.gitHome, [
      "clone",
      "--depth",
      "1",
      "--no-local",
      f.bare,
      shallow,
    ]);
    git(shallow, f.gitHome, ["config", "user.name", "Test"]);
    git(shallow, f.gitHome, ["config", "user.email", "test@example.test"]);
    git(shallow, f.gitHome, ["config", "commit.gpgsign", "false"]);
    expect((await f.run("setup.init", {}, shallow)).ok).toBe(true);

    writeText(join(shallow, "instructions/shared/behavior.md"), "Third.\n");
    const third = await f.run("setup.push", { message: "third" }, shallow);
    expect(third.ok).toBe(true);
    const thirdCommit = (third.result as { commit: string }).commit;

    writeFileSync(
      f.acceptedRecordPath(shallow),
      JSON.stringify({ commit: firstCommit }),
    );
    writeText(join(shallow, "instructions/shared/behavior.md"), "Fourth.\n");
    const statusBefore = git(shallow, f.gitHome, [
      "status",
      "--porcelain=v1",
      "-uall",
    ]);

    const error = expectFailure(
      await f.run("setup.push", { message: "fourth" }, shallow),
    );
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message.toLowerCase()).toContain(
      "could not check git history",
    );
    expect(error.message).toContain(firstCommit);
    expect(error.message).not.toContain(
      "does not build on the accepted commit",
    );
    expect(git(shallow, f.gitHome, ["status", "--porcelain=v1", "-uall"])).toBe(
      statusBefore,
    );
    expect(f.acceptedCommit(shallow)).toBe(firstCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(thirdCommit);
  } finally {
    f.cleanup();
  }
});

test("push refuses on detached HEAD without pushing or changing status", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    writeText(join(f.root, "instructions/shared/behavior.md"), "Second.\n");
    const second = await f.run("setup.push", { message: "second" });
    expect(second.ok).toBe(true);
    const secondCommit = (second.result as { commit: string }).commit;

    git(f.root, f.gitHome, ["checkout", "--detach", firstCommit]);
    writeText(join(f.root, "instructions/shared/behavior.md"), "Staged.\n");
    git(f.root, f.gitHome, ["add", "instructions/shared/behavior.md"]);
    writeText(join(f.root, "instructions/shared/behavior.md"), "Unstaged.\n");
    const statusBefore = git(f.root, f.gitHome, [
      "status",
      "--porcelain=v1",
      "-uall",
    ]);

    const error = expectFailure(
      await f.run("setup.push", { message: "detached" }),
    );
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(error.message.toLowerCase()).toContain("no upstream branch set");
    expect(git(f.root, f.gitHome, ["status", "--porcelain=v1", "-uall"])).toBe(
      statusBefore,
    );
    expect(f.acceptedCommit()).toBe(secondCommit);
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(secondCommit);
  } finally {
    f.cleanup();
  }
});

test("push refuses when git merge-base fails instead of claiming not an ancestor", async () => {
  const f = fixture();
  try {
    git(f.root, f.gitHome, ["config", "branch.main.remote", "origin"]);
    git(f.root, f.gitHome, ["config", "branch.main.merge", "refs/heads/main"]);
    expect((await f.run("setup.init")).ok).toBe(true);

    const first = await f.run("setup.push", { message: "first" });
    expect(first.ok).toBe(true);
    const firstCommit = (first.result as { commit: string }).commit;

    const missingCommit = "0".repeat(40);
    writeFileSync(
      f.acceptedRecordPath(),
      JSON.stringify({ commit: missingCommit }),
    );
    writeText(join(f.root, "instructions/shared/behavior.md"), "Changed.\n");
    const statusBefore = git(f.root, f.gitHome, [
      "status",
      "--porcelain=v1",
      "-uall",
    ]);

    const error = expectFailure(
      await f.run("setup.push", { message: "missing ancestor" }),
    );
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message.toLowerCase()).toContain(
      "could not check git history",
    );
    expect(error.message).toContain("git merge-base");
    expect(error.message).not.toContain(
      "does not build on the accepted commit",
    );
    expect(git(f.root, f.gitHome, ["status", "--porcelain=v1", "-uall"])).toBe(
      statusBefore,
    );
    expect(
      git(f.bare, f.gitHome, ["rev-parse", "refs/heads/main"]).trim(),
    ).toBe(firstCommit);
  } finally {
    f.cleanup();
  }
});

test("isAncestor distinguishes exit code 1 from merge-base errors and timeouts", async () => {
  const ancestor = "a".repeat(40);
  const descendant = "b".repeat(40);
  const runnerFor = (
    exitCode: number | null,
    timedOut: boolean,
  ): GitRunner => ({
    run: () =>
      Promise.resolve({
        exitCode,
        signal: exitCode === null ? "SIGKILL" : null,
        timedOut,
        truncated: false,
        stdout: "",
        stderr: "",
        durationMs: 1,
      }),
  });

  expect(await isAncestor(runnerFor(0, false), ancestor, descendant)).toBe(
    true,
  );
  expect(await isAncestor(runnerFor(1, false), ancestor, descendant)).toBe(
    false,
  );

  for (const [exitCode, timedOut, detail] of [
    [128, false, "exited 128"],
    [null, false, "was killed"],
    [null, true, "timed out"],
  ] as const) {
    let caught: unknown;
    try {
      await isAncestor(runnerFor(exitCode, timedOut), ancestor, descendant);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ForgeFailure);
    const failure = caught as ForgeFailure;
    expect(failure.error.code).toBe("UNAVAILABLE");
    expect(failure.error.message.toLowerCase()).toContain(
      "could not check git history",
    );
    expect(failure.error.message).toContain(detail);
  }
});
