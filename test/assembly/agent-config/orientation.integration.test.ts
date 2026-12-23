import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  parsePreflightResult,
  preToolUse,
} from "../../../src/assembly/agent-config/orientation.ts";
import { PREFLIGHT_MAX_BYTES } from "../../../src/blocks/work/project-preflight.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";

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
  function config(repo: string, work = true, noun?: string, memory = false) {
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
          ...(memory
            ? {
                memory: {
                  source: { builtin: "forge/memory" },
                  config: { decisions: { idPattern: "D-NNN" } },
                },
              }
            : {}),
        },
      }),
    );
  }
  function bindProject(repo: string, name: string, id = randomUUID()) {
    mkdirSync(join(repo, ".forge"), { recursive: true });
    writeFileSync(
      join(repo, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id, name }),
    );
    return id;
  }
  function preflightFile(session: string, target = root) {
    const key = createHash("sha256")
      .update(JSON.stringify([target, session]))
      .digest("hex");
    return join(device, "orientation", key + ".preflight");
  }
  function preflightStamp(session: string, target = root) {
    const file = preflightFile(session, target);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }
  function adoptDecision(target: string, title: string, text: string) {
    const proposed = invokeIn(target, [
      "decision",
      "propose",
      "--input",
      JSON.stringify({ title, text }),
      "--json",
    ]).result as { id: string; revision: number };
    const claim = { by: "owner", quote: "yes" };
    const first = invokeIn(
      target,
      [
        "decision",
        "adopt",
        "--input",
        JSON.stringify({
          id: proposed.id,
          expectRevision: proposed.revision,
          approval: claim,
        }),
        "--json",
      ],
      false,
    );
    const approval = approvalReply(
      first,
      { harness: "fixture", thread: "fixture" },
      claim.quote,
    );
    const adopted = invokeIn(target, [
      "decision",
      "adopt",
      "--input",
      JSON.stringify({
        id: proposed.id,
        expectRevision: proposed.revision,
        approval,
      }),
      "--json",
    ]);
    expect(adopted.ok).toBe(true);
    return proposed.id;
  }
  config(root);
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  function launch(cwd: string, input: object) {
    return {
      cwd,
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
    };
  }
  function invokeIn(
    cwd: string,
    args: string[],
    expectOk = true,
    input: object = {},
  ) {
    const run = Bun.spawnSync([node!, bin, ...args], launch(cwd, input));
    if (expectOk) expect(run.exitCode).toBe(0);
    const reply = JSON.parse(run.stdout.toString()) as {
      ok: boolean;
      result: unknown;
      error?: { code: string; message?: string };
    };
    if (expectOk) expect(reply.ok).toBe(true);
    return reply;
  }
  function invoke(args: string[], input: object = {}) {
    return invokeIn(root, args, true, input);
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
    bindProject,
    preflightFile,
    preflightStamp,
    startAsync: () =>
      Bun.spawn([node, bin, "--hook", "hook.session-start"], {
        ...launch(root, { session_id: "one", cwd: root }),
        stdout: "pipe",
        stderr: "ignore",
      }),
    adoptDecision,
    call,
    invoke,
    invokeIn,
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

test("session start includes project preflight and stamps snapshot_rev", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  f.config(f.root, true, undefined, true);
  f.bindProject(f.root, "alpha-proj");
  const decisionId = f.adoptDecision(
    f.root,
    "Keep preflight compact",
    "Always bound startup context.",
  );
  f.call([
    "memory",
    "add",
    "--input",
    JSON.stringify({
      text: "Prefer small slices.",
      level: "project",
      tags: ["fact"],
    }),
    "--json",
  ]);
  f.call(["issue", "create", "--title", "Ready priority task", "--json"]);
  const expected = f.invoke(["preflight", "--json"]).result as {
    snapshot_rev: string;
  };
  const started = f.start();
  expect(started.message).toContain("# Project preflight: alpha-proj");
  expect(started.message).toContain("snapshot_rev: " + expected.snapshot_rev);
  expect(started.message).toContain(decisionId);
  expect(started.message).toContain("Keep preflight compact");
  expect(started.message).toContain("Prefer small slices.");
  expect(started.message).toContain("Ready priority task");
  expect(f.preflightStamp("one", f.root)).toBe(expected.snapshot_rev);
  expect(f.before(edit).decision).toBe("allow");
}, 60_000);

