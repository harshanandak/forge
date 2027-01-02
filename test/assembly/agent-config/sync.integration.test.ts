import { grantCommand } from "../../../src/assembly/grant-command.ts";
import { generateKeyPairSync } from "node:crypto";
import { signBundlePin } from "../../../src/blocks/agent-config/trust.ts";
import rollbackInput from "../../../src/blocks/agent-config/schemas/rollback-input.json" with { type: "json" };
import * as os from "node:os";
import { olderGit } from "./older-git.ts";
import {
  readAppliedState,
  readDeviceTrust,
  readApplyJournal,
  writeApplyJournal,
  withAgentConfigLock,
} from "../../../src/assembly/agent-config/trust-store.ts";
import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { GIT_LOCATION_VARIABLES } from "../../../src/adapters/vcs-git/index.ts";
import { createAssembly, localContext } from "../../../src/assembly/index.ts";
import type { McpCandidate } from "../../../src/contract/mcp.ts";
import type { SchemaObject } from "../../../src/contract/schema.ts";
import type { OwnerApproval } from "../../../src/core/trust/index.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../../src/generated/types.ts";
import manifest from "../../../src/blocks/agent-config/forge.block.json" with { type: "json" };
import { relay } from "../../fixtures/owner-approval.ts";
import { copySeededRoot } from "../../seed-copy.ts";
import initInput from "../../../src/blocks/agent-config/schemas/init-input.json" with { type: "json" };
import pullInput from "../../../src/blocks/agent-config/schemas/pull-input.json" with { type: "json" };
import pushInput from "../../../src/blocks/agent-config/schemas/push-input.json" with { type: "json" };
import trustInput from "../../../src/blocks/agent-config/schemas/trust-input.json" with { type: "json" };

setDefaultTimeout(60_000);

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const schemas: Readonly<Record<string, SchemaObject>> = {
  "setup.rollback": rollbackInput,
  "setup.init": initInput,
  "setup.trust": trustInput,
  "setup.pull": pullInput,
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

function abortWhenHeadMoves(head: () => string, from: string): AbortSignal {
  const { signal } = new AbortController();
  Object.defineProperty(signal, "aborted", { get: () => head() !== from });
  return signal;
}

type WorldTemplate = {
  work: string;
  bare: string;
  checkout: string;
  remoteUrl: string;
  seedSha: string;
};

const worldTemplates = new Map<string, WorldTemplate>();

afterAll(() => {
  for (const template of worldTemplates.values())
    rmSync(template.work, { recursive: true, force: true });
  worldTemplates.clear();
});

function getWorldTemplate(
  subdirectory: string,
  endings: string,
): WorldTemplate {
  const key = `${subdirectory}\0${endings}`;
  const cached = worldTemplates.get(key);
  if (cached) return cached;
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-sync-tpl-")),
  );
  const gitHome = join(work, "git-home");
  const bare = join(work, "remote.git");
  const seed = join(work, "seed");
  const checkout = join(work, "template-checkout");
  mkdirSync(gitHome);
  git(work, gitHome, ["init", "--bare", "-b", "main", bare]);
  mkdirSync(seed);
  const config = join(seed, subdirectory);
  writeText(
    join(config, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        "agent-config": { source: { builtin: "forge/agent-config" } },
      },
    }),
  );
  writeText(join(config, "agent-config.yaml"), MANIFEST);
  writeText(join(config, "instructions/shared/behavior.md"), "Be direct.\n");
  if (endings === "attributes")
    writeText(join(seed, ".gitattributes"), "* text=auto eol=crlf\n");
  if (endings && subdirectory) writeText(join(seed, "outside.md"), "first\n");
  git(seed, gitHome, ["init", "-b", "main"]);
  git(seed, gitHome, ["config", "user.name", "Seed"]);
  git(seed, gitHome, ["config", "user.email", "seed@example.test"]);
  git(seed, gitHome, ["config", "commit.gpgsign", "false"]);
  git(seed, gitHome, ["add", "-A"]);
  git(seed, gitHome, ["commit", "-m", "seed"]);
  git(seed, gitHome, ["remote", "add", "origin", bare]);
  git(seed, gitHome, ["push", "-u", "origin", "main"]);
  const seedSha = git(seed, gitHome, ["rev-parse", "HEAD"]).trim();
  git(work, gitHome, [
    "clone",
    "--no-hardlinks",
    ...(endings === "auto" ? ["-c", "core.autocrlf=true"] : []),
    bare,
    checkout,
  ]);
  git(checkout, gitHome, ["config", "user.name", "__FORGE_USER__"]);
  git(checkout, gitHome, ["config", "user.email", "__FORGE_EMAIL__"]);
  git(checkout, gitHome, ["config", "commit.gpgsign", "false"]);
  if (existsSync(join(checkout, ".git/objects/info/alternates")))
    throw new Error("Template checkout must not reference alternates");
  const remoteUrl = git(checkout, gitHome, [
    "config",
    "--get",
    "remote.origin.url",
  ]).trim();
  const template: WorldTemplate = { work, bare, checkout, remoteUrl, seedSha };
  worldTemplates.set(key, template);
  return template;
}

function world(subdirectory = "", source = false, endings = "") {
  const template = getWorldTemplate(subdirectory, endings);
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-sync-")),
  );
  const gitHome = join(work, "git-home");
  const bare = join(work, "remote.git");
  mkdirSync(gitHome);
  mkdirSync(bare);
  copySeededRoot(template.bare, bare);
  const seedSha = template.seedSha;

  const bareMainSha = (): string | undefined => {
    const loose = join(bare, "refs/heads/main");
    if (existsSync(loose)) {
      const value = readFileSync(loose, "utf8").trim();
      return value.startsWith("ref:") ? undefined : value;
    }
    const packed = join(bare, "packed-refs");
    if (!existsSync(packed)) return undefined;
    for (const line of readFileSync(packed, "utf8").split(/\r?\n/)) {
      const match = /^([0-9a-f]{40,64}) refs\/heads\/main$/.exec(line);
      if (match) return match[1];
    }
    return undefined;
  };

  const laptop = (name: string, device = name, clone = false) => {
    const checkout = join(work, name, "config");
    const root = join(checkout, subdirectory);
    const home = join(work, name, "home");
    const deviceRoot = join(work, device, "device");
    mkdirSync(home, { recursive: true });
    if (!clone && bareMainSha() === seedSha) {
      mkdirSync(checkout, { recursive: true });
      copySeededRoot(template.checkout, checkout);
      const configPath = join(checkout, ".git/config");
      const rewritten = readFileSync(configPath, "utf8")
        .replace(
          `url = ${template.remoteUrl}`,
          `url = ${bare.replaceAll("\\", "/")}`,
        )
        .replace("__FORGE_USER__", name)
        .replace("__FORGE_EMAIL__", `${name}@example.test`);
      if (
        rewritten.includes(template.work) ||
        rewritten.includes(template.work.replaceAll("\\", "/"))
      )
        throw new Error("Copied git config still references template");
      writeFileSync(configPath, rewritten);
    } else {
      git(work, gitHome, [
        "clone",
        ...(endings === "auto" ? ["-c", "core.autocrlf=true"] : []),
        bare,
        checkout,
      ]);
      git(root, gitHome, ["config", "user.name", name]);
      git(root, gitHome, ["config", "user.email", `${name}@example.test`]);
      git(root, gitHome, ["config", "commit.gpgsign", "false"]);
    }

    const run = async (
      op: string,
      input: Record<string, unknown> = {},
      approval?: (
        ask: string,
        display?: string,
      ) => Promise<OwnerApproval | undefined>,
      signal?: AbortSignal,
      configRoot = root,
      caller: InvocationRequest["caller"] = "human",
    ): Promise<ResultEnvelope> => {
      const { foreground } = (
        source
          ? await import("../../../src/assembly/agent-config/commands.ts")
          : await import(
              new URL(
                "../../../dist/src/assembly/agent-config/commands.js",
                import.meta.url,
              ).href
            )
      ) as typeof import("../../../src/assembly/agent-config/commands.ts");
      const { ForgeFailure } = (
        source
          ? await import("../../../src/contract/failure.ts")
          : await import(
              new URL("../../../dist/src/contract/failure.js", import.meta.url)
                .href
            )
      ) as typeof import("../../../src/contract/failure.ts");

      const request: InvocationRequest = {
        schemaVersion: "forge.invocation/1",
        requestId: `req-${op}`,
        op,
        input,
        caller,
        context: {
          actor: { kind: "human", id: "owner" },
          device: { id: deviceRoot },
        },
      };
      try {
        return await foreground.get(op)!(
          request,
          targetFor(op),
          {
            root: configRoot,
            stateRoot: configRoot,
            manifestRoot: configRoot,
            deviceRoot,
            ...(approval ? { attendedApproval: approval } : {}),
          },
          signal,
        );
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

    const cli = (...args: readonly string[]) => {
      const node = Bun.which("node");
      if (!node) throw new Error("Node is required");
      const { exitCode, stdout } = Bun.spawnSync(
        [node, bin, ...args, "--json"],
        {
          cwd: root,
          env: {
            ...process.env,
            HOME: home,
            TMPDIR: work,
            TMP: work,
            TEMP: work,
            USERPROFILE: home,
            FORGE_DEVICE_ROOT: deviceRoot,
            FORGE_DAEMON: "0",
          },
          windowsHide: true,
        },
      );
      return {
        exitCode,
        envelope: JSON.parse(stdout.toString()) as ResultEnvelope,
      };
    };

    return {
      root,
      home,
      deviceRoot,
      run,
      cli,
      cliApply: () => cli("setup", "apply", "--non-interactive"),
      head: () => git(root, gitHome, ["rev-parse", "HEAD"]).trim(),
      writeConfig: (path: string, text: string) =>
        writeText(join(root, path), text),
    };
  };

  return {
    work,
    gitHome,
    seedSha,
    laptop,
    headOfBare: () =>
      git(work, gitHome, [`--git-dir=${bare}`, "rev-parse", "HEAD"]).trim(),
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("setup push then pull then trust then apply syncs between devices and pull activates nothing", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");

  a.writeConfig("instructions/shared/behavior.md", "Be direct and brief.\n");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  const pushed = await a.run(
    "setup.push",
    { message: "Tighten behavior" },
    approve,
  );
  expect(pushed).toMatchObject({
    ok: true,
    result: { commit: a.head(), committed: true, pushed: true },
  });
  expect(w.headOfBare()).toBe(a.head());

  const repushed = await a.run(
    "setup.push",
    { message: "Nothing new" },
    approve,
  );
  expect(repushed).toMatchObject({
    ok: true,
    result: { commit: a.head(), committed: false, pushed: true },
  });

  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  const pulled = await b.run("setup.pull");
  expect(pulled).toMatchObject({
    ok: true,
    result: { before: w.seedSha, after: a.head(), changed: true },
  });
  expect(
    readFileSync(join(b.root, "instructions/shared/behavior.md"), "utf8"),
  ).toBe("Be direct and brief.\n");
  expect(existsSync(join(b.home, ".claude/AGENTS.md"))).toBe(false);
  expect(existsSync(join(b.deviceRoot, "agent-config-applied.json"))).toBe(
    false,
  );
  expect(existsSync(join(b.deviceRoot, "agent-config-journal.json"))).toBe(
    false,
  );

  expect(await b.run("setup.pull")).toMatchObject({
    ok: true,
    result: { before: a.head(), after: a.head(), changed: false },
  });

  expect((await b.run("setup.trust", {}, approve)).ok).toBe(true);
  const applied = b.cliApply();
  expect(applied.exitCode).toBe(0);
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: { kind: "agent-config.changed", profile: "personal" },
  });
  expect(readFileSync(join(b.home, ".claude/AGENTS.md"), "utf8")).toContain(
    "Be direct and brief.",
  );
});

