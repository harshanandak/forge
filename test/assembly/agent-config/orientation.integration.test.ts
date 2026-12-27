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
  evaluateStopFindings,
  parsePreflightResult,
  preToolUse,
  readIssueForMatch,
  readPreflight,
  recheckStop,
  startWithOrientation,
  settleClaims,
} from "../../../src/assembly/agent-config/orientation.ts";
import { writePrivateTextAtomic } from "../../../src/adapters/fs/durable-io.ts";
import { ensurePrivateDirectory } from "../../../src/adapters/store-sqlite/file-ops.ts";
import { withPredecessorLinks } from "../../../src/assembly/decision-links.ts";
import { computeSnapshotRev } from "../../../src/blocks/work/project-preflight-rev.ts";
import { PREFLIGHT_MAX_BYTES } from "../../../src/blocks/work/project-preflight.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../../src/assembly/cloud-profile.ts";
import { packProjectPreflight } from "../../../src/blocks/work/project-preflight.ts";
import { CLOUD_REPLY_REFRESH_DISABLE_ENV } from "../../../src/assembly/cloud-refresher-launch.ts";
import * as cloud from "../cloud-fixture.ts";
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
    startAsync: (hook = "hook.session-start") =>
      Bun.spawn([node, bin, "--hook", hook], {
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
  for (let i = 0; i < 6; i++)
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

async function withSession<T>(
  session: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env.FORGE_SESSION;
  process.env.FORGE_SESSION = session;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.FORGE_SESSION;
    else process.env.FORGE_SESSION = prev;
  }
}

function writeStampFile(
  device: string,
  target: string,
  session: string,
  suffix: string,
  content: string,
) {
  const key = createHash("sha256")
    .update(JSON.stringify([target, session]))
    .digest("hex");
  const dir = join(device, "orientation");
  const file = join(dir, key + suffix);
  ensurePrivateDirectory(dir);
  writePrivateTextAtomic(file, content);
  return file;
}

async function claimAndWriteBack(
  device: string,
  target: string,
  session: string,
  id: string,
  generation = 1,
) {
  const baseEvent = {
    session_id: session,
    cwd: target,
    tool_name: "Bash",
  };
  await settleClaims(
    target,
    device,
    {
      ...baseEvent,
      tool_input: { command: "forge issue claim " + id },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue.claim",
          result: { id, generation },
        }),
      },
    },
    () => Promise.resolve(undefined),
  );
  await settleClaims(
    target,
    device,
    {
      ...baseEvent,
      tool_input: { command: "forge issue comment " + id + " --body done" },
      tool_response: {
        stdout: JSON.stringify({
          ok: true,
          op: "issue.comment",
          result: { id, generation },
        }),
      },
    },
    () => Promise.resolve(undefined),
  );
}

test("stop reports a decision changed after session start for touched work and ignores unrelated obligations", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    writeStampFile(
      f.device,
      f.root,
      "one",
      ".decisions",
      JSON.stringify([["D-001", 1, 0]]),
    );
    const unchanged = await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve([{ id: "D-001", revision: 1 }]),
    );
    expect(unchanged).toEqual({ decision: "allow", message: "" });
    const drifted = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      (_target, _session, touchedIds) => {
        expect(touchedIds).toEqual(["demo-1"]);
        return Promise.resolve([{ id: "D-002", revision: 1 }]);
      },
    )) as { decision: string; message: string };
    expect(drifted.decision).toBe("block");
    expect(drifted.message).toContain("D-002@r1 changed after session start");
    const unrelated = await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve([]),
    );
    expect(unrelated).toEqual({ decision: "allow", message: "" });
    expect(
      evaluateStopFindings(
        [{ id: "D-001", revision: 2 }],
        new Map([["D-001", { revision: 1, pendingCount: 0 }]]),
      ),
    ).toHaveLength(1);
  });
}, 5_000);