test("failed preflight read leaves no snapshot_rev stamp and still allows writes", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  f.config(f.root, true, undefined, true);
  f.bindProject(f.root, "alpha-proj");
  f.call(["issue", "create", "--title", "Ready task", "--json"]);
  const ok = f.start();
  expect(ok.message).toContain("# Project preflight: alpha-proj");
  expect(f.preflightStamp("one", f.root)).toMatch(/^sha256:[0-9a-f]{64}$/);
  rmSync(join(f.root, ".forge", "project.json"));
  const degraded = f.start();
  expect(degraded.message).toContain(
    "Project preflight unavailable; run forge preflight.",
  );
  expect(degraded.message).toContain("Ready task");
  expect(f.preflightStamp("one", f.root)).toBeUndefined();
  expect(f.before(edit).decision).toBe("allow");
}, 60_000);

test("a snapshot_rev that cannot be saved leaves writes blocked", async () => {
  using f = fixture({ FORGE_SESSION: "one" });
  f.config(f.root, true, undefined, true);
  f.bindProject(f.root, "alpha-proj");
  const file = f.preflightFile("one");
  f.start();
  expect(existsSync(file)).toBe(true);
  expect(f.before(edit).decision).toBe("allow");
  const starting = f.startAsync();
  while (existsSync(file) && starting.exitCode === null) await Bun.sleep(5);
  mkdirSync(join(file, "blocked"), { recursive: true });
  const reply = (await new Response(starting.stdout).json()) as {
    result: { message: string };
  };
  expect(await starting.exited).toBe(0);
  expect(reply.result.message).toContain("Forge orientation failed.");
  expect(f.before(edit).decision).toBe("deny");
}, 60_000);

test("switching project in the same session shows and stamps each project separately", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  f.config(f.root, true, undefined, true);
  f.bindProject(f.root, "alpha-proj");
  f.adoptDecision(f.root, "Alpha rule", "Only for alpha.");
  const other = join(f.root, "beta");
  f.config(other, true, undefined, true);
  f.bindProject(other, "beta-proj");
  f.adoptDecision(other, "Beta rule", "Only for beta.");
  const alphaRev = (
    f.invokeIn(f.root, ["preflight", "--json"]).result as {
      snapshot_rev: string;
    }
  ).snapshot_rev;
  const betaRev = (
    f.invokeIn(other, ["preflight", "--json"]).result as {
      snapshot_rev: string;
    }
  ).snapshot_rev;
  expect(alphaRev).not.toBe(betaRev);
  const startAlpha = f.start("one", f.root);
  const startBeta = f.start("one", other);
  expect(startAlpha.message).toContain("Alpha rule");
  expect(startAlpha.message).not.toContain("Beta rule");
  expect(startBeta.message).toContain("Beta rule");
  expect(startBeta.message).not.toContain("Alpha rule");
  expect(f.preflightStamp("one", f.root)).toBe(alphaRev);
  expect(f.preflightStamp("one", other)).toBe(betaRev);
}, 60_000);

test("session start without the memory block says nothing about preflight", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  const started = f.start();
  expect(started.message).toContain("No active claim");
  expect(started.message).not.toContain("preflight");
  expect(f.preflightStamp("one", f.root)).toBeUndefined();
}, 60_000);

test("parsePreflightResult enforces PREFLIGHT_MAX_BYTES and rejects invalid snapshot_rev", () => {
  const rev = "sha256:" + "a".repeat(64);
  const atCap = "x".repeat(PREFLIGHT_MAX_BYTES);
  const parse = (snapshot_rev: string, pack: string, ok = true) =>
    parsePreflightResult({
      exitCode: ok ? 0 : 1,
      stdout: JSON.stringify({ ok, result: { snapshot_rev, pack } }),
    });
  expect(parse(rev, atCap)).toEqual({ pack: atCap, snapshotRev: rev });
  expect(parse(rev, atCap + "x")).toBeUndefined();
  expect(parse("invalid", "ok")).toBeUndefined();
  expect(parse(rev, "")).toBeUndefined();
  expect(parse(rev, "ok", false)).toBeUndefined();
}, 5_000);