test("setup pull checks the profile in the configuration subdirectory even when a root manifest exists", async () => {
  using w = world("nested");
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "Nested update.\n");
  git(a.root, w.gitHome, ["commit", "-am", "same profile"]);
  git(a.root, w.gitHome, ["push"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: true,
    result: { after: a.head(), changed: true },
  });
  const before = b.head();
  writeText(join(dirname(a.root), "agent-config.yaml"), MANIFEST);
  a.writeConfig(
    "agent-config.yaml",
    MANIFEST.replace("name: personal", "name: work"),
  );
  git(dirname(a.root), w.gitHome, ["add", "-A"]);
  git(a.root, w.gitHome, ["commit", "-m", "switch nested profile"]);
  git(a.root, w.gitHome, ["push"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(before);
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
}, 60_000);

test("setup pull refuses an upstream profile switch before changing HEAD, index or worktree", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig(
    "agent-config.yaml",
    MANIFEST.replace("name: personal", "name: work"),
  );
  git(a.root, w.gitHome, ["commit", "-am", "switch profile"]);
  git(a.root, w.gitHome, ["push"]);
  const tree = git(b.root, w.gitHome, ["write-tree"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(w.seedSha);
  expect(git(b.root, w.gitHome, ["write-tree"])).toBe(tree);
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
  expect(readFileSync(join(b.root, "agent-config.yaml"), "utf8")).toBe(
    MANIFEST,
  );
}, 60_000);

test("setup push accepts an explicitly disabled Markdown filter", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig(".gitattributes", "*.md -filter\n");
  const path = "instructions/shared/behavior.md";
  a.writeConfig(path, "Push without filtering.\n");
  expect(
    await a.run("setup.push", { message: "disabled filter" }, approve),
  ).toMatchObject({ ok: true, result: { committed: true, pushed: true } });
  expect(w.headOfBare()).toBe(a.head());
  expect(git(a.root, w.gitHome, ["show", `HEAD:${path}`])).toBe(
    "Push without filtering.\n",
  );
}, 60_000);

test("setup push refuses a nested clean filter before staging configuration files", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  const path = "instructions/shared/behavior.md";
  a.writeConfig(path, "Edited locally.\n");
  git(a.root, w.gitHome, [
    "config",
    "filter.rewrite.clean",
    "git hash-object --stdin",
  ]);
  const tree = git(a.root, w.gitHome, ["write-tree"]);
  const duringApproval = () => {
    a.writeConfig(".gitattributes", path + " filter=rewrite\n");
    return Promise.resolve(approvalToken);
  };
  expect(
    await a.run("setup.push", { message: "filtered" }, duringApproval),
  ).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter rewrite on a configuration path can change staged content. Remove the filter before pushing.",
    },
  });
  expect(a.head()).toBe(w.seedSha);
  expect(w.headOfBare()).toBe(w.seedSha);
  expect(git(a.root, w.gitHome, ["write-tree"])).toBe(tree);
  expect(readFileSync(join(a.root, path), "utf8")).toBe("Edited locally.\n");
}, 60_000);

test("setup pull refuses a checkout filter on a configuration path before merging", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "Filtered upstream.\n");
  git(a.root, w.gitHome, ["commit", "-am", "upstream change"]);
  git(a.root, w.gitHome, ["push"]);
  writeText(
    join(b.root, ".git/info/attributes"),
    "agent-config.yaml filter=scrub\n",
  );
  git(b.root, w.gitHome, ["config", "filter.scrub.smudge", "cat"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter scrub on a configuration path can change checked-out content. Remove the filter before pulling.",
    },
  });
  expect(b.head()).toBe(w.seedSha);
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
}, 60_000);

test("setup push and pull refuse a filter named unset when its driver is configured", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig(".gitattributes", "agent-config.yaml filter=unset\n");
  git(a.root, w.gitHome, ["config", "filter.unset.smudge", "cat"]);
  const aHead = a.head();
  expect(
    await a.run("setup.push", { message: "named unset" }, approve),
  ).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter unset on a configuration path can change staged content. Remove the filter before pushing.",
    },
  });
  expect(a.head()).toBe(aHead);
  a.writeConfig("instructions/shared/behavior.md", "Upstream change.\n");
  git(a.root, w.gitHome, [
    "commit",
    "-m",
    "upstream change",
    "--",
    "instructions/shared/behavior.md",
  ]);
  git(a.root, w.gitHome, ["push"]);
  writeText(
    join(b.root, ".git/info/attributes"),
    "agent-config.yaml filter=unset\n",
  );
  git(b.root, w.gitHome, ["config", "filter.unset.smudge", "cat"]);
  const bHead = b.head();
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter unset on a configuration path can change checked-out content. Remove the filter before pulling.",
    },
  });
  expect(b.head()).toBe(bHead);
}, 60_000);

test("setup pull proceeds when a path disables its filter and no driver is configured", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "Unfiltered upstream.\n");
  git(a.root, w.gitHome, ["commit", "-am", "upstream change"]);
  git(a.root, w.gitHome, ["push"]);
  writeText(
    join(b.root, ".git/info/attributes"),
    "agent-config.yaml -filter\n",
  );
  expect(await b.run("setup.pull")).toMatchObject({
    ok: true,
    result: { before: w.seedSha, after: a.head(), changed: true },
  });
  expect(b.head()).toBe(a.head());
}, 60_000);

test("setup pull refuses a checkout filter added by the upstream commit before merging", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig(".gitattributes", "agent-config.yaml filter=scrub\n");
  a.writeConfig("instructions/shared/behavior.md", "Filtered upstream.\n");
  git(a.root, w.gitHome, ["add", "-A"]);
  git(a.root, w.gitHome, ["commit", "-m", "filtered attributes"]);
  git(a.root, w.gitHome, ["push"]);
  git(b.root, w.gitHome, ["config", "filter.scrub.smudge", "cat"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter scrub on a configuration path can change checked-out content. Remove the filter before pulling.",
    },
  });
  expect(b.head()).toBe(w.seedSha);
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
}, 60_000);

test("setup pull refuses a configuration path added under an upstream filtered pattern", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig(".gitattributes", "mcp/** filter=scrub\n");
  a.writeConfig("mcp/server.json", "{}\n");
  git(a.root, w.gitHome, ["add", "-A"]);
  git(a.root, w.gitHome, ["commit", "-m", "filtered mcp path"]);
  git(a.root, w.gitHome, ["push"]);
  git(b.root, w.gitHome, ["config", "filter.scrub.smudge", "cat"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      message:
        "Git filter scrub on a configuration path can change checked-out content. Remove the filter before pulling.",
    },
  });
  expect(b.head()).toBe(w.seedSha);
}, 60_000);

test("setup pull refuses a dirty tree and diverged history with INPUT_CONFLICT and leaves HEAD unchanged", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);

  a.writeConfig("instructions/shared/behavior.md", "From laptop A.\n");
  expect((await a.run("setup.push", { message: "A change" }, approve)).ok).toBe(
    true,
  );

  b.writeConfig("instructions/shared/behavior.md", "From laptop B.\n");
  const dirtyHead = b.head();
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(dirtyHead);

  git(b.root, w.gitHome, ["add", "-A"]);
  git(b.root, w.gitHome, ["commit", "-m", "B diverges"]);
  const divergedHead = b.head();
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(divergedHead);
  expect(
    readFileSync(join(b.root, "instructions/shared/behavior.md"), "utf8"),
  ).toBe("From laptop B.\n");
});

