import {
  unattendedEnv,
  writeOwnerPolicy,
} from "../../fixtures/owner-approval.mjs";
// A user's journey with the shipped delivery template, against the npm-installed package only:
// import it by name, render its skills, and run the project's own (npm) test command through check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const installed = process.argv[2];
const bin = join(installed, "dist/bin/forge.js");
const gitSeed = join(process.cwd(), "git-seed");
assert.equal(process.versions.bun, undefined);

function hookPath(command) {
  assert.ok(command.startsWith("node "));
  const quoted = command.slice(5);
  if (quoted.startsWith('"')) {
    assert.match(quoted, /^"[^"]+"$/);
    return quoted.slice(1, -1);
  }
  const path = quoted.slice(1, -1).replaceAll("'\\''", "'");
  assert.equal(quoted, `'${path.replaceAll("'", "'\\''")}'`);
  return path;
}

function project(files) {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "delivery-")));
  const device = `${root}-device`;
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(root, name), text);
  const env = unattendedEnv({
    ...process.env,
    FORGE_DEVICE_ROOT: device,
  });
  writeOwnerPolicy(device);
  for (const name of Object.keys(env))
    if (
      [
        "CLAUDECODE",
        "CODEX_THREAD_ID",
        "T3CODE_CLI_PATH",
        "T3CODE_THREAD_ID",
      ].includes(name.toUpperCase())
    )
      delete env[name];
  function git(args) {
    const result = spawnSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
  const gitDirectory = join(root, ".git");
  if (existsSync(gitSeed)) {
    cpSync(gitSeed, gitDirectory, { recursive: true });
  } else {
    git(["init", "-q"]);
    cpSync(gitDirectory, gitSeed, { recursive: true });
  }
  if (Object.keys(files).length > 0) git(["add", "--all"]);
  git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
    "--allow-empty",
  ]);
  const cli = (...args) => cliRaw(...args);
  const cliRaw = (args, expected = 0, detect = {}) => {
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd: root,
      env: { ...env, ...detect },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(
      result.status,
      expected,
      `${args.slice(0, 2).join(" ")}: ${result.error?.code ?? result.signal ?? "exit"} ${result.stdout} ${result.stderr}`,
    );
    return JSON.parse(result.stdout);
  };
  // Existing config needs a revision; execute exactly the command returned in its hint.
  let importArgs = ["template", "import", "delivery"];
  if (Object.keys(files).length > 0) {
    mkdirSync(join(root, ".forge"));
    writeFileSync(join(root, ".forge/config.yaml"), "blocks: {}\n");
    const revision = cli(["config", "show"]).result.revision;
    const inactive = cli(["issue", "list"], 3);
    assert.equal(inactive.error.message, "Unknown operation: issue.list");
    assert.equal(
      inactive.error.hint.command,
      `forge template import delivery --expect-revision ${revision}`,
    );
    importArgs = inactive.error.hint.command.split(" ").slice(1);
  }
  const importDelivery = (expected = 0) => cli(importArgs, expected);
  if (Object.keys(files).length === 0)
    return { root, device, cli, refused: importDelivery(6) };
  assert.equal(importDelivery().result.template, "harsha/delivery@0.1.2");
  for (const [detect, file] of [
    [{ CLAUDECODE: "1" }, "~/.claude/settings.json"],
    [{ CODEX_THREAD_ID: "test" }, "~/.codex/hooks.json"],
    [{ CLAUDECODE: "1", CODEX_THREAD_ID: "test" }, "~/.codex/hooks.json"],
    [
      { CLAUDECODE: "1", T3CODE_CLI_PATH: "fixture" },
      "~/.claude/settings.json",
    ],
    [
      { CODEX_THREAD_ID: "test", T3CODE_CLI_PATH: "fixture" },
      "~/.codex/hooks.json",
    ],
    [
      { CLAUDECODE: "1", T3CODE_THREAD_ID: "fixture" },
      "~/.claude/settings.json",
    ],
    [
      { CODEX_THREAD_ID: "test", T3CODE_THREAD_ID: "fixture" },
      "~/.codex/hooks.json",
    ],
    [
      { CLAUDECODE: "1", CODEX_THREAD_ID: "test", T3CODE_CLI_PATH: "fixture" },
      "~/.codex/hooks.json",
    ],
  ])
    assert.equal(cli(["agent", "guard"], 0, detect).result.file, file);
  assert.equal(cli(["agent", "guard"], 6, {}).error.code, "INPUT_INVALID");
  // Built-in blocks run only once admitted by digest and granted their effects.
  cpSync(join(installed, "dist/src/blocks/check"), join(root, "check-bytes"), {
    recursive: true,
  });
  const digest = cli(["block", "check", "./check-bytes"]).result.digest;
  cli(["block", "admit", digest]);
  cli([
    "config",
    "grant",
    "--input",
    JSON.stringify({
      digest,
      effects: [
        "check:write",
        "process:write",
        "external:process",
        "external:write",
        "files:read",
        "environment:read",
      ],
    }),
  ]);
  // No environment config: check's default finds the project's own npm on PATH.
  return { root, device, cli };
}

