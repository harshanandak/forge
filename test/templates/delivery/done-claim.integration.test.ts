import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBounded } from "../../integration/fixtures/run.ts";
import { runLocalCli } from "../../local-cli.ts";
import { spawnCapture } from "../../spawn-capture.ts";

setDefaultTimeout(60_000);
const repo = resolve(import.meta.dirname, "../../..");
const root = mkdtempSync(join(tmpdir(), "forge-done-claim-"));
const project = join(root, "project");
const monorepo = join(root, "monorepo");
const nestedProject = join(monorepo, "packages/app");
const script = join(
  repo,
  "templates/delivery/skills/forge-build/done-claim.mjs",
);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(key),
  ),
);
env.FORGE_DEVICE_ROOT = join(root, "device");
env.FORGE_DAEMON = "0";
const node = Bun.which("node")!;
const CONCURRENCY = 3;
function rawHook(input: string) {
  return spawnCapture(node, [script], {
    cwd: root,
    env,
    timeout: 45_000,
    input,
  });
}
function localCheck(cwd: string, checks: string[]) {
  return runLocalCli(
    cwd,
    join(root, "device"),
    ["check", "run", "--input", JSON.stringify({ checks })],
    env,
  );
}
function run(exe: string, args: string[], cwd = project, input?: string) {
  return spawnSync(exe, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 45_000,
    ...(input === undefined ? {} : { input }),
  });
}
function git(...args: string[]) {
  const result = run("git", args);
  expect(result.status).toBe(0);
  return result.stdout.trim();
}
let receipt: string;
let nestedReceipt: string;
beforeAll(async () => {
  mkdirSync(join(project, ".forge"), { recursive: true });
  mkdirSync(join(project, "nested"));
  writeFileSync(
    join(project, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        check: {
          source: { builtin: "forge/check" },
          config: {
            commands: {
              proof: "node --version",
              fail: "node missing-proof.mjs",
            },
          },
        },
      },
    }),
  );
  git("init");
  git("add", ".forge/config.yaml");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "fixture",
  );
  const passRun = await localCheck(project, ["proof"]);
  expect(passRun.status, passRun.stdout).toBe(0);
  const pass = (
    JSON.parse(passRun.stdout) as {
      result: { id: string; subject: string };
    }
  ).result;
  expect(pass.subject).toBe(git("rev-parse", "HEAD"));
  receipt = pass.id;
  mkdirSync(join(nestedProject, ".forge"), { recursive: true });
  mkdirSync(join(nestedProject, "src"));
  writeFileSync(
    join(nestedProject, ".forge/config.yaml"),
    readFileSync(join(project, ".forge/config.yaml")),
  );
  for (const args of [
    ["init"],
    ["add", "."],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "nested fixture",
    ],
  ])
    expect(run("git", args, monorepo).status).toBe(0);
  const nestedPass = await localCheck(nestedProject, ["proof"]);
  expect(nestedPass.status, nestedPass.stdout).toBe(0);
  nestedReceipt = (JSON.parse(nestedPass.stdout) as { result: { id: string } })
    .result.id;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const harness of ["claude", "codex"]) {
  function hook(message: string, active = false, cwd = project) {
    const input = {
      session_id: "fixture",
      cwd,
      transcript_path: null,
      hook_event_name: "Stop",
      permission_mode: "default",
      stop_hook_active: active,
      last_assistant_message: message,
      ...(harness === "codex"
        ? { model: "fixture", turn_id: "fixture" }
        : { background_tasks: [], session_crons: [] }),
    };
    return rawHook(JSON.stringify(input));
  }
  test(`${harness} Stop blocks a done claim without proof and never echoes message secrets`, async () => {
    const result = await hook("Done. private-canary-must-not-echo");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ decision: "block" });
    expect(result.stdout).toContain("Not covered");
    expect(result.stdout).toContain("Unverified:");
    expect(result.stdout + result.stderr).not.toContain("private-canary");
  });
  test(`${harness} Stop allows current PASS proof and requires not covered`, async () => {
    const [verified, fixed] = await runBounded(
      [`Verified: ${receipt}\nNot covered: live hooks`, `Fixed: ${receipt}`],
      2,
      (message) => hook(message),
    );
    expect(verified!.stdout).toBe("");
    expect(fixed!.stdout).toContain('"block"');
  });
  test(`${harness} R1-2 reads a current receipt from the project root when stopped below it`, async () => {
    const result = await hook(
      `Done. ${receipt}\nNot covered: live hooks`,
      false,
      join(project, "nested"),
    );
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
  });
  test(`${harness} ignores fenced and inline code`, async () => {
    const messages = [
      "```text\nDone.\n```",
      "~~~text\nDone.\n~~~",
      "Example: `done`",
      "Example: ``Done.``",
      "Example: ``text\nDone.``",
      "Example: ``text\r\nDone.``",
      "> ~~~\n> Done.\n> ~~~",
      "    ~~~\n    Done.\n    ~~~",
      "````text\n```\nDone.\n```\n`````",
      "~~~~text\n~~~\nDone.\n~~~\n~~~~~",
    ];
    const results = await runBounded(messages, CONCURRENCY, (message) =>
      hook(message),
    );
    for (const result of results) expect(result.stdout).toBe("");
  });
  test(`${harness} blocks prose between four-character fences`, async () => {
    const messages = ["````", "~~~~"].map(
      (fence) =>
        `${fence}text\nfirst\n${fence}\nDone.\n${fence}text\nsecond\n${fence}`,
    );
    const results = await runBounded(messages, 2, (message) => hook(message));
    for (const [index, result] of results.entries())
      expect(result.stdout, messages[index]).toContain('"block"');
  });
  test(`${harness} preserves claims outside matched code`, async () => {
    const messages = [
      "Done.\n- ~~~\n  Unverified: tests not run\n  ~~~",
      "```language`oops\nDone.",
      "~~~\rcontent\r~~~\rDone.",
      "Done.\n``Unverified: tests not run``",
      "``\n\nDone.\n\n``",
      "``\n \t\nDone.\n\n``",
      "``\r\n \t\r\nDone.\r\n\r\n``",
      "``\r \t\rDone.\r\r``",
      "~~~text\nDone.",
      "````text\n```\nDone.",
      "````text\nDone.\n```",
      "~~~~text\nDone.\n~~~",
    ];
    const results = await runBounded(messages, CONCURRENCY, (message) =>
      hook(message),
    );
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('"block"');
    }
  });
  test(`${harness} silently ignores null and non-object payloads`, async () => {
    const inputs = ["null", "false", "0", '"text"', "[]"];
    const results = await runBounded(inputs, CONCURRENCY, (input) =>
      rawHook(input),
    );
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).toBe("");
    }
  });
  test(`${harness} R2-1 blocks completion words`, async () => {
    const messages = [
      "Done.",
      "Fixed it.",
      "All checks are ready.",
      "Ready to start implementation.",
      "Tests not run; implementation is done.",
      "Done, any questions?",
      "Done but unverified",
    ];
    const results = await runBounded(messages, CONCURRENCY, (message) =>
      hook(message),
    );
    for (const [index, result] of results.entries())
      expect(result.stdout, messages[index]).toContain('"block"');
  });
  test(`${harness} R2-1 requires code-free proof and accepts decorated labels`, async () => {
    const cases: { label: string; message: string; blocked: boolean }[] = [
      {
        label: "fenced proof",
        message: `Done. ${receipt}\n~~~\nNot covered: live hooks\n~~~`,
        blocked: true,
      },
      {
        label: "inline proof",
        message: "Done. `" + receipt + "`\nNot covered: live hooks",
        blocked: true,
      },
    ];
    for (const label of [
      "**Not covered:**",
      "*Not covered*:",
      "- **Not covered:**",
      "* Not covered -",
    ])
      cases.push({
        label,
        message: `Done. ${receipt}\n${label} live hooks`,
        blocked: false,
      });
    for (const label of [
      "Unverified:",
      "**Unverified:**",
      "*Unverified*:",
      "- **Unverified:**",
      "* Unverified:",
    ])
      cases.push({
        label,
        message: `Done.\n${label} tests not run`,
        blocked: false,
      });
    cases.push({
      label: "inline unverified",
      message: "Done.\n`Unverified:` tests not run",
      blocked: true,
    });
    const results = await runBounded(cases, CONCURRENCY, async (fixture) => ({
      fixture,
      result: await hook(fixture.message),
    }));
    for (const { fixture, result } of results) {
      if (fixture.blocked)
        expect(result.stdout, fixture.label).toContain('"block"');
      else expect(result.stdout, fixture.label).toBe("");
    }
  });
  test(`${harness} R2-1 considers only the first three code-free receipt ids`, async () => {
    const ids = [1, 2, 3].map((n) => `00000000-0000-0000-0000-00000000000${n}`);
    const [beyond, within] = await runBounded(
      [
        `Done. ${ids.join(" ")} ${receipt}\nNot covered: live hooks`,
        `Done. ${ids.slice(0, 2).join(" ")} ${receipt} ${ids[2]}\nNot covered: live hooks`,
      ],
      2,
      (message) => hook(message),
    );
    expect(beyond!.stdout).toContain('"block"');
    expect(within!.stdout).toBe("");
  });
  test(`${harness} R1-3 accepts uppercase receipt ids and a Not covered dash`, async () => {
    const result = await hook(
      `Verified. ${receipt.toUpperCase()}\nNot covered - live hooks`,
    );
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
  });
  test(`${harness} R1b-5 guards a nested Forge project and its subfolder`, async () => {
    const proof = `Done. ${nestedReceipt}\nNot covered: live hooks`;
    const cases = [];
    for (const cwd of [nestedProject, join(nestedProject, "src")]) {
      cases.push({ message: "Done.", cwd, blocked: true });
      cases.push({ message: proof, cwd, blocked: false });
    }
    const results = await runBounded(cases, CONCURRENCY, async (fixture) => ({
      fixture,
      result: await hook(fixture.message, false, fixture.cwd),
    }));
    for (const { fixture, result } of results) {
      if (fixture.blocked) expect(result.stdout).toContain('"block"');
      else expect(result.stdout).toBe("");
    }
    mkdirSync(join(monorepo, ".forge"), { recursive: true });
    const outer = join(monorepo, ".forge/config.yaml");
    writeFileSync(outer, '{"schemaVersion":"forge.config/1","blocks":{}}');
    try {
      const result = await hook(proof, false, join(nestedProject, "src"));
      expect(result.stdout).toBe("");
    } finally {
      rmSync(outer);
    }
  });
  test(`${harness} R2-2 stops at a native-canonical git boundary below a Forge folder`, async () => {
    const outside = join(project, `non-forge-${harness}`);
    mkdirSync(outside);
    expect(run("git", ["init"], outside).status).toBe(0);
    const alias =
      process.platform === "win32"
        ? outside.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
        : outside;
    const result = await hook("Done.", false, alias);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toBe("");
  });
  test(`${harness} Stop allows unverified, recursive invocation and non-project directories silently`, async () => {
    const results = await runBounded(
      [
        () => hook("Done.\nUnverified: tests not run"),
        () => hook("Done", true),
        () => hook("Done", false, root),
        () => hook("Working"),
      ],
      CONCURRENCY,
      (start) => start(),
    );
    for (const result of results) {
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).toBe("");
    }
  });
}
test("Stop refuses a non-PASS receipt even when its subject is HEAD", async () => {
  const failed = await localCheck(project, ["fail"]);
  expect(failed.status, failed.stdout).toBe(1);
  const proof = (
    JSON.parse(failed.stdout) as { result: { id: string; status: string } }
  ).result;
  expect(proof.status).toBe("FAIL");
  const result = await rawHook(
    JSON.stringify({
      cwd: project,
      last_assistant_message: `Fixed ${proof.id}\nNot covered: live hooks`,
    }),
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"block"');
});
test("a user-wide hook is silent in a git repository without Forge", async () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  expect(run("git", ["init"], outside).status).toBe(0);
  const result = await rawHook(
    JSON.stringify({ cwd: outside, last_assistant_message: "Done" }),
  );
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).toBe("");
});
test("Stop refuses an older commit receipt", async () => {
  const stale = join(root, "stale");
  mkdirSync(join(stale, ".forge"), { recursive: true });
  writeFileSync(
    join(stale, ".forge/config.yaml"),
    readFileSync(join(project, ".forge/config.yaml")),
  );
  for (const args of [
    ["init"],
    ["add", ".forge/config.yaml"],
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "stale fixture",
    ],
  ])
    expect(run("git", args, stale).status).toBe(0);
  const pass = await localCheck(stale, ["proof"]);
  expect(pass.status, pass.stdout).toBe(0);
  const staleReceipt = (JSON.parse(pass.stdout) as { result: { id: string } })
    .result.id;
  expect(
    run(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "new head",
      ],
      stale,
    ).status,
  ).toBe(0);
  const result = await rawHook(
    JSON.stringify({
      cwd: stale,
      last_assistant_message: `Ready for review. ${staleReceipt}\nNot covered: live hooks`,
      stop_hook_active: false,
    }),
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"block"');
});