test("setup push refuses a bundle containing a secret before creating any commit", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  const secret = `ghp_${"a1B2".repeat(9)}`;
  a.writeConfig(
    "instructions/shared/behavior.md",
    `Use ${secret} carefully.\n`,
  );
  const aHead = a.head();
  const bareHead = w.headOfBare();
  const refused = await a.run("setup.push", { message: "leak" }, approve);
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_INVALID",
      observed: {
        problems: [
          { code: "SECRET_FOUND", path: "instructions/shared/behavior.md" },
        ],
      },
    },
  });
  expect(JSON.stringify(refused)).not.toContain(secret);
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(bareHead);
  expect(git(a.root, w.gitHome, ["status", "--porcelain"])).toContain(
    "instructions/shared/behavior.md",
  );
});

test("setup push without attended approval refuses and creates no commit", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  a.writeConfig(
    "instructions/shared/behavior.md",
    "Changed without approval.\n",
  );
  const aHead = a.head();
  expect(await a.run("setup.push", { message: "no approval" })).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(aHead);
});

test("setup pull and push refuse an unbound profile and an uninitialized device", async () => {
  using w = world();
  const b = w.laptop("laptop-b");
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);

  const manifestPath = join(b.root, "agent-config.yaml");
  writeFileSync(
    manifestPath,
    readFileSync(manifestPath, "utf8").replace("name: personal", "name: work"),
  );
  const bHead = b.head();
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(
    await b.run("setup.push", { message: "wrong profile" }, approve),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(bHead);

  const c = w.laptop("laptop-c");
  expect(await c.run("setup.pull")).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });
  expect(
    await c.run("setup.push", { message: "uninitialized" }, approve),
  ).toMatchObject({
    ok: false,
    error: { code: "CONTEXT_MISSING" },
  });
});

test("setup push refuses unrelated staged files outside the configuration paths and leaves both heads unchanged", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  a.writeConfig("instructions/shared/behavior.md", "Be direct and brief.\n");
  a.writeConfig("notes.txt", "Unrelated work.\n");
  git(a.root, w.gitHome, ["add", "--", "notes.txt"]);
  const aHead = a.head();
  const bareHead = w.headOfBare();
  const refused = await a.run(
    "setup.push",
    { message: "mixed index" },
    approve,
  );
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_CONFLICT",
      observed: { unrelatedStagedCount: 1 },
    },
  });
  expect(JSON.stringify(refused)).not.toContain("notes.txt");
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(bareHead);
  expect(git(a.root, w.gitHome, ["diff", "--cached", "--name-only"])).toContain(
    "notes.txt",
  );
});

test("setup push refuses an unrelated file staged during approval and leaves both heads unchanged", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  a.writeConfig("instructions/shared/behavior.md", "Be direct and brief.\n");
  const duringApproval = () => {
    a.writeConfig("notes.txt", "Unrelated work.\n");
    git(a.root, w.gitHome, ["add", "--", "notes.txt"]);
    return Promise.resolve(approvalToken);
  };
  const aHead = a.head();
  const bareHead = w.headOfBare();
  expect(
    await a.run("setup.push", { message: "late stage" }, duringApproval),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT", observed: { unrelatedStagedCount: 1 } },
  });
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(bareHead);
  expect(
    git(a.root, w.gitHome, ["diff", "--cached", "--name-only"]).trim(),
  ).toBe("notes.txt");
});

test("setup push refuses a secret written during approval, commits nothing and leaves no configuration paths staged", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  const secret = `ghp_${"a1B2".repeat(9)}`;
  const duringApproval = () => {
    a.writeConfig(
      "instructions/shared/behavior.md",
      `Use ${secret} carefully.\n`,
    );
    return Promise.resolve(approvalToken);
  };
  const aHead = a.head();
  const bareHead = w.headOfBare();
  const refused = await a.run(
    "setup.push",
    { message: "changed during approval" },
    duringApproval,
  );
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "INPUT_INVALID",
      observed: {
        problems: [
          { code: "SECRET_FOUND", path: "instructions/shared/behavior.md" },
        ],
      },
    },
  });
  expect(JSON.stringify(refused)).not.toContain(secret);
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(bareHead);
  expect(
    git(a.root, w.gitHome, ["diff", "--cached", "--name-only"]).trim(),
  ).toBe("");
});

test("setup push refuses a profile switched during approval and leaves no configuration paths staged", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  const manifestPath = join(a.root, "agent-config.yaml");
  const duringApproval = () => {
    writeFileSync(
      manifestPath,
      readFileSync(manifestPath, "utf8").replace(
        "name: personal",
        "name: work",
      ),
    );
    return Promise.resolve(approvalToken);
  };
  const aHead = a.head();
  const bareHead = w.headOfBare();
  expect(
    await a.run("setup.push", { message: "profile switch" }, duringApproval),
  ).toMatchObject({ ok: false, error: { code: "INPUT_CONFLICT" } });
  expect(a.head()).toBe(aHead);
  expect(w.headOfBare()).toBe(bareHead);
  expect(
    git(a.root, w.gitHome, ["diff", "--cached", "--name-only"]).trim(),
  ).toBe("");
});

test("setup push ignores inherited GIT_DIR and GIT_WORK_TREE that point at another checkout", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "Stay in this repo.\n");

  const bHead = b.head();
  b.writeConfig("notes.txt", "Other index.\n");
  git(b.root, w.gitHome, ["add", "notes.txt"]);
  const saved = {
    dir: process.env.GIT_DIR,
    tree: process.env.GIT_WORK_TREE,
    index: process.env.GIT_INDEX_FILE,
  };
  process.env.GIT_DIR = join(b.root, ".git");
  process.env.GIT_WORK_TREE = b.root;
  process.env.GIT_INDEX_FILE = join(b.root, ".git", "index");
  try {
    expect(git(a.root, w.gitHome, ["diff", "--cached", "--name-only"])).toBe(
      "",
    );
    expect(git(a.root, w.gitHome, ["status", "--porcelain"])).toContain(
      "behavior.md",
    );
    expect(
      git(a.root, w.gitHome, ["rev-parse", "--show-toplevel"]).trim(),
    ).toBe(a.root.replaceAll("\\", "/"));
    expect(
      await a.run("setup.push", { message: "location vars" }, approve),
    ).toMatchObject({ ok: true, result: { committed: true, pushed: true } });
  } finally {
    if (saved.index === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = saved.index;
    if (saved.dir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved.dir;
    if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = saved.tree;
  }
  expect(w.headOfBare()).toBe(a.head());
  expect(b.head()).toBe(bHead);
});

test("setup push reports the local commit when the push step fails and a retry uploads it", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "Keep the receipt.\n");

  const bareHead = w.headOfBare();
  const origin = git(a.root, w.gitHome, ["remote", "get-url", "origin"]).trim();
  git(a.root, w.gitHome, [
    "remote",
    "set-url",
    "--push",
    "origin",
    join(w.work, "missing.git"),
  ]);
  const failed = await a.run("setup.push", { message: "offline" }, approve);
  expect(a.head()).not.toBe(bareHead);
  expect(failed).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      observed: { commit: a.head(), committed: true, pushed: false },
    },
  });
  expect(w.headOfBare()).toBe(bareHead);

  git(a.root, w.gitHome, ["remote", "set-url", "--push", "origin", origin]);
  expect(
    await a.run("setup.push", { message: "online" }, approve),
  ).toMatchObject({
    ok: true,
    result: { commit: a.head(), committed: false, pushed: true },
  });
  expect(w.headOfBare()).toBe(a.head());
});

test("setup push cancelled after the commit reports committed with the after sha and a rerun uploads it without a second commit", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  a.writeConfig("instructions/shared/behavior.md", "Be direct and brief.\n");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);

  const before = a.head();
  const cancelled = await a.run(
    "setup.push",
    { message: "Tighten behavior" },
    approve,
    abortWhenHeadMoves(a.head, before),
  );
  const committedHead = a.head();
  expect(committedHead).not.toBe(before);
  expect(cancelled).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      observed: {
        before,
        after: committedHead,
        committed: true,
        uncertain: false,
      },
    },
  });
  expect(w.headOfBare()).toBe(w.seedSha);

  expect(
    await a.run("setup.push", { message: "Tighten behavior" }, approve),
  ).toMatchObject({
    ok: true,
    result: { commit: committedHead, committed: false, pushed: true },
  });
  expect(a.head()).toBe(committedHead);
  expect(w.headOfBare()).toBe(committedHead);
});

test("setup pull cancelled after the fast-forward reports changed with the after sha and a rerun converges", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  a.writeConfig("instructions/shared/behavior.md", "Be direct and brief.\n");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect(
    (await a.run("setup.push", { message: "Tighten behavior" }, approve)).ok,
  ).toBe(true);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);

  const before = b.head();
  const cancelled = await b.run(
    "setup.pull",
    {},
    undefined,
    abortWhenHeadMoves(b.head, before),
  );
  const pulledHead = b.head();
  expect(pulledHead).toBe(a.head());
  expect(cancelled).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      observed: {
        before,
        after: pulledHead,
        changed: true,
        uncertain: false,
      },
    },
  });

  expect(await b.run("setup.pull")).toMatchObject({
    ok: true,
    result: { before: pulledHead, after: pulledHead, changed: false },
  });
});