test("switching project does not reuse the first project decision baseline at stop", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    const beta = join(f.root, "beta");
    f.config(beta, true, undefined, true);
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    await claimAndWriteBack(f.device, beta, "one", "demo-2");
    writeStampFile(
      f.device,
      f.root,
      "one",
      ".decisions",
      JSON.stringify([["D-001", 1, 0]]),
    );
    const alphaStop = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve([{ id: "D-001", revision: 2 }]),
    )) as { decision: string; message: string };
    expect(alphaStop.decision).toBe("block");
    expect(alphaStop.message).toContain("D-001@r2 changed after session start");
    const betaStop = (await recheckStop(
      beta,
      f.device,
      { session_id: "one", cwd: beta },
      () => Promise.resolve([{ id: "D-001", revision: 2 }]),
    )) as { decision: string; message: string };
    expect(betaStop).toEqual({ decision: "allow", message: "" });
  });
}, 5_000);

test("stop names missing docs after matching write-back and clears once receipt removes targets", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    writeStampFile(
      f.device,
      f.root,
      "one",
      ".decisions",
      JSON.stringify([["D-001", 1, 2]]),
    );
    const missingBoth = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          {
            id: "D-001",
            revision: 1,
            pendingDocTargets: ["docs/guide.md", "docs/api.md"],
          },
        ]),
    )) as { decision: string; message: string };
    expect(missingBoth.decision).toBe("block");
    expect(missingBoth.message).toContain("D-001@r1");
    expect(missingBoth.message).toContain("docs/guide.md");
    expect(missingBoth.message).toContain("docs/api.md");
    expect(missingBoth.message).toContain("forge decision doc-sync D-001");
    expect(missingBoth.message).toContain(
      "obligations clear only on verified merge",
    );
    const missingOne = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          {
            id: "D-001",
            revision: 2,
            pendingDocTargets: ["docs/api.md"],
          },
        ]),
    )) as { decision: string; message: string };
    expect(missingOne.decision).toBe("block");
    expect(missingOne.message).toContain("docs/api.md");
    expect(missingOne.message).not.toContain("docs/guide.md");
    const cleared = await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve([{ id: "D-001", revision: 3 }]),
    );
    expect(cleared).toEqual({ decision: "allow", message: "" });
  });
}, 5_000);

test("stop keeps existing write-back block first and never clears obligations on stop", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await settleClaims(
      f.root,
      f.device,
      {
        session_id: "one",
        cwd: f.root,
        tool_name: "Bash",
        tool_input: { command: "forge issue claim demo-1" },
        tool_response: {
          stdout: JSON.stringify({
            ok: true,
            op: "issue.claim",
            result: { id: "demo-1", generation: 2 },
          }),
        },
      },
      () => Promise.resolve(undefined),
    );
    let called = false;
    const blocked = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => {
        called = true;
        return Promise.resolve([]);
      },
    )) as { decision: string; message: string };
    expect(blocked.decision).toBe("block");
    expect(blocked.message).toContain("generation 2");
    expect(called).toBe(false);
    await claimAndWriteBack(f.device, f.root, "one", "demo-1", 2);
    const file = writeStampFile(
      f.device,
      f.root,
      "one",
      ".decisions",
      JSON.stringify([["D-001", 1, 1]]),
    );
    const stillOpen = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          { id: "D-001", revision: 1, pendingDocTargets: ["docs/a.md"] },
        ]),
    )) as { decision: string; message: string };
    expect(stillOpen.decision).toBe("block");
    expect(stillOpen.message).toContain(
      "obligations clear only on verified merge",
    );
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify([["D-001", 1, 1]]));
  });
}, 5_000);

test("failed or slow obligation recheck emits one line and lets the session stop", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    const failed = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.reject(new Error("boom")),
    )) as { decision: string; message: string };
    expect(failed.decision).toBe("allow");
    expect(failed.message).toContain("Obligation recheck unavailable");
    expect(failed.message).not.toContain("\n");
    const timedOut = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.reject(new Error("Issue command timed out")),
    )) as { decision: string; message: string };
    expect(timedOut.decision).toBe("allow");
    expect(timedOut.message).toContain("Obligation recheck unavailable");
    expect(timedOut.message).not.toContain("\n");
  });
}, 5_000);