// An npm project: check runs the project's own test script, never a Bun command.
const npm = project({
  "package.json": JSON.stringify({
    name: "npm-project",
    version: "1.0.0",
    private: true,
    scripts: {
      test: "node -e \"require('fs').writeFileSync('ran.txt','npm test')\"",
    },
  }),
  "package-lock.json": '{"lockfileVersion":3}',
});
const synced = npm.cli(["skills", "sync"]).result;
for (const name of [
  "forge-build",
  "forge-review",
  "forge-land",
  "forge-loop",
  "forge-intake",
  "forge-cut",
  "forge-agent-config-start",
])
  assert.ok(
    synced.written.includes(`.agents/skills/${name}/SKILL.md`),
    `skills sync renders ${name} from the installed package`,
  );
const review = ".agents/skills/forge-review/";
for (const file of ["list-threads.mjs", "reply-and-resolve.mjs"]) {
  assert.ok(
    synced.written.includes(review + file),
    `skills sync copies ${file} from the installed package`,
  );
  assert.equal(
    readFileSync(join(npm.root, review, file), "utf8"),
    readFileSync(
      join(installed, "templates/delivery/skills/forge-review", file),
      "utf8",
    ),
  );
}
assert.match(
  readFileSync(join(npm.root, review, "SKILL.md"), "utf8"),
  /forge companions: list-threads.mjs, reply-and-resolve.mjs/,
);
assert.match(
  readFileSync(join(npm.root, ".agents/skills/forge-cut/SKILL.md"), "utf8"),
  /Aim at 400 changed lines/,
);
assert.deepEqual(npm.cli(["check", "list"]).result.commands, ["test"]);
assert.equal(npm.cli(["issue", "list"]).ok, true);
const activeIssueVerbs = npm
  .cli(["catalog", "list", "--full"])
  .result.filter((entry) =>
    (entry.declaration?.cli ?? entry.op).startsWith("issue."),
  );