test("two-home sync matches skills, hooks and workflows across A and B including removals", async () => {
  const listFiles = (dir: string, prefix = ""): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, {
      withFileTypes: true,
    })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory())
        out.push(...listFiles(join(dir, entry.name), rel));
      else out.push(rel);
    }
    return out.sort();
  };

  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  a.writeConfig(
    "agent-config.yaml",
    `schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  workflows: [workflows/dispatch.ts]
  hooks: [hooks/guard.js]
`,
  );
  a.writeConfig(
    "skills/alpha/SKILL.md",
    "---\nname: alpha\ndescription: Alpha skill.\n---\nAlpha.\n",
  );
  a.writeConfig(
    "skills/beta/SKILL.md",
    "---\nname: beta\ndescription: Beta skill.\n---\nBeta.\n",
  );
  a.writeConfig("workflows/dispatch.ts", "export const run = true;\n");
  a.writeConfig("hooks/guard.js", "export const guard = true;\n");

  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await a.run("setup.trust", {}, approve)).ok).toBe(true);
  expect(a.cliApply().exitCode).toBe(0);
  expect(
    (
      await a.run(
        "setup.push",
        { message: "Add skills, hook and workflow" },
        approve,
      )
    ).ok,
  ).toBe(true);

  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.pull")).ok).toBe(true);
  expect((await b.run("setup.trust", {}, approve)).ok).toBe(true);
  expect(b.cliApply().exitCode).toBe(0);

  expect(listFiles(b.home)).toEqual(listFiles(a.home));
  expect(listFiles(a.home)).toContain(".claude/skills/alpha/SKILL.md");
  expect(listFiles(a.home)).toContain(".claude/skills/beta/SKILL.md");
  expect(listFiles(a.home)).toContain(".agents/skills/alpha/SKILL.md");
  expect(listFiles(a.home)).toContain(".agents/skills/beta/SKILL.md");
  expect(listFiles(a.home)).toContain(".agents/hooks/guard.js");
  expect(listFiles(a.home)).toContain(".t3/workflows/dispatch.ts");

  rmSync(join(a.root, "skills/beta"), { recursive: true, force: true });
  expect((await a.run("setup.trust", {}, approve)).ok).toBe(true);
  expect(a.cliApply().exitCode).toBe(0);
  expect(
    (await a.run("setup.push", { message: "Remove beta skill" }, approve)).ok,
  ).toBe(true);

  expect((await b.run("setup.pull")).ok).toBe(true);
  expect((await b.run("setup.trust", {}, approve)).ok).toBe(true);
  expect(b.cliApply().exitCode).toBe(0);

  expect(listFiles(b.home)).toEqual(listFiles(a.home));
  expect(listFiles(b.home)).not.toContain(".claude/skills/beta/SKILL.md");
  expect(listFiles(b.home)).not.toContain(".agents/skills/beta/SKILL.md");
  expect(listFiles(b.home)).toContain(".claude/skills/alpha/SKILL.md");
  expect(listFiles(b.home)).toContain(".agents/skills/alpha/SKILL.md");
}, 60_000);

test("a synced block list shows what a second device has not approved and never approves it", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const b = w.laptop("laptop-b");
  const project = join(w.work, "project");
  const block = join(project, "sample");
  cpSync(resolve(import.meta.dirname, "../../../examples/hello-block"), block, {
    recursive: true,
  });
  const declared = join(block, "forge.block.json");
  writeFileSync(
    declared,
    readFileSync(declared, "utf8").replace(
      '"effects": []',
      '"effects": ["files:read"]',
    ),
  );
  writeText(
    join(project, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: { sample: { source: { path: "./sample" } } },
    }),
  );
  const onDevice = async (
    deviceRoot: string,
    run: (
      call: (op: string, input?: unknown) => Promise<ResultEnvelope>,
      digest: string,
    ) => Promise<void>,
  ) => {
    const assembly = await createAssembly({
      root: project,
      deviceRoot,
      providers: { env: {} },
    });
    try {
      const call = (op: string, input: unknown = {}) =>
        assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: op,
          op,
          input,
          caller: "human",
          context: localContext(assembly, { kind: "human", id: "test" }),
        });
      const found = await call("block.reconcile");
      const { blocks } = found.result as { blocks: { digest: string }[] };
      await run(call, blocks[0]!.digest);
    } finally {
      await assembly.close();
    }
  };
  const entry = {
    id: "example.org/hello",
    package: "@example/hello-block",
    version: "1.0.0",
  };
  const writeList = (digest: string, version = entry.version) =>
    a.writeConfig(
      "blocks/optional.json",
      JSON.stringify({
        schemaVersion: "forge.agent-config-blocks/1",
        blocks: [{ ...entry, version, digest, effects: ["files:read"] }],
      }),
    );
  const listedOn = (device: typeof a) =>
    (device.cli("setup", "check").envelope.result as { blocks: unknown })
      .blocks;

  await onDevice(b.deviceRoot, async (call, digest) => {
    expect(await relay(call, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
    expect(
      await relay(call, "config.grant", { digest, effects: ["files:read"] }),
    ).toMatchObject({ ok: true });
  });
  writeText(
    join(block, "index.cjs"),
    `${readFileSync(join(block, "index.cjs"), "utf8")}// next version\n`,
  );
  let digest = "";
  await onDevice(a.deviceRoot, (_call, found) => {
    digest = found;
    return Promise.resolve();
  });

  a.writeConfig(
    "agent-config.yaml",
    `${MANIFEST}  blocks: blocks/optional.json\n`,
  );
  writeList(digest);
  a.writeConfig("blocks/local/index.cjs", "module.exports = {};\n");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await a.run("setup.trust", {}, approve)).ok).toBe(true);
  const admit = `npx forge block admit ${digest}`;
  const grant = grantCommand(digest, ["files:read"]);
  const before = existsSync(join(a.deviceRoot, "trust.sqlite"));
  const applied = a.cliApply();
  expect(applied.envelope).toMatchObject({
    ok: true,
    result: {
      notices: [
        {
          code: "MANUAL_STEP",
          harness: "all",
          flag: "blocks",
          instruction: expect.stringContaining(
            `"example.org/hello" from "@example/hello-block@1.0.0": \`npx forge block add @example/hello-block\`, \`${admit}\`, \`${grant}\``,
          ) as string,
        },
      ],
    },
  });
  expect(existsSync(join(a.deviceRoot, "trust.sqlite"))).toBe(before);
  expect(
    (await a.run("setup.push", { message: "List blocks" }, approve)).ok,
  ).toBe(true);
  expect(git(a.root, w.gitHome, ["ls-files", "blocks"])).toBe(
    "blocks/optional.json\n",
  );

  const trustFile = join(b.deviceRoot, "trust.sqlite");
  const trustBytes = readFileSync(trustFile);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.pull")).ok).toBe(true);
  const missing = {
    ...entry,
    digest,
    state: "admission_required",
    missingEffects: ["files:read"],
  };
  expect(listedOn(b)).toEqual([missing]);
  expect((await b.run("setup.trust", {}, approve)).ok).toBe(true);
  expect(b.cliApply().exitCode).toBe(0);
  expect(listedOn(b)).toEqual([missing]);
  expect(readFileSync(trustFile)).toEqual(trustBytes);

  await onDevice(b.deviceRoot, async (call) => {
    expect(await relay(call, "block.admit", { digest })).toMatchObject({
      ok: true,
    });
  });
  expect(listedOn(b)).toEqual([{ ...missing, state: "grants_required" }]);
  expect(b.cliApply().envelope).toMatchObject({
    result: {
      notices: [
        {
          instruction: expect.stringContaining(
            `"@example/hello-block@1.0.0": \`${grant}\``,
          ) as string,
        },
      ],
    },
  });
  await onDevice(b.deviceRoot, async (call) => {
    expect(
      await relay(call, "config.grant", { digest, effects: ["files:read"] }),
    ).toMatchObject({ ok: true });
  });
  expect(listedOn(b)).toEqual([
    { ...missing, state: "device_approved", missingEffects: [] },
  ]);
  expect(b.cliApply().envelope).toMatchObject({ result: { notices: [] } });
  expect(listedOn(a)).toEqual([missing]);

  writeList(digest, "1.0.1");
  expect(a.cliApply().envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(a.cli("setup", "check").envelope).toMatchObject({
    ok: false,
    result: { trust: { state: "digest_mismatch" } },
  });
}, 60_000);

test("setup push refuses when the block list is renamed while approval is pending", async () => {
  using w = world();
  const a = w.laptop("laptop-a");
  const named = (path: string) => {
    a.writeConfig("agent-config.yaml", `${MANIFEST}  blocks: ${path}\n`);
    a.writeConfig(
      path,
      JSON.stringify({
        schemaVersion: "forge.agent-config-blocks/1",
        blocks: [],
      }),
    );
  };
  named("blocks/one.json");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect(
    await a.run("setup.push", { message: "List blocks" }, () => {
      named("blocks/two.json");
      return approve();
    }),
  ).toMatchObject({ ok: false, error: { code: "INPUT_CONFLICT" } });
  expect(w.headOfBare()).toBe(w.seedSha);
});

for (const committed of [false, true]) {
  test(`setup push creates a missing upstream branch with a local commit: ${committed}`, async () => {
    using w = world();
    git(join(w.work, "remote.git"), w.gitHome, [
      "update-ref",
      "-d",
      "refs/heads/main",
    ]);
    const a = w.laptop("a");
    a.writeConfig("agent-config.yaml", MANIFEST);
    a.writeConfig("instructions/shared/behavior.md", "Be direct.\n");
    if (committed) {
      git(a.root, w.gitHome, ["add", "-A"]);
      git(a.root, w.gitHome, ["commit", "-m", "local"]);
    }
    expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
    const before = committed ? a.head() : undefined;
    expect((await a.run("setup.push", { message: "first" }, approve)).ok).toBe(
      true,
    );
    expect(w.headOfBare()).toBe(before ?? a.head());
  }, 60000);
}