test("second stop with the same or subset findings allows with a reminder and a new revision blocks once more", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    writeStampFile(
      f.device,
      f.root,
      "one",
      ".decisions",
      JSON.stringify([["D-001", 1, 2]]),
    );
    const both = [
      {
        id: "D-001",
        revision: 1,
        pendingDocTargets: ["docs/guide.md", "docs/api.md"],
      },
    ];
    const first = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve(both),
    )) as { decision: string; message: string };
    expect(first.decision).toBe("block");
    expect(first.message).toContain("D-001@r1");
    const second = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve(both),
    )) as { decision: string; message: string };
    expect(second.decision).toBe("allow");
    expect(second.message).toContain("D-001@r1");
    expect(second.message).toContain("docs/guide.md");
    expect(second.message).not.toContain("\n");
    const subset = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          { id: "D-001", revision: 1, pendingDocTargets: ["docs/api.md"] },
        ]),
    )) as { decision: string; message: string };
    expect(subset.decision).toBe("allow");
    expect(subset.message).toContain("docs/api.md");
    const bumped = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          { id: "D-001", revision: 2, pendingDocTargets: ["docs/api.md"] },
        ]),
    )) as { decision: string; message: string };
    expect(bumped.decision).toBe("block");
    expect(bumped.message).toContain("D-001@r2");
    const bumpedAgain = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () =>
        Promise.resolve([
          { id: "D-001", revision: 2, pendingDocTargets: ["docs/api.md"] },
        ]),
    )) as { decision: string; message: string };
    expect(bumpedAgain.decision).toBe("allow");
    expect(bumpedAgain.message).toContain("D-001@r2");
  });
}, 5_000);

test("a stop-shown digest that cannot be written or read allows with a reminder instead of blocking", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    const key = createHash("sha256")
      .update(JSON.stringify([f.root, "one"]))
      .digest("hex");
    const shown = join(f.device, "orientation", key + ".stop-shown");
    mkdirSync(shown, { recursive: true });
    const finding = [
      { id: "D-001", revision: 1, pendingDocTargets: ["docs/a.md"] },
    ];
    const unreadable = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve(finding),
    )) as { decision: string; message: string };
    expect(unreadable.decision).toBe("allow");
    expect(unreadable.message).toContain("docs/a.md");
    rmSync(shown, { recursive: true, force: true });
    writePrivateTextAtomic(shown, "not-json");
    const corrupt = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => Promise.resolve(finding),
    )) as { decision: string; message: string };
    expect(corrupt.decision).toBe("allow");
    expect(corrupt.message).toContain("docs/a.md");
    expect(corrupt.message).not.toContain("\n");
  });
}, 5_000);

test("session start removes the previous stop-shown digest for that session and root", () => {
  using f = fixture({ FORGE_SESSION: "one" });
  const shown = writeStampFile(
    f.device,
    f.root,
    "one",
    ".stop-shown",
    JSON.stringify(["old-digest"]),
  );
  expect(existsSync(shown)).toBe(true);
  f.start();
  expect(existsSync(shown)).toBe(false);
}, 60_000);

test("withPredecessorLinks follows supersedes without pending docs only when allSuccessors is set", async () => {
  const adopted = [
    { id: "D-002", status: "adopted", supersedes: "D-001", evidence: [] },
  ];
  const superseded = [
    { id: "D-001", status: "superseded", evidence: ["demo-1"] },
  ];
  let defaultReads = 0;
  const mergeGate = (await withPredecessorLinks(adopted, () => {
    defaultReads += 1;
    return Promise.resolve(superseded);
  })) as { evidence: string[] }[];
  expect(defaultReads).toBe(0);
  expect(mergeGate[0]!.evidence).toEqual([]);
  let stopReads = 0;
  const stopLinked = (await withPredecessorLinks(
    adopted,
    () => {
      stopReads += 1;
      return Promise.resolve(superseded);
    },
    { allSuccessors: true },
  )) as { evidence: string[] }[];
  expect(stopReads).toBe(1);
  expect(stopLinked[0]!.evidence).toEqual(["demo-1"]);
}, 5_000);