assert.ok(activeIssueVerbs.length > 0);
const bareIssue = npm.cli(["issue", "--json"]);
assert.equal(bareIssue.ok, true);
assert.deepEqual(bareIssue.result.operations, activeIssueVerbs);
const textIssue = spawnSync(process.execPath, [bin, "issue", "--text"], {
  cwd: npm.root,
  env: unattendedEnv({
    ...process.env,
    FORGE_DEVICE_ROOT: npm.device,
  }),
  encoding: "utf8",
  windowsHide: true,
  timeout: 30000,
});
assert.equal(textIssue.status, 0, textIssue.stderr);
for (const entry of activeIssueVerbs) {
  assert.ok(textIssue.stdout.includes(entry.op));
  assert.ok(textIssue.stdout.includes(entry.docs.summary));
}
const receipt = npm.cli(["check", "run"]).result;
assert.equal(receipt.status, "PASS", JSON.stringify(receipt));
for (const [detect, kind] of [
  [{}, "gh-checks"],
  [{ CLAUDECODE: "1" }, "monitor"],
  [{ CODEX_THREAD_ID: "test" }, "gh-checks"],
]) {
  const wait = npm.cli(["agent", "wait", "7"], 0, detect).result;
  assert.equal(wait.kind, kind);
  if (kind === "monitor") {
    assert.equal(wait.steps.length, 1);
    assert.match(wait.steps[0], /^Start Monitor with /);
    const monitor = JSON.parse(
      wait.steps[0].slice("Start Monitor with ".length),
    );
    assert.equal(monitor.timeout_ms, 1_800_000);
    assert.equal(monitor.description, "PR #7: checks, threads, conflicts");
    assert.match(monitor.command, /forge pr state/);
  } else {
    assert.deepEqual(wait.steps, [
      "gh pr checks 7 --watch --fail-fast --interval 60",
    ]);
  }
  assert.deepEqual(
    npm.cli(["agent", "wait", "7", "--done"], 0, detect).result.steps,
    [],
  );
}
for (const [provider, file] of [
  [{ CLAUDECODE: "1" }, "~/.claude/settings.json"],
  [{ CODEX_THREAD_ID: "test" }, "~/.codex/hooks.json"],
  [{ CLAUDECODE: "1", CODEX_THREAD_ID: "test" }, "~/.codex/hooks.json"],
]) {
  for (const signal of ["T3CODE_CLI_PATH", "T3CODE_THREAD_ID"]) {
    const detect = { ...provider, [signal]: "fixture" };
    assert.equal(
      npm.cli(["agent", "wait", "7"], 0, detect).result.kind,
      "t3-tool",
    );
    assert.equal(npm.cli(["agent", "guard"], 0, detect).result.file, file);
    assert.equal(
      npm.cli(["agent", "wait", "7", "--fallback"], 0, detect).result.kind,
      "gh-checks",
    );
  }
}
const guard = npm.cli(["agent", "guard", "codex"]).result;
const hook = hookPath(guard.config.hooks.Stop[0].hooks[0].command);
assert.equal(
  realpathSync(hook),
  realpathSync(
    join(installed, "templates/delivery/skills/forge-build/done-claim.mjs"),
  ),
);
const hookEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|HOME|USERPROFILE)$/i.test(name),
  ),
);
hookEnv.FORGE_DAEMON = "0";
hookEnv.FORGE_DEVICE_ROOT = npm.device;
for (const id of ["claude", "codex"]) {
  const rendered = npm.cli(["agent", "guard", id]).result;
  const group = rendered.config.hooks.PreToolUse[0];
  assert.equal(group.matcher, "Bash");
  const commandHook = hookPath(group.hooks[0].command);
  assert.equal(
    realpathSync(commandHook),
    realpathSync(join(installed, "templates/delivery/harness/guard.mjs")),
  );
  for (const [command, status] of [
    ["printenv", 2],
    ["git status", 0],
  ]) {
    const checked = spawnSync(process.execPath, [commandHook], {
      cwd: npm.root,
      env: hookEnv,
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        ...(id === "codex" ? { turn_id: "fixture", model: "fixture" } : {}),
      }),
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    assert.equal(checked.status, status);
    assert.equal(checked.stdout, "");
    if (status === 2)
      assert.match(checked.stderr, /^Forge guard refused \(env-dump\):/);
    else assert.equal(checked.stderr, "");
  }
}
for (const [message, blocked] of [
  ["Done", true],
  [`Verified ${receipt.id}\nNot covered: live hooks`, false],
]) {
  const result = spawnSync(process.execPath, [hook], {
    cwd: process.cwd(),
    env: hookEnv,
    input: JSON.stringify({
      cwd: npm.root,
      last_assistant_message: message,
      stop_hook_active: false,
    }),
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  if (blocked) assert.equal(JSON.parse(result.stdout).decision, "block");
  else assert.equal(result.stdout, "");
}
assert.equal(
  readFileSync(join(npm.root, "ran.txt"), "utf8"),
  "npm test",
  "the project's own test command ran",
);
assert.doesNotMatch(JSON.stringify(receipt), /\bbun\b/);

// Nothing detected: the import refuses, naming check's missing commands, and writes nothing.
const empty = project({});
assert.equal(empty.refused.error.code, "INPUT_INVALID");
assert.equal(
  empty.refused.error.message,
  "blocks.check needs commands, and nothing sets it: .forge/config.yaml has no value and nothing was detected in this project",
);
assert.equal(existsSync(join(empty.root, ".forge/config.yaml")), false);
console.log(
  "PASS delivery: imported by name from the package, npm test ran, nothing detected is refused plainly",
);