test("setup push refuses to recreate a deleted accepted branch", async () => {
  using w = world();
  const a = w.laptop("a");
  expect((await a.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await a.run("setup.pull")).ok).toBe(true);
  const bare = join(w.work, "remote.git");
  git(bare, w.gitHome, ["update-ref", "-d", "refs/heads/main"]);
  a.writeConfig("instructions/shared/behavior.md", "Changed.\n");
  expect(
    await a.run("setup.push", { message: "retry" }, approve),
  ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(a.head()).toBe(w.seedSha);
  expect(git(bare, w.gitHome, ["branch", "--list"])).toBe("");
}, 60000);

test("setup rejects a rewound upstream after push and pull and accepts a reviewed new clone", async () => {
  using w = world();
  const a = w.laptop("a"),
    b = w.laptop("b");
  for (const laptop of [a, b])
    expect((await laptop.run("setup.init", {}, approve)).ok).toBe(true);
  a.writeConfig("instructions/shared/behavior.md", "New.\n");
  expect((await a.run("setup.push", { message: "advance" }, approve)).ok).toBe(
    true,
  );
  expect((await b.run("setup.pull")).ok).toBe(true);
  git(a.root, w.gitHome, ["push", "--force", "origin", w.seedSha + ":main"]);
  expect(await b.run("setup.pull")).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("git clone") as string },
  });
  expect(
    await a.run("setup.push", { message: "retry" }, approve),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("git clone") as string },
  });
  expect(w.headOfBare()).toBe(w.seedSha);
  const fresh = w.laptop("fresh", "b", true);

  expect((await fresh.run("setup.pull")).ok).toBe(true);
}, 60000);

for (const operation of ["push", "pull"] as const) {
  test(`setup ${operation} preserves success when recording fails and records on retry`, async () => {
    using w = world();
    const a = w.laptop("a");
    const b = w.laptop("b");
    for (const laptop of [a, b])
      expect((await laptop.run("setup.init", {}, approve)).ok).toBe(true);
    a.writeConfig("instructions/shared/behavior.md", "New.\n");
    const push = () => a.run("setup.push", { message: "advance" }, approve);
    if (operation === "pull") expect((await push()).ok).toBe(true);
    const device = operation === "push" ? a : b;
    const run = operation === "push" ? push : () => b.run("setup.pull");
    const completed = await withAgentConfigLock(device.deviceRoot, run);
    const commit = a.head();
    expect(commit).not.toBe(w.seedSha);
    expect(w.headOfBare()).toBe(commit);
    expect(device.head()).toBe(commit);
    expect(completed).toMatchObject({
      ok: true,
      result:
        operation === "push"
          ? { commit, committed: true, pushed: true }
          : { before: w.seedSha, after: commit, changed: true },
      warnings: [
        {
          code: "UNAVAILABLE",
          message: expect.stringContaining(
            operation === "push"
              ? "Run forge setup push --message retry again"
              : "Run forge setup pull again",
          ) as string,
        },
      ],
    });
    const records = () =>
      readdirSync(device.deviceRoot).filter((name) =>
        name.startsWith("agent-config-upstream-"),
      );
    expect(records()).toHaveLength(0);
    expect(await run()).toMatchObject({ ok: true, warnings: [] });
    expect(records()).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(join(device.deviceRoot, records()[0]!), "utf8")),
    ).toEqual({ commit });
  }, 60_000);
}

test.skipIf(process.platform !== "win32")(
  "setup pull detects rewinds across Windows path casing",
  async () => {
    using w = world();
    const a = w.laptop("a");
    const b = w.laptop("b");
    for (const laptop of [a, b])
      expect((await laptop.run("setup.init", {}, approve)).ok).toBe(true);
    a.writeConfig("instructions/shared/behavior.md", "New.\n");
    expect(
      (await a.run("setup.push", { message: "advance" }, approve)).ok,
    ).toBe(true);
    expect((await b.run("setup.pull")).ok).toBe(true);
    git(a.root, w.gitHome, ["push", "--force", "origin", w.seedSha + ":main"]);
    expect(
      await b.run("setup.pull", {}, undefined, undefined, b.root.toUpperCase()),
    ).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("git clone") as string },
    });
  },
  60_000,
);

function previewWorld(folder = "", source = false, endings = "") {
  const w = world(folder, source, endings);
  const a = w.laptop("sender"),
    b = w.laptop("receiver");
  const runGit = (...args: string[]) => git(a.root, w.gitHome, args);
  const publish = () => {
    runGit("add", "-A");
    runGit("commit", "-m", "settings");
    runGit("push");
  };
  const snapshot = (root: string): unknown =>
    existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.name !== ".git")
          .map((entry) => {
            const path = join(root, entry.name);
            return [
              entry.name,
              entry.isDirectory()
                ? snapshot(path)
                : readFileSync(path).toString("base64"),
            ];
          })
      : null;
  const preview = () => {
    const state = () => [
      b.head(),
      git(b.root, w.gitHome, ["branch", "--show-current"]),
      snapshot(b.root),
      snapshot(b.home),
      snapshot(b.deviceRoot),
      readdirSync(w.work).filter((name) => name.startsWith("run-")),
    ];
    const before = state();
    const { envelope } = b.cli("setup", "pull", "--preview");
    expect(state()).toEqual(before);
    return envelope;
  };
  return { ...w, a, b, publish, preview, runGit, snapshot };
}

for (const count of [0, 1, 7]) {
  test(`setup preview leaves checkout and device intact with ${count} selected ignored skills`, async () => {
    using w = previewWorld("settings");
    w.a.writeConfig("agent-config.yaml", MANIFEST + "  skills: [skills/*]\n");
    w.a.writeConfig(".gitignore", "skills/local*\ninstructions/unused.md\n");
    w.publish();
    git(w.b.root, w.gitHome, ["pull", "--ff-only"]);
    expect((await w.b.run("setup.init", {}, approve)).ok).toBe(true);
    w.b.writeConfig("instructions/unused.md", "Unused.\n");
    for (let i = 0; i < count; i++)
      w.b.writeConfig(
        `skills/local${i}/SKILL.md`,
        `---\nname: local${i}\ndescription: Local skill.\n---\nLocal.\n`,
      );
    const result = w.preview();
    expect(result.ok).toBe(count === 0);
    if (!result.ok) {
      expect(result.error.code).toBe("INPUT_CONFLICT");
      const message = result.error.message;
      expect(message).toContain("Track ignored sources");
      expect(
        message.match(/settings\/skills\/local\d\/SKILL\.md/g),
      ).toHaveLength(Math.min(count, 5));
      expect(message).not.toContain("unused.md");
    }
  }, 60000);
}

test("older Git previews a full clone and refuses a partial clone before reading HEAD", async () => {
  using w = previewWorld("", true);
  using _home = spyOn(os, "homedir").mockReturnValue(w.b.home);
  expect((await w.b.run("setup.init", {}, approve)).ok).toBe(true);
  using old = olderGit();
  const preview = () => w.b.run("setup.pull", { preview: true });
  expect(await preview()).toMatchObject({ ok: true });
  git(w.b.root, w.gitHome, [
    "config",
    "remote.origin.partialclonefilter",
    "blob:none",
  ]);
  old.calls.length = 0;
  expect(JSON.stringify(await preview())).toContain("Git 2.45");
  expect(old.calls.some((args) => args.includes("rev-parse"))).toBe(false);
}, 60000);

test("setup preview lists mode-only changes inside and outside trust", async () => {
  using w = previewWorld("", true);
  using _home = spyOn(os, "homedir").mockReturnValue(w.b.home);
  expect((await w.b.run("setup.init", {}, approve)).ok).toBe(true);
  w.a.writeConfig("notes.md", "notes");
  w.publish();
  git(w.b.root, w.gitHome, ["pull", "--ff-only"]);
  w.runGit("update-index", "--chmod=+x", "agent-config.yaml", "notes.md");
  w.runGit("commit", "-m", "permissions");
  w.runGit("push");
  const result = await w.b.run("setup.pull", { preview: true });
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) return;
  const { preview } = result.result as { preview: string[] };
  expect(preview).toContain('mode "agent-config.yaml" 100644 -> 100755');
  expect(preview).toContain('mode "notes.md" 100644 -> 100755');
  expect(preview).toContain('not covered by trust: "notes.md"');
}, 60000);

for (const field of ["args", "url", "env", "headers", "provider"]) {
  test(`setup preview shows only ${field} changed in full without writing`, async () => {
    using w = previewWorld("settings");
    const settings = (changed: boolean) => {
      const value = (key: string) => changed && key === field;
      const config =
        MANIFEST +
        "  mcp: mcp/servers.json\n  secretBlock: " +
        (value("provider")
          ? "{ provider: deadbolt, experimental: true }"
          : "{ provider: doppler, project: agents, config: dev }") +
        "\n";
      const servers = {
        local: {
          command: "example",
          args: [value("args") ? "second\nline\u001b" : "first"],
          env: { MODE: value("env") ? "fast" : "slow" },
        },
        web: {
          url: value("url")
            ? "https://new.example.test"
            : "https://old.example.test",
          headers: { Accept: value("headers") ? "text/plain" : "text/html" },
        },
      };
      w.a.writeConfig("agent-config.yaml", config);
      w.a.writeConfig(
        "mcp/servers.json",
        JSON.stringify({ mcpServers: servers }),
      );
      return servers;
    };
    const old = settings(false);
    w.publish();
    git(w.b.root, w.gitHome, ["pull", "--ff-only"]);
    expect((await w.b.run("setup.init", {}, approve)).ok).toBe(true);
    const next = settings(true);
    w.a.writeConfig("notes/todo.md", "later");
    w.publish();
    const result = w.preview();
    expect(result).toMatchObject({
      ok: true,
      result: {
        commit: w.a.head(),
        changed: false,
      },
    });
    if (!result.ok) return;
    const { digest, preview: lines } = result.result as {
      digest: string;
      preview: string[];
    };
    expect(typeof digest).toBe("string");
    expect(lines).toContain('not covered by trust: "settings/notes/todo.md"');
    const line = lines.find((row) =>
      row.startsWith(field === "provider" ? "manifest " : "mcpServers "),
    );
    expect(line).toContain(
      field === "provider" ? "doppler" : JSON.stringify(old),
    );
    expect(line).toContain(
      field === "provider" ? "deadbolt" : JSON.stringify(next),
    );
    expect(line).not.toMatch(/[\n\r]/);
    expect(line).not.toContain("\u001b");
  }, 60000);
}