test("readPreflight retries once on snapshot mismatch and drops baseline if still mismatched", async () => {
  const rev1 = computeSnapshotRev("inc-1", "local", [
    { id: "D-001", revision: 1 },
  ]);
  const rev2 = computeSnapshotRev("inc-1", "local", [
    { id: "D-001", revision: 2 },
  ]);
  const preflightReply = (rev: string) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      result: {
        snapshot_rev: rev,
        pack: "pack-" + rev.slice(-4),
        incarnation: "inc-1",
        visibility: "local",
      },
    }),
  });
  const listReply = (revision: number) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      ok: true,
      result: {
        decisions: [{ id: "D-001", revision, status: "adopted" }],
        truncated: false,
      },
    }),
  });
  let retryCalls = 0;
  const recovered = await readPreflight(
    "preflight",
    "decision.list",
    (args) => {
      if (args[0] === "preflight") {
        retryCalls += 1;
        return Promise.resolve(preflightReply(retryCalls === 1 ? rev1 : rev2));
      }
      return Promise.resolve(listReply(2));
    },
  );
  expect(retryCalls).toBe(2);
  expect(recovered?.baseline?.get("D-001")).toEqual({
    revision: 2,
    pendingCount: 0,
  });
  const persistent = await readPreflight("preflight", "decision.list", (args) =>
    Promise.resolve(
      args[0] === "preflight" ? preflightReply(rev1) : listReply(2),
    ),
  );
  expect(persistent?.baseline).toBeUndefined();
  expect(persistent?.text).toContain(
    "Decision changes will not be rechecked at stop",
  );
}, 5_000);

test("readIssueForMatch returns undefined only for NOT_FOUND or INPUT_INVALID and throws on other failures", async () => {
  const reply = (exitCode: number, body: object) =>
    Promise.resolve({ exitCode, stdout: JSON.stringify(body) });
  expect(
    await readIssueForMatch(
      () =>
        reply(1, {
          ok: false,
          error: { code: "NOT_FOUND", message: "missing" },
        }),
      "issue.show",
      "demo-1",
    ),
  ).toBeUndefined();
  expect(
    await readIssueForMatch(
      () =>
        reply(1, {
          ok: false,
          error: { code: "INPUT_INVALID", message: "bad id" },
        }),
      "issue.show",
      "demo-1",
    ),
  ).toBeUndefined();
  expect(
    await readIssueForMatch(
      () => reply(0, { ok: true, result: { id: "demo-1" } }),
      "issue.show",
      "demo-1",
    ),
  ).toEqual({ id: "demo-1" });
  await expect(
    readIssueForMatch(
      () =>
        reply(1, {
          ok: false,
          error: { code: "UNAVAILABLE", message: "timeout" },
        }),
      "issue.show",
      "demo-1",
    ),
  ).rejects.toThrow("timeout");
}, 5_000);

test("recheckStop rejects a reader that finishes after the deadline using the injected clock", async () => {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    let clock = 1000;
    const late = (await recheckStop(
      f.root,
      f.device,
      { session_id: "one", cwd: f.root },
      () => {
        clock = 5000;
        return Promise.resolve([
          { id: "D-001", revision: 1, pendingDocTargets: ["docs/a.md"] },
        ]);
      },
      undefined,
      () => clock,
    )) as { decision: string; message: string };
    expect(late.decision).toBe("allow");
    expect(late.message).toContain("Obligation recheck unavailable");
    expect(late.message).not.toContain("\n");
  });
}, 5_000);

type Refuse = "UNKNOWN_COMMAND" | "AUTH_FORBIDDEN" | undefined;

