import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { preToolUse } from "../../../src/assembly/agent-config/orientation.ts";

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const edit = {
  session_id: "one",
  tool_name: "Edit",
  tool_input: { file_path: "target.txt" },
};
function fixture(identity: Record<string, string> = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "orientation-")));
  const root = join(base, "repo");
  const device = join(base, "device");
  const home = join(base, "home");
  mkdirSync(home);
  function config(repo: string, work = true, noun?: string) {
    mkdirSync(join(repo, ".forge"), { recursive: true });
    writeFileSync(
      join(repo, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          "agent-config": { source: { builtin: "forge/agent-config" } },
          ...(work
            ? {
                work: {
                  source: { builtin: "forge/work" },
                  ...(noun ? { rename: { issue: noun } } : {}),
                  config: { idPrefix: "demo" },
                },
              }
            : {}),
        },
      }),
    );
  }
  config(root);
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  function invoke(args: string[], input: object = {}) {
    const run = Bun.spawnSync([node!, bin, ...args], {
      cwd: root,
      windowsHide: true,
      stdin: Buffer.from(JSON.stringify(input)),
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        FORGE_HOME: join(base, "forge"),
        FORGE_DEVICE_ROOT: device,
        FORGE_SESSION: "",
        FORGE_HARNESS: "",
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        ...identity,
        FORGE_DAEMON: "0",
      },
    });
    expect(run.exitCode).toBe(0);
    const reply = JSON.parse(run.stdout.toString()) as {
      ok: boolean;
      result: unknown;
    };
    expect(reply.ok).toBe(true);
    return reply;
  }
  function call(args: string[], input: object = {}) {
    return invoke(args, input).result as {
      decision: string;
      message: string;
      id: string;
      items: { id: string }[];
      truncated: boolean;
    };
  }
  return {
    root,
    device,
    config,
    call,
    invoke,
    start: (session_id = "one", target = root) =>
      call(["--hook", "hook.session-start"], { session_id, cwd: target }),
    before: (event: object) => call(["--hook", "hook.pre-tool-use"], event),
    [Symbol.dispose]: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("failed startup leaves writes blocked until packaged startup returns ready work", () => {
  using f = fixture();
  f.config(f.root, false);
  expect(f.start().message).toContain("failed");
  const blocked = f.before(edit);
  expect(blocked.decision).toBe("deny");
  expect(blocked.message).toContain("hook.session-start");
  f.config(f.root);
  f.call(["issue", "create", "--title", "Ready task", "--json"]);
  expect(f.start().message).toContain("Ready task");
  expect(f.before(edit).decision).toBe("allow");
  expect(f.before({ ...edit, session_id: "two" }).decision).toBe("deny");
  const nested = join(f.root, "nested");
  f.config(nested);
  expect(
    f.before({ ...edit, tool_input: { file_path: join(nested, "target.txt") } })
      .decision,
  ).toBe("deny");
  f.config(f.root, false);
  expect(f.start().message).toContain("failed");
  expect(f.before(edit).decision).toBe("deny");
}, 60_000);

test("packaged startup orients a live claim and warm stamped p99 excludes launch", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  const { id } = f.call([
    "issue",
    "create",
    "--title",
    "Claimed task",
    "--json",
  ]);
  f.call(["issue", "claim", id, "--json"]);
  const start = performance.now();
  const context = f.start();
  const cold = performance.now() - start;
  expect(context.message).toContain("Claimed task");
  expect(context.message).not.toContain("No active claim");
  const decide = () =>
    preToolUse(f.root, f.device, edit, { FORGE_SESSION: "one" });
  expect(decide()).toMatchObject({ decision: "allow" });
  const times = Array.from({ length: 1000 }, () => {
    const then = performance.now();
    const result = decide();
    const elapsed = performance.now() - then;
    expect(result).toMatchObject({ decision: "allow" });
    return elapsed;
  }).sort((a, b) => a - b);
  console.log({ coldStartupMs: cold, warmDecisionP99Ms: times[989] });
  expect(times[989]!).toBeLessThan(5);
}, 60_000);

test("hook session_id abc orients the claude-code:abc claim", () => {
  const identity = { CLAUDE_CODE_SESSION_ID: "abc" };
  using f = fixture(identity);
  const { id } = f.call([
    "issue",
    "create",
    "--title",
    "Native claim",
    "--json",
  ]);
  f.call(["issue", "claim", id, "--json"]);
  expect(f.start("abc").message).toContain("Native claim");
  identity.CLAUDE_CODE_SESSION_ID = "";
  expect(f.start("abc").message).toContain("Native claim");
}, 60_000);

test("explicit FORGE_SESSION overrides the hook session_id and native harness identity", () => {
  using f = fixture({
    CLAUDE_CODE_SESSION_ID: "abc",
    FORGE_SESSION: "assigned-worker",
  });
  const { id } = f.call([
    "issue",
    "create",
    "--title",
    "Assigned claim",
    "--json",
  ]);
  f.call(["issue", "claim", id, "--json"]);
  expect(f.start("abc").message).toContain("Assigned claim");
  expect(f.before(edit).decision).toBe("allow");
}, 60_000);