for (const [kind, reason] of [
  ["link", "link"],
  ["submodule", "submodule"],
  ["filter", "filter"],
  ["large", "git diff"],
  ["secret", "behavior.md"],
  ["name", "redacted"],
  ["dirty", "stash"],
  ["detached", "switch"],
  ["upstream", "set-upstream"],
  ["split", "git log"],
  ["rewind", "git log"],
  ["invalid", "configuration"],
  ["profile", "profile"],
] as const) {
  test(`setup preview refuses ${kind} without changing either device state or checkout`, async () => {
    using w = previewWorld();
    const { a, b, runGit } = w;
    const local = (...args: string[]) => git(b.root, w.gitHome, args);
    const secret = "ghp_" + "x".repeat(30);
    expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
    if (kind === "dirty") b.writeConfig("notes", "dirty");
    else if (kind === "detached") local("switch", "--detach");
    else if (kind === "upstream") local("branch", "--unset-upstream");
    else if (kind === "link" || kind === "submodule") {
      const link = kind === "link";
      const id = link
        ? runGit("rev-parse", "HEAD:agent-config.yaml").trim()
        : a.head();
      runGit(
        "update-index",
        "--add",
        "--cacheinfo",
        link ? "120000" : "160000",
        id,
        "danger",
      );
      runGit("commit", "-m", "special entry");
      runGit("push");
    } else {
      if (kind === "filter")
        a.writeConfig(".gitattributes", "*.md filter=unsafe\n");
      else if (kind === "name") a.writeConfig(secret, "ignored");
      else if (kind === "profile")
        a.writeConfig(
          "agent-config.yaml",
          MANIFEST.replace("personal", "other"),
        );
      else if (kind === "invalid") a.writeConfig("agent-config.yaml", "bad: [");
      else
        a.writeConfig(
          "instructions/shared/behavior.md",
          kind === "large"
            ? "a".repeat(1048577)
            : kind === "secret"
              ? secret
              : "new",
        );
      w.publish();
      if (kind === "split") {
        b.writeConfig("local", "change");
        local("add", "local");
        local("commit", "-m", "local");
      }
      if (kind === "rewind") {
        local("pull", "--ff-only");
        runGit("push", "--force", "origin", w.seedSha + ":main");
      }
    }
    const result = w.preview();
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).toContain(reason);
  }, 60000);
}

const behavior = "instructions/shared/behavior.md";
const receive = { apply: true };

test("pull apply reports the moved folder on interruption and returns manual steps on retry", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  a.writeConfig("agent-config.yaml", MANIFEST + "  skills: [skills/*]\n");
  a.writeConfig(
    "skills/external.json",
    JSON.stringify({ skills: ["ext-alpha"] }),
  );
  w.publish();
  const signal = new AbortController().signal;
  Object.defineProperty(signal, "throwIfAborted", {
    value: () => {
      if (readDeviceTrust(b.deviceRoot)?.pinnedDigest)
        throw new Error("interrupted");
    },
  });
  const failed = await b.run("setup.pull", receive, approve, signal);
  expect(failed).toMatchObject({
    ok: false,
    error: {
      message: `Setup pull moved the folder from ${w.seedSha} to ${a.head()}, but saving the accepted commit failed. Run forge setup pull --apply again to finish.`,
    },
  });
  expect(b.head()).toBe(a.head());
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: true,
    result: { notices: [{ code: "MANUAL_STEP", flag: "externalSkills" }] },
  });
});

test("pull apply binds one prompt to preview, repairs an interrupted apply and reapplies after rollback", async () => {
  using w = previewWorld("settings", true);
  const { a, b } = w;
  using home = spyOn(os, "homedir").mockReturnValue(a.home);
  a.writeConfig(behavior, "Second version.\n");
  w.publish();
  expect(await a.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  expect(await a.run("setup.pull", receive, approve)).toMatchObject({
    ok: true,
  });
  const digest = readAppliedState(a.deviceRoot)!.bundleDigest;
  home.mockReturnValue(b.home);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  const listed = await b.run("setup.pull", { preview: true });
  expect(listed).toMatchObject({ ok: true });
  const prompts: string[] = [];
  const result = await b.run("setup.pull", receive, (ask, display) => {
    expect(ask).toContain(digest);
    expect(ask).toContain(a.head());
    expect(ask).not.toContain("Second version.");
    prompts.push(display!);
    return approve();
  });
  expect(result).toMatchObject({
    ok: true,
    result: { after: a.head(), digest, changed: true },
  });
  expect(prompts).toHaveLength(1);
  for (const text of [
    a.head(),
    digest,
    ...(listed.result as { preview: string[] }).preview,
  ])
    expect(prompts[0]).toContain(text);
  expect(readFileSync(join(b.root, "agent-config.yaml"), "utf8")).toBe(
    MANIFEST,
  );
  const trust = readDeviceTrust(b.deviceRoot);
  const journal = readApplyJournal(b.deviceRoot)!;
  writeApplyJournal(b.deviceRoot, { ...journal, status: "pending" });
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: true,
  });
  expect(readApplyJournal(b.deviceRoot)?.status).toBe("committed");
  expect(await b.run("setup.rollback", {}, approve)).toMatchObject({
    ok: true,
  });
  expect(readAppliedState(b.deviceRoot)).toBeUndefined();
  expect(b.head()).toBe(a.head());
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: true,
    result: { changed: false },
  });
  expect(readAppliedState(b.deviceRoot)?.bundleDigest).toBe(digest);
  expect(readDeviceTrust(b.deviceRoot)).toEqual(trust);
  expect(
    readdirSync(b.deviceRoot).filter((name) =>
      name.startsWith("agent-config-upstream-"),
    ),
  ).toHaveLength(1);
});

test("pull apply refuses unattended, agent, declined, locked and changed settings before mutation", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  a.writeConfig(behavior, "New version.\n");
  w.publish();
  const state = () => [
    b.head(),
    w.snapshot(b.home),
    w.snapshot(b.root),
    w.snapshot(b.deviceRoot),
  ];
  const before = state();
  expect(await b.run("setup.pull", receive)).toMatchObject({ ok: false });
  expect(
    await b.run("setup.pull", receive, () => Promise.resolve(undefined)),
  ).toMatchObject({ ok: false });
  expect(
    await b.run("setup.pull", receive, approve, undefined, b.root, "agent"),
  ).toMatchObject({ ok: false });
  expect(
    await b.run("setup.pull", { ...receive, preview: true }, approve),
  ).toMatchObject({ ok: false });
  await withAgentConfigLock(b.deviceRoot, async () => {
    expect(await b.run("setup.pull", receive, approve)).toMatchObject({
      ok: false,
    });
  });
  expect(
    await b.run("setup.pull", receive, () => {
      a.writeConfig(behavior, "Moved.\n");
      w.publish();
      return approve();
    }),
  ).toMatchObject({ ok: false });
  expect(state()).toEqual(before);
  expect(
    await b.run("setup.pull", receive, () => {
      b.writeConfig(behavior, "Local edit.\n");
      return approve();
    }),
  ).toMatchObject({ ok: false });
  expect(readFileSync(join(b.root, behavior), "utf8")).toBe("Local edit.\n");
  b.writeConfig(behavior, "Be direct.\n");
  expect(state()).toEqual(before);
});

test("pull apply requires the exact owner signature, preserves its revision and refuses a rewind", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const privateKey = keys.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const other = generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  expect(await a.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  expect(await b.run("setup.init", { publicKey }, approve)).toMatchObject({
    ok: true,
  });
  const digest = (await a.run("setup.pull", { preview: true })).result as {
    digest: string;
  };
  const pin = (revision: number, value = digest.digest, key = privateKey) => {
    a.writeConfig(
      "bundle.pin.json",
      JSON.stringify(signBundlePin("personal", revision, value, key)),
    );
    w.publish();
  };
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: false,
  });
  pin(2, digest.digest, other);
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: false,
  });
  pin(2, "sha256:" + "a".repeat(64));
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: false,
  });
  expect(b.head()).toBe(w.seedSha);
  pin(2);
  for (const _attempt of [1, 2]) {
    expect(await b.run("setup.pull", receive, approve)).toMatchObject({
      ok: true,
    });
    expect(readDeviceTrust(b.deviceRoot)?.revision).toBe(2);
    expect(readAppliedState(b.deviceRoot)?.revision).toBe(2);
  }
  pin(1);
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: false,
  });
  w.runGit("rm", "bundle.pin.json");
  w.publish();
  expect(await b.run("setup.pull", receive, approve)).toMatchObject({
    ok: false,
  });
  w.runGit("push", "--force", "origin", w.seedSha + ":main");
  expect(JSON.stringify(await b.run("setup.pull", receive, approve))).toContain(
    "ancestry",
  );
});