async function connected(run: (c: Connected) => Promise<void>, bound = true) {
  await withSession("one", async () => {
    using f = fixture({
      FORGE_SESSION: "one",
      FORGE_DEVICE_ID: "dev-1",
      [CLOUD_REPLY_REFRESH_DISABLE_ENV]: "1",
    });
    const calls: { op: string; input: object }[] = [];
    const refuse = new Map<string, Refuse>();
    const server = {
      calls,
      refuse,
      decisions: [] as { id: string; revision: number }[],
    };
    const at = new Date().toISOString();
    const results: Record<string, () => object> = {
      "issue.list": () => ({ items: [], truncated: false }),
      "issue.ready": () => ({ items: [], truncated: false }),
      "decision.list": () => ({
        decisions: server.decisions.map(({ id, revision }, index) => ({
          id,
          number: index + 1,
          revision,
          title: "Shared rule",
          text: "Shared text",
          status: "adopted",
          proposedAt: at,
          updatedAt: at,
          evidence: ["forge-1"],
        })),
        truncated: false,
      }),
      "issue.preflight": () => {
        const packed = packProjectPreflight({
          project: cloud.PROJECT,
          incarnation: "server-incarnation",
          visibility: "cloud",
          decisions: server.decisions.map((d) => ({
            ...d,
            status: "adopted",
            title: "Shared rule",
            summary: "Shared rule",
            updatedAt: at,
          })),
          notes: [],
          priorities: [],
          doc_drift: [],
          mandatoryRules: [],
        });
        if (!packed.ok) throw new Error(packed.refusal.message);
        return packed.packet;
      },
    };
    const listener = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const { op, input } = (await request.json()) as {
          op: string;
          input: object;
        };
        calls.push({ op, input });
        const code = refuse.get(op);
        return code || !results[op]
          ? cloud.json(
              {
                ok: false,
                status: "FAIL",
                error: { code: code ?? "UNKNOWN_COMMAND", message: "refused" },
                warnings: [],
              },
              code === "AUTH_FORBIDDEN" ? 403 : 400,
            )
          : cloud.json({
              ok: true,
              op,
              status: "OK",
              result: results[op](),
              warnings: [],
            });
      },
    });
    const origin = `http://127.0.0.1:${listener.port}`;
    const forge = join(f.root, ".forge");
    writeFileSync(
      join(forge, "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: Object.fromEntries(
          ["agent-config", "work", "memory"].map((name) => [
            name,
            { source: { builtin: "forge/" + name } },
          ]),
        ),
      }),
    );
    f.bindProject(f.root, cloud.PROJECT, cloud.PROJECT_ID);
    const connect = async (project = cloud.PROJECT) => {
      writeFileSync(
        join(forge, "cloud.json"),
        JSON.stringify(cloud.bindingFor({ origin, project })),
      );
      rmSync(join(f.device, "cloud"), { recursive: true, force: true });
      await credentialStore(openCloudFiles({ deviceRoot: f.device }), {}).save(
        cloud.entry(Date.now(), { origin, project }),
      );
    };
    const hook = async (name: string) => {
      const child = f.startAsync(name);
      const reply = (await new Response(child.stdout).json()) as {
        result: { decision: string; message: string };
      };
      await child.exited;
      return reply.result;
    };
    try {
      if (bound) await connect();
      await claimAndWriteBack(f.device, f.root, "one", "forge-1");
      await run({
        ...server,
        server,
        connect,
        offline: () => listener.stop(true),
        start: () => hook("hook.session-start"),
        stop: () => hook("hook.stop"),
        count: (op) => calls.filter((call) => call.op === op).length,
        baseline: () => {
          const file = f
            .preflightFile("one")
            .replace(/\.preflight$/, ".decisions");
          return existsSync(file) ? readFileSync(file, "utf8") : undefined;
        },
      });
    } finally {
      await listener.stop(true);
    }
  });
}
interface Connected {
  readonly refuse: Map<string, Refuse>;
  readonly server: { decisions: { id: string; revision: number }[] };
  readonly connect: (project?: string) => Promise<void>;
  readonly offline: () => Promise<void>;
  readonly start: () => Promise<{ decision: string; message: string }>;
  readonly stop: () => Promise<{ decision: string; message: string }>;
  readonly count: (op: string) => number;
  readonly baseline: () => string | undefined;
}
const UNCHECKED = "Decision changes will not be rechecked at stop";
const CHANGED = "ADR-001@r2 changed after session start";

test(
  "a connected session reads one preflight and reports a changed shared decision at stop",
  () =>
    connected(async (c) => {
      c.server.decisions = [{ id: "ADR-001", revision: 1 }];
      const started = await c.start();
      expect(started.message).toContain("Shared rule");
      expect(started.message).not.toContain(UNCHECKED);
      expect(c.count("issue.preflight")).toBe(1);
      expect(c.baseline()).toContain("ADR-001");
      expect(await c.stop()).toEqual({ decision: "allow", message: "" });
      c.server.decisions = [{ id: "ADR-001", revision: 2 }];
      const stopped = await c.stop();
      expect(stopped.decision).toBe("block");
      expect(stopped.message).toContain(CHANGED);
    }),
  60_000,
);

test(
  "a connected session without decisions stores an empty baseline and reports a new one",
  () =>
    connected(async (c) => {
      expect((await c.start()).message).not.toContain(UNCHECKED);
      expect(c.count("issue.preflight")).toBe(1);
      expect(c.count("decision.list")).toBe(1);
      expect(await c.stop()).toEqual({ decision: "allow", message: "" });
      c.server.decisions = [{ id: "ADR-001", revision: 2 }];
      expect((await c.stop()).message).toContain(CHANGED);
    }),
  60_000,
);