test("a renamed work noun orients its claim and stamps the session", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  f.config(f.root, true, "ticket");
  const { id } = f.call([
    "ticket",
    "create",
    "--title",
    "Renamed task",
    "--json",
  ]);
  expect(f.start().message).toContain("forge ticket claim");
  f.call(["ticket", "claim", id, "--json"]);
  expect(f.start().message).toContain("# " + id + ": Renamed task");
  expect(f.before(edit).decision).toBe("allow");
}, 60_000);

test("startup finds a live claim past the first open list page", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  for (let i = 0; i < 5; i++)
    f.call(["issue", "create", "--input", "-", "--json"], {
      title: "Filler " + i,
      body: "界".repeat(64_000),
    });
  const { id } = f.call([
    "issue",
    "create",
    "--title",
    "Later claim",
    "--json",
  ]);
  f.call(["issue", "claim", id, "--json"]);
  const page = f.call([
    "issue",
    "list",
    "--status",
    "open",
    "--limit",
    "1000",
    "--json",
  ]);
  expect(page.truncated).toBe(true);
  expect(page.items.map((item) => item.id)).not.toContain(id);
  expect(f.start().message).toContain("# " + id + ": Later claim");
  expect(f.before(edit).decision).toBe("allow");
}, 60_000);

test("packaged hooks require a successful write-back for each new claim generation", () => {
  const identity = { FORGE_SESSION: "one" };
  using f = fixture(identity);
  f.start();
  const create = (title: string) =>
    f.call(["issue", "create", "--title", title, "--json"]).id;
  const id = create("Claimed");
  const other = create("Unrelated");
  const shell = (command: string) => ({
    tool_name: "Bash",
    tool_input: { command },
    cwd: f.root,
  });
  const post = (command: string, tool_response: object) =>
    f.call(["--hook", "hook.post-tool-use"], {
      ...shell(command),
      tool_response,
    });
  const run = (...args: string[]) => ({
    exit_code: 0,
    stdout: JSON.stringify(f.invoke(["issue", ...args, "--json"])),
  });
  function gates(blocked: boolean, cwd = f.root) {
    expect(f.call(["--hook", "hook.stop"], { cwd }).decision).toBe(
      blocked ? "block" : "allow",
    );
    expect(f.before({ ...shell("git push origin HEAD"), cwd }).decision).toBe(
      blocked ? "deny" : "allow",
    );
  }
  gates(false);
  const claim = "forge issue claim " + id;
  const result = run("claim", id);
  post(claim, { ...result, exit_code: 1 });
  gates(false);
  post(claim, result);
  gates(true);
  identity.FORGE_SESSION = "two";
  f.start("two");
  gates(false);
  identity.FORGE_SESSION = "one";
  const nested = join(f.root, "nested");
  f.config(nested);
  f.start("one", nested);
  gates(false, nested);
  for (const cmd of ["git status", "git commit -m push"])
    expect(f.before(shell(cmd)).decision).toBe("allow");
  post(
    "forge issue comment " + other + " --body progress",
    run("comment", other, "--body", "progress"),
  );
  const comment = "forge issue comment " + id + " --body progress";
  const success = run("comment", id, "--body", "progress");
  post(comment, { ...success, exit_code: 1 });
  post(comment + " --dry-run", success);
  post(comment, {});
  gates(true);
  post(comment, success);
  gates(false);
  f.call(["issue", "release", id, "--json"]);
  post(claim, run("claim", id));
  post(comment, success);
  gates(true);
  post(
    "forge issue close " + id + " --without-receipt done",
    run("close", id, "--without-receipt", "done"),
  );
  gates(false);
}, 60_000);

test("git -C checks claims in the push project and denies unresolved destinations", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  const nested = join(f.root, "nested");
  f.config(nested);
  f.start();
  f.start("one", nested);
  const { id } = f.call(["issue", "create", "--title", "Target", "--json"]);
  const tool_response = f.invoke(["--json", "issue", "claim", id]);
  f.call(["--hook", "hook.post-tool-use"], {
    cwd: f.root,
    tool_name: "Bash",
    tool_input: { command: "forge --json issue claim " + id },
    tool_response,
  });
  const push = (cwd: string, command: string) =>
    f.before({ cwd, tool_name: "Bash", tool_input: { command } }).decision;
  expect(push(nested, "git push")).toBe("allow");
  expect(push(nested, "git -C .. push")).toBe("deny");
  expect(push(nested, 'git -C "' + f.root + '" push')).toBe("deny");
  expect(push(f.root, "git -C nested push")).toBe("allow");
  expect(push(nested, "git -C missing push")).toBe("deny");
}, 60_000);