test("pull apply retries missing variables and interruptions after fast-forward, trust and upstream persistence", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  const variable = "FORGE_TEST_PULL_1452";
  const original = process.env[variable];
  try {
    delete process.env[variable];
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    a.writeConfig("agent-config.yaml", MANIFEST + "  mcp: mcp/servers.json\n");
    a.writeConfig(
      "mcp/servers.json",
      JSON.stringify({
        mcpServers: {
          docs: {
            url: "https://docs.example.test/mcp",
            headers: { Authorization: "Bearer secret://personal/docs" },
          },
        },
      }),
    );
    a.writeConfig(
      "secrets/schema.json",
      JSON.stringify({ variables: { [variable]: "secret://personal/docs" } }),
    );
    w.publish();
    expect(
      JSON.stringify(await b.run("setup.pull", receive, approve)),
    ).toContain(variable);
    expect(b.head()).toBe(w.seedSha);
    process.env[variable] = "present";
    const accepted = () =>
      readdirSync(b.deviceRoot).some((name) =>
        name.startsWith("agent-config-upstream-"),
      );
    for (const [index, reached] of [
      () => b.head() === a.head(),
      () => !!readDeviceTrust(b.deviceRoot)?.pinnedDigest,
      accepted,
    ].entries()) {
      expect(reached()).toBe(false);
      const signal = new AbortController().signal;
      Object.defineProperty(signal, "throwIfAborted", {
        value: () => {
          if (reached()) throw new Error("interrupted");
        },
      });
      if (index === 0) {
        const stopped = await b.run("setup.pull", receive, approve, signal);
        expect(stopped).toMatchObject({ ok: false });
        expect(JSON.stringify(stopped)).toContain("moved the folder");
        expect(JSON.stringify(stopped)).toContain(w.seedSha);
        expect(JSON.stringify(stopped)).toContain(a.head());
      } else {
        await expect(
          b.run("setup.pull", receive, approve, signal),
        ).rejects.toThrow("interrupted");
      }
      expect(reached()).toBe(true);
      expect(readAppliedState(b.deviceRoot)).toBeUndefined();
    }
    const digest = readDeviceTrust(b.deviceRoot)!.pinnedDigest;
    expect(await b.run("setup.pull", receive, approve)).toMatchObject({
      ok: true,
      result: { digest },
    });
    expect(readAppliedState(b.deviceRoot)?.bundleDigest).toBe(digest);
    expect(
      readdirSync(b.deviceRoot, { recursive: true, encoding: "utf8" }).filter(
        (path) => path.endsWith(".tmp") || path.endsWith(".lock"),
      ),
    ).toEqual([]);
  } finally {
    if (original === undefined) delete process.env[variable];
    else process.env[variable] = original;
  }
});

test("pull apply refuses a different compiled digest after fast-forward before trusting it", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  const trust = readDeviceTrust(b.deviceRoot);
  a.writeConfig(behavior, "Approved version.\n");
  w.publish();
  const commit = a.head();
  const signal = new AbortController().signal;
  Object.defineProperty(signal, "throwIfAborted", {
    value: () => {
      if (b.head() === commit) b.writeConfig(behavior, "Unapproved version.\n");
    },
  });
  const result = await b.run("setup.pull", receive, approve, signal);
  expect(result).toMatchObject({ ok: false });
  expect(JSON.stringify(result)).toContain("approved digest");
  expect(JSON.stringify(result)).toContain(w.seedSha);
  expect(JSON.stringify(result)).toContain(commit);
  expect(JSON.stringify(result)).toContain("moved the folder");
  expect(readDeviceTrust(b.deviceRoot)).toEqual(trust);
  expect(readAppliedState(b.deviceRoot)).toBeUndefined();
  expect(readdirSync(b.home)).toEqual([]);
});

for (const dirty of [false, true]) {
  test(`pull apply with a ${dirty ? "locally edited" : "clean"} binary outside settings`, async () => {
    using w = previewWorld("settings", true);
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    const sender = join(a.root, "../image.png");
    const receiver = join(b.root, "../image.png");
    const png = (version: number) =>
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, version]);
    a.writeConfig("../.gitattributes", "*.png binary\n");
    writeFileSync(sender, png(1));
    w.publish();
    git(b.root, w.gitHome, ["pull", "--ff-only"]);
    expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
    a.writeConfig(behavior, "Second version.\n");
    writeFileSync(sender, png(2));
    w.publish();
    if (dirty) writeFileSync(receiver, png(3));
    const result = await b.run("setup.pull", receive, approve);
    if (dirty) {
      expect(result.ok).toBe(false);
      expect(readFileSync(receiver)).toEqual(png(3));
    } else {
      expect(result).toMatchObject({ ok: true, result: { after: a.head() } });
      expect(readFileSync(receiver)).toEqual(png(2));
      expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
    }
  });
}

for (const folder of ["", "settings"] as const) {
  test(`pull apply refuses a CRLF clone${folder ? " with settings in a subdirectory" : ""} and its printed commands fix it`, async () => {
    using w = previewWorld(folder, true, "auto");
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    const path = folder ? "../outside.md" : behavior;
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    await Bun.sleep(1100);
    const crlf = readFileSync(join(b.root, path), "utf8")
      .replaceAll("\r\n", "\n")
      .replaceAll("\n", "\r\n");
    b.writeConfig(path, crlf);
    a.writeConfig(behavior, "Second version.\n");
    if (folder) a.writeConfig(path, "second\n");
    w.publish();
    const beforeHead = b.head();
    const beforeTree = git(b.root, w.gitHome, ["write-tree"]);
    const top = git(b.root, w.gitHome, ["rev-parse", "--show-toplevel"]).trim();
    let asked = false;
    const refused = await b.run("setup.pull", receive, () => {
      asked = true;
      return approve();
    });
    expect(asked).toBe(false);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (refused.ok) return;
    const message = refused.error.message;
    expect(message).toContain("line endings");
    expect(message).toContain("git status");
    expect(message).toContain("top folder of the settings repository");
    expect(message).not.toContain("-C");
    expect(message).not.toContain(top);
    expect(message).not.toContain(w.work);
    expect(message).not.toContain(b.home);
    const commands = message
      .split("\n")
      .filter((line) => line.startsWith("git "));
    expect(commands).toHaveLength(3);
    expect(b.head()).toBe(beforeHead);
    expect(git(b.root, w.gitHome, ["write-tree"])).toBe(beforeTree);
    expect(readFileSync(join(b.root, path), "utf8")).toBe(crlf);
    for (const command of commands)
      git(top, w.gitHome, command.split(" ").slice(1));
    const applied = await b.run("setup.pull", receive, approve);
    expect(applied).toMatchObject({ ok: true, result: { after: a.head() } });
    expect(readFileSync(join(b.root, behavior), "utf8")).toBe(
      "Second version.\n",
    );
    expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
  }, 60000);
}

for (const staged of [false, true] as const) {
  test(`pull apply keeps a real ${staged ? "staged" : "unstaged"} CRLF edit with the ordinary refusal`, async () => {
    using w = previewWorld("", true, "auto");
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    await Bun.sleep(1100);
    b.writeConfig(behavior, "My local edit.\r\n");
    if (staged) git(b.root, w.gitHome, ["add", "--", behavior]);
    a.writeConfig(behavior, "Upstream edit.\n");
    w.publish();
    const beforeHead = b.head();
    let asked = false;
    const refused = await b.run("setup.pull", receive, () => {
      asked = true;
      return approve();
    });
    expect(asked).toBe(false);
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_CONFLICT",
        message: "Commit or stash local changes before preview.",
      },
    });
    expect(JSON.stringify(refused)).not.toContain("reset");
    expect(JSON.stringify(refused)).not.toContain("autocrlf");
    expect(b.head()).toBe(beforeHead);
    expect(readFileSync(join(b.root, behavior), "utf8")).toBe(
      "My local edit.\r\n",
    );
  }, 60000);
}

test("pull apply handles a mode-only change upstream on a clean LF clone", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  const script = "scripts/run.sh";
  a.writeConfig(script, "#!/bin/sh\necho ok\n");
  w.publish();
  git(b.root, w.gitHome, ["pull", "--ff-only"]);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  w.runGit("update-index", "--chmod=+x", script);
  w.runGit("commit", "-m", "make executable");
  w.runGit("push");
  const applied = await b.run("setup.pull", receive, approve);
  expect(applied).toMatchObject({ ok: true, result: { after: a.head() } });
  expect(git(b.root, w.gitHome, ["ls-files", "-s", script])).toStartWith(
    "100755 ",
  );
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
}, 60000);

for (const kind of ["file", "folder", "parent", "case"] as const) {
  const runner =
    kind === "case"
      ? test.skipIf(
          process.platform !== "win32" && process.platform !== "darwin",
        )
      : test;
  runner(
    `pull apply refuses to overwrite an ignored local ${kind} before approval`,
    async () => {
      using w = previewWorld("settings", true);
      const { a, b } = w;
      using _home = spyOn(os, "homedir").mockReturnValue(b.home);
      a.writeConfig("../.gitignore", "notes.md\nlocal/\nlocal\n");
      w.publish();
      git(b.root, w.gitHome, ["pull", "--ff-only"]);
      expect(await b.run("setup.init", {}, approve)).toMatchObject({
        ok: true,
      });
      const localPath =
        kind === "file"
          ? "../notes.md"
          : kind === "folder"
            ? "../local/keep.txt"
            : kind === "parent"
              ? "../local"
              : "../Notes.md";
      const upstreamPath =
        kind === "file" || kind === "case"
          ? "../notes.md"
          : kind === "folder"
            ? "../local"
            : "../local/notes.md";
      const expected =
        kind === "file" || kind === "case" ? "../notes.md" : "../local";
      b.writeConfig(localPath, "mine\n");
      a.writeConfig(upstreamPath, "upstream\n");
      w.runGit("add", "-f", "--", upstreamPath);
      w.runGit("commit", "-m", "add ignored path");
      w.runGit("push");
      const beforeHead = b.head();
      let asked = false;
      const refused = await b.run("setup.pull", receive, () => {
        asked = true;
        return approve();
      });
      expect(asked).toBe(false);
      expect(refused).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      if (refused.ok) return;
      expect(refused.error.message).toContain(expected);
      expect(refused.error.message).not.toContain(w.work);
      expect(refused.error.message).not.toContain(w.work.replaceAll("\\", "/"));
      expect(b.head()).toBe(beforeHead);
      expect(readFileSync(join(b.root, localPath), "utf8")).toBe("mine\n");
    },
    60000,
  );
}