test(
  "a server without shared decision reads leaves the unavailable notes and never blocks",
  () =>
    connected(async (c) => {
      c.server.decisions = [{ id: "ADR-001", revision: 1 }];
      c.refuse.set("issue.preflight", "UNKNOWN_COMMAND");
      c.refuse.set("decision.list", "UNKNOWN_COMMAND");
      expect((await c.start()).message).toContain(
        "Project preflight unavailable; run forge preflight.",
      );
      expect(c.baseline()).toBeUndefined();
      c.refuse.set("issue.preflight", undefined);
      c.refuse.set("decision.list", "AUTH_FORBIDDEN");
      expect((await c.start()).message).toContain(UNCHECKED);
      expect(c.baseline()).toBeUndefined();
      const stopped = await c.stop();
      expect(stopped.decision).toBe("allow");
      expect(stopped.message).toContain("Obligation recheck unavailable");
    }),
  60_000,
);

test(
  "a server that goes offline during the session gives the unavailable note at stop",
  () =>
    connected(async (c) => {
      c.server.decisions = [{ id: "ADR-001", revision: 1 }];
      await c.start();
      await c.offline();
      const stopped = await c.stop();
      expect(stopped.decision).toBe("allow");
      expect(stopped.message).toContain("Obligation recheck unavailable");
      expect((await c.start()).decision).toBe("context");
      expect(c.baseline()).toBeUndefined();
    }),
  60_000,
);

test(
  "a connection that changes between start and stop drops the baseline",
  () =>
    connected(async (c) => {
      expect((await c.start()).message).not.toContain(UNCHECKED);
      expect(c.baseline()).toBe("[]");
      await c.connect();
      c.server.decisions = [{ id: "ADR-001", revision: 2 }];
      expect(await c.stop()).toEqual({ decision: "allow", message: "" });
      await c.start();
      c.server.decisions = [{ id: "ADR-001", revision: 3 }];
      expect((await c.stop()).decision).toBe("block");
      await c.connect("other");
      expect((await c.stop()).message).not.toContain("changed after");
    }, false),
  60_000,
);

async function duringDecisionRead(hook: "start" | "stop" | "stable") {
  await withSession("one", async () => {
    using f = fixture({ FORGE_SESSION: "one" });
    const input = { session_id: "one", cwd: f.root };
    const connect = (project: string) =>
      writeFileSync(
        join(f.root, ".forge", "cloud.json"),
        JSON.stringify(cloud.bindingFor({ project })),
      );
    f.bindProject(f.root, cloud.PROJECT, cloud.PROJECT_ID);
    connect(cloud.PROJECT);
    await claimAndWriteBack(f.device, f.root, "one", "demo-1");
    const started = await startWithOrientation(f.root, f.device, input, () => {
      if (hook === "start") connect("other");
      return Promise.resolve({
        body: "Ready",
        preflight: {
          text: "Shared rule",
          snapshotRev: "a".repeat(64),
          baseline: new Map([["ADR-001", { revision: 1, pendingCount: 0 }]]),
        },
      });
    });
    const snapshot = f.preflightFile("one");
    if (hook === "start") {
      expect((started as { message: string }).message).toContain("unavailable");
      expect(existsSync(snapshot)).toBe(false);
      expect(existsSync(snapshot.replace(/\.preflight$/, ".decisions"))).toBe(
        false,
      );
      return;
    }
    const stopped = await recheckStop(f.root, f.device, input, () => {
      if (hook === "stop") connect("other");
      return Promise.resolve([{ id: "ADR-001", revision: 2 }]);
    });
    const result = stopped as { decision: string; message: string };
    expect(result.decision).toBe(hook === "stable" ? "block" : "allow");
    expect(result.message).toContain(
      hook === "stable" ? CHANGED : "Obligation recheck unavailable",
    );
    if (hook === "stop") expect(result.message).not.toContain(CHANGED);
  });
}

test(
  "reconnecting during start discards the shared snapshot and baseline",
  () => duringDecisionRead("start"),
  5_000,
);
test(
  "reconnecting during stop skips the shared decision comparison",
  () => duringDecisionRead("stop"),
  5_000,
);
test(
  "a stable connection reports a genuine shared revision change",
  () => duringDecisionRead("stable"),
  5_000,
);
