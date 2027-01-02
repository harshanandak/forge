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
  mkdirSync(deviceRoot, { recursive: true });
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
        root,
        stateRoot: root,
        manifestRoot: root,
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

  const acceptedCommit = (): string => {
    const key = createHash("sha256")
      .update(JSON.stringify([root, "origin", "refs/heads/main"]))
      .digest("hex");
    const parsed = JSON.parse(
      readFileSync(
        join(deviceRoot, `agent-config-upstream-${key}.json`),
        "utf8",
      ),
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