test("pull apply keeps an ignored file created during approval and after re-preview", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  a.writeConfig(".gitignore", "notes.md\n");
  w.publish();
  git(b.root, w.gitHome, ["pull", "--ff-only"]);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  a.writeConfig("notes.md", "upstream\n");
  w.runGit("add", "-f", "--", "notes.md");
  w.runGit("commit", "-m", "add notes");
  w.runGit("push");
  const beforeHead = b.head();
  const duringApprove = await b.run("setup.pull", receive, () => {
    b.writeConfig("notes.md", "mine during approve\n");
    return approve();
  });
  expect(duringApprove).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  expect(b.head()).toBe(beforeHead);
  expect(readFileSync(join(b.root, "notes.md"), "utf8")).toBe(
    "mine during approve\n",
  );
  rmSync(join(b.root, "notes.md"));
  let previewCalls = 0;
  const signal = new AbortController().signal;
  Object.defineProperty(signal, "throwIfAborted", {
    value: () => {
      previewCalls += 1;
      if (previewCalls === 3) b.writeConfig("notes.md", "mine after preview\n");
    },
  });
  const afterPreview = await b.run("setup.pull", receive, approve, signal);
  expect(afterPreview).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  if (!afterPreview.ok) {
    expect(afterPreview.error.message).toContain("local file");
    expect(afterPreview.error.message).toContain("notes.md");
    expect(afterPreview.error.message).not.toContain("diverged");
  }
  expect(b.head()).toBe(beforeHead);
  expect(readFileSync(join(b.root, "notes.md"), "utf8")).toBe(
    "mine after preview\n",
  );
}, 60000);

test.skipIf(process.platform === "win32" || process.platform === "darwin")(
  "pull apply refuses an ignored local symlink matching a removed tracked file by case",
  async () => {
    using w = previewWorld("", true);
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    a.writeConfig(".gitignore", "notes.md\n");
    a.writeConfig("Notes.md", "tracked\n");
    w.publish();
    git(b.root, w.gitHome, ["pull", "--ff-only"]);
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    symlinkSync(join(b.root, "Notes.md"), join(b.root, "notes.md"));
    w.runGit("mv", "Notes.md", "notes.md");
    w.runGit("commit", "-m", "case rename");
    w.runGit("push");
    const beforeHead = b.head();
    let asked = false;
    const refused = await b.run("setup.pull", receive, () => {
      asked = true;
      return approve();
    });
    expect(asked).toBe(false);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
    if (!refused.ok) {
      expect(refused.error.message).toContain("notes.md");
      expect(refused.error.message).not.toContain("diverged");
    }
    expect(b.head()).toBe(beforeHead);
    expect(lstatSync(join(b.root, "notes.md")).isSymbolicLink()).toBe(true);
  },
  60000,
);

test("pull apply hides secret-looking local file names in preview conflicts", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  const secret = "ghp_" + "x".repeat(30);
  a.writeConfig(".gitignore", "*.ign\n");
  a.writeConfig("docs/readme.md", "doc\n");
  w.publish();
  git(b.root, w.gitHome, ["pull", "--ff-only"]);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  b.writeConfig(`docs/${secret}.ign`, "mine\n");
  rmSync(join(a.root, "docs"), { recursive: true });
  a.writeConfig("docs", "now a file\n");
  w.publish();
  let asked = false;
  const refused = await b.run("setup.pull", receive, () => {
    asked = true;
    return approve();
  });
  expect(asked).toBe(false);
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  if (!refused.ok) {
    expect(refused.error.message).toContain("[redacted]");
    expect(refused.error.message).not.toContain(secret);
  }
}, 60000);

test("pull apply explains when a replaced tracked folder is too large to check", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  for (const sub of ["a", "b"]) a.writeConfig(`docs/${sub}/readme.md`, "x\n");
  w.publish();
  git(b.root, w.gitHome, ["pull", "--ff-only"]);
  for (const sub of ["a", "b"])
    for (let i = 0; i < 512; i++)
      mkdirSync(join(b.root, "docs", sub, `e${i}`), { recursive: true });
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  rmSync(join(a.root, "docs"), { recursive: true });
  a.writeConfig("docs", "now a file\n");
  w.publish();
  const beforeHead = b.head();
  let asked = false;
  const refused = await b.run("setup.pull", receive, () => {
    asked = true;
    return approve();
  });
  expect(asked).toBe(false);
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
  if (!refused.ok) {
    expect(refused.error.message).toContain('"docs"');
    expect(refused.error.message).toContain("too large");
    expect(refused.error.message).toContain("1024");
    expect(refused.error.message).not.toContain("Move or remove local");
  }
  expect(b.head()).toBe(beforeHead);
}, 60000);

test.skipIf(process.platform !== "win32" && process.platform !== "darwin")(
  "pull apply allows case-only renames of tracked files and folders",
  async () => {
    using w = previewWorld("", true);
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    a.writeConfig("Notes.md", "tracked\n");
    a.writeConfig("Docs/item.md", "folder tracked\n");
    w.publish();
    git(b.root, w.gitHome, ["pull", "--ff-only"]);
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    w.runGit("mv", "Notes.md", "notes.md");
    w.runGit("mv", "Docs", "docs_tmp");
    w.runGit("mv", "docs_tmp", "docs");
    w.runGit("commit", "-m", "case rename");
    w.runGit("push");
    const applied = await b.run("setup.pull", receive, approve);
    expect(applied).toMatchObject({ ok: true, result: { after: a.head() } });
    const tracked = git(b.root, w.gitHome, ["ls-files"]).trim().split(/\r?\n/);
    expect(tracked).toContain("notes.md");
    expect(tracked).toContain("docs/item.md");
    expect(tracked).not.toContain("Notes.md");
    expect(tracked).not.toContain("Docs/item.md");
    expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
  },
  60000,
);

for (const withIgnored of [false, true] as const) {
  test(`pull apply ${withIgnored ? "refuses" : "allows"} replacing a tracked folder with a file${withIgnored ? " when an ignored file is inside" : ""}`, async () => {
    using w = previewWorld("", true);
    const { a, b } = w;
    using _home = spyOn(os, "homedir").mockReturnValue(b.home);
    a.writeConfig(".gitignore", "*.ign\n");
    a.writeConfig("docs/readme.md", "doc\n");
    w.publish();
    git(b.root, w.gitHome, ["pull", "--ff-only"]);
    expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
    if (withIgnored) b.writeConfig("docs/keep.ign", "mine\n");
    rmSync(join(a.root, "docs"), { recursive: true });
    a.writeConfig("docs", "now a file\n");
    w.publish();
    const beforeHead = b.head();
    let asked = false;
    const result = await b.run("setup.pull", receive, () => {
      asked = true;
      return approve();
    });
    if (withIgnored) {
      expect(asked).toBe(false);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_CONFLICT" },
      });
      if (!result.ok) expect(result.error.message).toContain("docs/keep.ign");
      expect(b.head()).toBe(beforeHead);
      expect(readFileSync(join(b.root, "docs/keep.ign"), "utf8")).toBe(
        "mine\n",
      );
    } else {
      expect(asked).toBe(true);
      expect(result).toMatchObject({ ok: true, result: { after: a.head() } });
      expect(readFileSync(join(b.root, "docs"), "utf8")).toBe("now a file\n");
      expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
    }
  }, 60000);
}

test("pull apply allows replacing a tracked file with a folder", async () => {
  using w = previewWorld("", true);
  const { a, b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  a.writeConfig("item", "file\n");
  w.publish();
  git(b.root, w.gitHome, ["pull", "--ff-only"]);
  expect(await b.run("setup.init", {}, approve)).toMatchObject({ ok: true });
  rmSync(join(a.root, "item"));
  a.writeConfig("item/child.md", "now a folder\n");
  w.publish();
  const result = await b.run("setup.pull", receive, approve);
  expect(result).toMatchObject({ ok: true, result: { after: a.head() } });
  expect(readFileSync(join(b.root, "item/child.md"), "utf8")).toBe(
    "now a folder\n",
  );
  expect(git(b.root, w.gitHome, ["status", "--porcelain"])).toBe("");
}, 60000);
for (const fault of ["assume-unchanged", "skip-worktree", "merge"]) {
  test(
    "preview stops before approval for hidden checkout state " + fault,
    async () => {
      using w = previewWorld("", true);
      const { a, b } = w;
      using _home = spyOn(os, "homedir").mockReturnValue(b.home);
      expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
      if (fault === "merge")
        writeFileSync(join(b.root, ".git", "MERGE_HEAD"), b.head() + "\n");
      else {
        git(b.root, w.gitHome, [
          "update-index",
          "--" + fault,
          "agent-config.yaml",
        ]);
        b.writeConfig("agent-config.yaml", MANIFEST + "\n");
      }
      a.writeConfig("agent-config.yaml", MANIFEST + "\n\n");
      w.publish();
      const result = await b.run("setup.pull", { preview: true });
      expect(result.ok, JSON.stringify(result)).toBe(false);
      if (!result.ok)
        expect(result.error.message).toContain(
          fault === "merge" ? "merge" : fault,
        );
    },
    60000,
  );
}

test("pull refuses a pending recovery target differing only by case before prompting", async () => {
  using w = previewWorld("", true);
  const { b } = w;
  using _home = spyOn(os, "homedir").mockReturnValue(b.home);
  expect((await b.run("setup.init", {}, approve)).ok).toBe(true);
  expect((await b.run("setup.pull", receive, approve)).ok).toBe(true);
  const journal = readApplyJournal(b.deviceRoot)!;
  writeApplyJournal(b.deviceRoot, {
    ...journal,
    status: "pending",
    entries: journal.entries.map((entry) => ({
      ...entry,
      path: entry.path.toLowerCase(),
    })),
  });
  let asked = false;
  const result = await b.run("setup.pull", receive, () => {
    asked = true;
    return approve();
  });
  expect(asked).toBe(false);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INPUT_CONFLICT" },
  });
}, 60000);
