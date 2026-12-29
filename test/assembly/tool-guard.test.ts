import { expect, test, setDefaultTimeout } from "bun:test";
import {
  powerShellArgs,
  POWERSHELL_FLAGS,
  scriptFile,
  encodedCommand,
  executionPolicy,
} from "../powershell.ts";
import { hookBypass } from "./fixtures/hook-bypass.ts";
import {
  checkCall,
  validateRules,
  type ToolCall,
} from "../../src/assembly/tool-guard.ts";
setDefaultTimeout(5000);
function call(
  tool: string,
  args: Record<string, unknown>,
  platform = "win32",
): ToolCall {
  const homeDir = platform === "win32" ? "C:/Users/Case" : "/Users/Case";
  return {
    tool,
    arguments: args,
    server: "desktop-commander",
    platform,
    homeDir,
    forgeDir: homeDir + "/.forge",
  };
}
const command = (command: string, platform = "win32") =>
  checkCall(call("start_process", { command }, platform));
const assignment = hookBypass.split(" ")[0]!;
const dangerous = {
  linux: [
    "echo " + assignment,
    "grep " + assignment + " file",
    "echo 'git push -f'",
    "rm -rf /",
    "rm -r ~",
    "cat 'fixture.pem'",
    "env",
    "export -p",
    "printenv",
    "git push -f origin main",
    "git push --force",
    "git push origin +main",
    "git push --force-with-lease=main",
    "git commit -n",
    "git commit -nSkeyid -m fix",
    "git commit -S -n",
    "git commit -u -n",
    "git push --no-verify",
    "git -c core.hooksPath=/dev/null commit",
    "git config core.hooksPath ''",
    "git commit -m '' -n",
    "git config set core.hooksPath elsewhere",
    "git config --global --replace-all core.hooksPath elsewhere",
    "git -c core.hooksPath= status",
    "git --config-env=core.hooksPath=DIR status",
    "git --config-env core.hooksPath=DIR status",
    "git config core.hooksPath elsewhere",
    hookBypass,
    ...["env", "sudo", "command", "exec", "export", "set"].map(
      (prefix) => prefix + " " + assignment,
    ),
    "env -i " + hookBypass,
    "sudo -u user " + hookBypass,
    "setx " + assignment.replace("=", " "),
    "$env:" + assignment,
    "env A=b 'git' -C repo -c color.ui=false commit -anm msg",
    "git --git-dir repo --work-tree tree --namespace ns push -fu",
    "git --config-env key=NAME --exec-path=bin commit -n",
    "git -ccore.hooksPath=elsewhere status",
    "sh -c 'git -C repo commit -anm msg'",
    ...["commit", "push", "merge", "am", "rebase", "cherry-pick"].map(
      (sub) => "git " + sub + " --no-verify",
    ),
    "sh -c 'git push -uf origin main'",
    ["pwsh", ...powerShellArgs("'gc fixture.pem'")].join(" "),
    ["powershell", encodedCommand, "AQ=="].join(" "),
    "powershell -enc AQ==",
  ],
  win32: [
    "del /s /q C:\\*.*",
    "del /s %USERPROFILE%\\*.*",
    'cmd /k "git push -f"',
    'powershell /c "git push -f"',
    "powershell " + powerShellArgs("")[2] + ':"git push -f"',
    "powershell " + encodedCommand + ":AQ==",
    "powershell /ExecutionPolicy:RemoteSigned /c git push -f",
    String.raw`type C:\docs\fixture.pem`,
    'more "C:\\space here\\fixture.pem"',
    "set",
    "rd /s /q C:\\",
    "del /s %USERPROFILE%\\*",
    "erase C:\\*",
    "rmdir /s %HOME%",
    "Remove-Item -Force -Recurse $HOME",
    "ri $env:USERPROFILE",
    "rm C:/Users/Case",
    "gc C:\\docs\\fixture.pem",
    "Get-Content -Path 'fixture.pem'",
    "cat fixture.pem",
    "gci Env:",
    "Get-ChildItem env:\\",
    "ls env:*",
    "dir Env:",
    'cmd /c "type C:\\docs\\fixture.pem"',
    ["powershell.exe", ...powerShellArgs('"ri -r ~"')].join(" "),
    "pwsh -c 'git push --force-with-lease'",
    "git.exe push -f",
    "cmd /c set",
  ],
};
for (const [platform, commands] of Object.entries(dangerous)) {
  test(platform + " blocks dangerous commands after shell separators", () => {
    for (const text of commands)
      for (const sep of ["", ";", "&&", "|", "\n"]) {
        const result = command(
          sep ? "echo ok " + sep + " " + text : text,
          platform,
        );
        expect(result.result, text).toBe("block");
        if (result.result !== "run") {
          expect(result.message).toContain(result.rule);
          expect(result.message).not.toContain("fixture.pem");
        }
      }
  });
}
test("hook assignments block commits with the hooks rule", () => {
  for (const [platform, text] of [
    ["linux", "/usr/bin/env " + hookBypass],
    ["win32", "$env:" + assignment.replace("=", " = ") + "; git commit"],
  ] as const)
    expect(command(text, platform), text).toMatchObject({
      result: "block",
      rule: "hooks",
    });
});
test("ordinary commands and paths run", () => {
  for (const text of [
    "git status",
    "git diff",
    "git grep -n commit",
    "git -C commit grep -n commit",
    "git fetch -f push",
    "sh -c 'git grep -n commit'",
    "git log -n 3",
    "git push",
    "git push origin main",
    "git add -f README",
    "git commit -m 'fix it'",
    "git fetch -f",
    "npm test",
    "npm run build",
    "bun test",
    "node --version",
    "pwd",
    "cd ..",
    "ls",
    "dir",
    "gci .",
    "type README",
    "cat README",
    "gc notes.txt",
    "Get-Content README",
    "rm -rf node_modules",
    "rd /s /q node_modules",
    "del file.tmp",
    "del C:\\work\\*.*",
    'cmd /k "git status"',
    'powershell /c "git status"',
    "powershell " + scriptFile + " build.ps1",
    'git commit -m "no -n here"',
    "ri -r build",
    "mkdir dist",
    "set MODE=test",
    "env node app.js",
    "printenv PATH",
    "echo hello",
    "sh -c 'git status'",
    "cmd /c dir",
    ["pwsh", ...powerShellArgs("'ls .'")].join(" "),
    "git status && npm test",
    "cat .env.example",
    "git push --dry-run",
    "git config core.hooksPath",
    "git config --get core.hooksPath",
    "git config get core.hooksPath",
    "git config --list",
    "git commit -m '--no-verify'",
    "git commit -- --no-verify",
    "git commit -am --no-verify",
    "git commit -amnotice",
    "git commit -Skeyid -m fix",
    "git commit -aSsigning-key -m fix",
    "git commit -unormal -m fix",
    "git push -o --force",
    "git log --grep --no-verify",
    "git config user.name",
    "git branch -f dev",
    "git clean -fd",
    "echo hello | sort",
    "git pull --ff-only",
  ])
    expect(command(text).result, text).toBe("run");
  for (const path of [
    "README",
    "~/.forge-other/log",
    "C:/Users/Case/.forge/../ok",
    "docs/.env.example",
    "docs/.env.sample",
    "folder.key/notes.txt",
    "./file.txt",
    "a/../b",
    "~/.claude-server-commander/readme",
  ])
    expect(checkCall(call("read_file", { path })).result, path).toBe("run");
});
test("only the intended fields are inspected", () => {
  for (const content of Object.values(dangerous).flat()) {
    expect(
      checkCall(call("write_file", { path: "notes", content })).result,
    ).toBe("run");
    expect(
      checkCall(call("edit_block", { file_path: "notes", new_string: content }))
        .result,
    ).toBe("run");
  }
  for (const [tool, args] of [
    ["interact_with_process", { input: "git push -f" }],
    ["read_multiple_files", { paths: ["ok", "fixture.pem"] }],
    ["move_file", { source: "fixture.pem", destination: "ok" }],
    ["move_file", { source: "ok", destination: "fixture.pem" }],
    ["write_pdf", { path: "ok", outputPath: "fixture.pem" }],
    ["write_pdf", { path: "ok", content: [{ sourcePdfPath: "fixture.pem" }] }],
    [
      "write_pdf",
      {
        path: "ok",
        content: JSON.stringify([{ sourcePdfPath: "fixture.pem" }]),
      },
    ],
    ["edit_block", { file_path: "fixture.pem" }],
    ["set_config_value", {}],
    ["new_tool", {}],
    ["constructor", {}],
  ] as const)
    expect(checkCall(call(tool, args)).result, tool).toBe("block");
  expect(
    checkCall({
      ...call("new_tool", { command: "git push -f" }),
      server: "other",
    }),
  ).toEqual({ result: "run" });
});
test("normalizes device paths before checking them", () => {
  for (const path of [
    "~/.forge",
    String.raw`\\.\C:\Users\Case\.forge\records.sqlite`,
    "$HOME/.forge/db",
    "%USERPROFILE%\\.forge\\config",
    "$env:USERPROFILE/.forge/x",
    "~/.claude-server-commander/config.json",
    "C:/Users/Case/temp/../.forge/log",
    "\\\\?\\C:\\USERS\\CASE\\.FORGE. \\x",
    "fixture.pem. ",
  ])
    expect(checkCall(call("read_file", { path })).result, path).toBe("block");
  expect(
    checkCall(call("read_file", { path: "/users/case/.FORGE/x" }, "darwin"))
      .result,
  ).toBe("block");
});
test("long runs of path punctuation and chained commands finish within the budget", () => {
  expect(
    command("echo ok;".repeat(10000) + "del " + "*".repeat(100000) + "x")
      .result,
  ).toBe("run");
  expect(
    checkCall(call("read_file", { path: "fixture.pem" + " .".repeat(100000) }))
      .result,
  ).toBe("block");
}, 3000);
const ask = {
  field: "command",
  words: ["deploy", "prod"],
  result: "require_approval",
  message: "Ask\nfirst\u009f",
} as const;
const deny = {
  field: "path",
  pathPrefixes: ["~/private", "/a/b/"],
  result: "block" as const,
  message: "Restricted",
};
test("nested shells distinguish command text from positional data", () => {
  const rules = validateRules([ask]);
  const run = (command: string) =>
    checkCall(call("start_process", { command }), rules);
  for (const shell of ["sh", "bash", "dash", "zsh"]) {
    expect(
      run(shell + " -c 'printf \"%s\\n\" \"$@\"' -- 'deploy prod'").result,
    ).toBe("run");
    expect(run(shell + " -c 'deploy prod' -- data").result).toBe(
      "require_approval",
    );
  }
  for (const command of [
    'cmd /c "deploy" "prod"',
    ["pwsh", ...powerShellArgs("'deploy'"), "'prod'"].join(" "),
  ])
    expect(run(command).result).toBe("require_approval");
  expect(run("bash -c 'git push --force' -- data")).toMatchObject({
    result: "block",
    rule: "force-push",
  });
}, 3000);
test("whole unquoted tokens must belong to one command", () => {
  const rules = validateRules([ask]);
  for (const command of [
    "deploy production",
    "predeploy prod",
    "deploy; prod",
    "deploy 'prod'",
    'echo "deploy prod"',
    "echo 'x deploy prod y'",
  ])
    expect(
      checkCall(call("start_process", { command }), rules).result,
      command,
    ).toBe("run");
  expect(
    checkCall(call("interact_with_process", { input: "prod deploy" }), rules),
  ).toMatchObject({ result: "require_approval", message: "Askfirst" });
  expect(
    checkCall(
      call("start_process", { command: "deploy prod" }),
      validateRules([{ ...ask, tool: "other" }]),
    ).result,
  ).toBe("run");
});
test("normalized prefixes match only complete parts and designated fields", () => {
  const rules = validateRules([{ ...deny, tool: "move_file" }]);
  for (const destination of ["/a/b", "/a/b/x", "%HOME%\\tmp\\..\\PRIVATE\\x"])
    expect(
      checkCall(call("move_file", { source: "ok", destination }), rules).result,
    ).toBe("block");
  expect(
    checkCall(call("move_file", { destination: "/a/bc" }), rules).result,
  ).toBe("run");
  expect(
    checkCall(
      call("write_file", { path: "ok", content: "/a/b" }),
      validateRules([deny]),
    ).result,
  ).toBe("run");
  for (const tool of ["read_file", "start_process"]) {
    const c = call(tool, { path: "/a/b", command: "/a/b" });
    for (const rule of [deny, { ...ask, words: ["/a/b"] }])
      expect(
        checkCall(
          c,
          "words" in rule
            ? validateRules([{ ...rule, field: "any" }])
            : [{ ...rule, field: "any" }],
        ).result,
      ).toBe(rule.result);
  }
});
test("built-ins take priority and a user block wins in either order", () => {
  const c = call("start_process", { command: "deploy prod" });
  const stop = { ...ask, result: "block", message: "Stop" };
  for (const rules of [
    [ask, stop],
    [stop, ask],
  ])
    expect(checkCall(c, validateRules(rules))).toMatchObject({
      result: "block",
      message: "Stop",
    });
  expect(
    checkCall(
      call("start_process", { command: "git push -f" }),
      validateRules([{ ...ask, words: ["git"] }]),
    ),
  ).toMatchObject({ rule: "force-push" });
});
test("other servers apply only user rules to arbitrary strings", () => {
  const c = {
    ...call("unknown", { x: "deploy prod", y: "/a/b", z: "git push -f" }),
    server: "custom",
  };
  expect(checkCall(c).result).toBe("run");
  expect(checkCall(c, validateRules([ask])).result).toBe("require_approval");
  expect(checkCall(c, validateRules([deny])).result).toBe("block");
});
test("validation reports the offending rule and reason", () => {
  const long = "x".repeat(257);
  expect(() => validateRules({})).toThrow("array");
  expect(() => validateRules(Array(101).fill(ask))).toThrow("100");
  expect(validateRules(Array(100).fill(ask))).toHaveLength(100);
  for (const bad of [
    null,
    [],
    1,
    {},
    ...[
      { allow: true },
      { result: "allow" },
      { tool: 1 },
      { tool: long },
      { tool: "" },
      { field: "all" },
      { message: "" },
      { message: long },
      { message: 1 },
      { words: [] },
      { words: [""] },
      { words: [long] },
      { words: [/x/] },
      { words: "x" },
      { words: Array(21).fill("x") },
      { pathPrefixes: ["a"] },
      { words: undefined },
    ].map((change) => ({ ...ask, ...change })),
    { ...deny, pathPrefixes: [42] },
    { field: "any", message: "Stop", result: "block" },
  ])
    expect(() => validateRules([ask, bad])).toThrow(/Rule 2: .+/);
});
test("PowerShell accepts positional commands and treats files as scripts", () => {
  for (const shell of [
    "pwsh",
    "powershell.exe",
    ["pwsh", ...POWERSHELL_FLAGS].join(" "),
    ["powershell", executionPolicy, "RemoteSigned"].join(" "),
  ]) {
    expect(command(shell + ' "git push -f"').result).toBe("block");
    expect(command(shell + ' "git status"').result).toBe("run");
    expect(
      command([shell, scriptFile, 'script.ps1 "git push -f"'].join(" ")).result,
    ).toBe("block");
  }
});
test("built-in remedies differ and omit caller text", () => {
  const marker = "private-marker";
  const messages = new Set<string>();
  const decisions = [
    ...[
      "git push -f",
      "git commit -n",
      "pwsh -enc",
      "cat fixture.pem",
      "rm -rf /",
    ].map((x) => command(x + " " + marker)),
    command("echo " + marker + "; env"),
    checkCall(call(marker, {})),
    checkCall(call("set_config_value", { value: marker })),
    checkCall(call("read_file", { path: "~/.forge/" + marker })),
    checkCall(call("start_process", { command: [marker] })),
  ];
  for (const d of decisions) {
    if (d.result === "run") throw new Error("expected block");
    expect(d.message).not.toContain(marker);
    messages.add(d.message.replace(d.rule, ""));
  }
  expect(messages.size).toBe(decisions.length);
});
test("user rules follow one shell invocation and ignore quoted prose", () => {
  const rules = validateRules([{ ...ask, words: ["git", "push"] }]);
  for (const command of [
    'bash -c "git push"',
    "bash -lc 'git push'",
    'cmd /c "git push"',
    ["powershell", ...powerShellArgs('"git push"').slice(-2)].join(" "),
  ])
    expect(
      checkCall(call("start_process", { command }), rules).result,
      command,
    ).toBe("require_approval");
  for (const command of [
    'echo "git push"',
    "bash -c 'echo \"git push\"'",
    "bash -c 'bash -c \"git push\"'",
  ])
    expect(
      checkCall(call("start_process", { command }), rules).result,
      command,
    ).toBe("run");
});
test("custom servers inspect lists and objects through depth eight", () => {
  const custom = (value: unknown) => ({
    ...call("custom", { value }),
    server: "other",
  });
  const rules = validateRules([ask, deny]);
  expect(
    checkCall(custom([{ data: ["deploy prod", "/a/b/c"] }]), rules).result,
  ).toBe("block");
  let value: unknown = "deploy prod";
  for (let i = 1; i < 8; i++) value = [value];
  expect(checkCall(custom(value), rules).result).toBe("require_approval");
  const deep = custom([value]);
  expect(checkCall(deep, rules)).toMatchObject({
    result: "block",
    rule: "too-deep",
  });
  expect(
    checkCall(deep, validateRules([{ ...ask, tool: "different" }])).result,
  ).toBe("run");
  expect(checkCall(deep).result).toBe("run");
});
for (const platform of ["linux", "win32"]) {
  for (const [command, expected] of [
    ["# don't lose the branch\ngit push --force origin main", "block"],
    ["for b in a b; do git push --force origin $b; done", "block"],
    ["if git diff --quiet; then git push --force origin main; fi", "block"],
    ["time git push --force origin main", "block"],
    ["sudo bash -c 'git push --force'", "block"],
    ["# git push --force", "run"],
    ['echo "git push --force"', "run"],
    ["time git status", "run"],
    ["for f in *; do git add $f; done", "run"],
  ] as const)
    test(platform + " parses " + command, () => {
      const c = call("start_process", { command }, platform);
      expect(checkCall(c).result).toBe(
        command.includes("--force") ? "block" : expected,
      );
      const rules = validateRules([
        { ...ask, words: ["git", "push"], result: "block" },
      ]);
      expect(checkCall({ ...c, server: "custom" }, rules).result).toBe(
        expected,
      );
    });
  for (const command of [
    "git.exe status",
    "/usr/bin/git status",
    "# don't lose the branch\ngit status",
  ])
    test(platform + " matches git in " + command, () => {
      const rules = validateRules([{ ...ask, words: ["git"] }]);
      expect(
        checkCall(call("start_process", { command }, platform), rules).result,
      ).toBe("require_approval");
    });
}
for (const field of ["command", "any"])
  test(
    field + " rejects pathPrefixes before inspecting cat ~/private/notes.txt",
    () => {
      expect(() => validateRules([{ ...deny, field }])).toThrow(
        /pathPrefixes.*field path/,
      );
    },
  );
for (const shell of ["sh", "pwsh"]) {
  test(
    shell + " ends comments at a newline for built-ins and owner rules",
    () => {
      const start = (text: string) =>
        call(
          "start_process",
          { shell, command: "# don't lose the branch\n" + text },
          shell === "sh" ? "linux" : "win32",
        );
      expect(checkCall(start("git push --force origin main"))).toMatchObject({
        rule: "force-push",
      });
      expect(
        checkCall(
          start("git status"),
          validateRules([{ ...ask, words: ["git"] }]),
        ),
      ).toMatchObject({ rule: "user-1" });
    },
  );
}

const refused = {
  pwsh: [
    "if ($LASTEXITCODE -eq 0) { git push --force }",
    "try { git push --force } catch { $_ }",
    "& {git push --force}",
    "if (Test-Path .env) { Get-Content .env }",
    "if (Test-Path dist) { Remove-Item -Recurse -Force $HOME }",
    "$c = Get-Content .env -Raw",
    "$result = git push --force 2>&1",
    "Select-String KEY .env",
    "sls KEY .env",
    "Get-Content a.txt,.env",
    "foreach ($b in $bs) { git push -f origin $b }",
    ...["0", "false"].map((v) => "$env:LEFTHOOK = '" + v + "'; git commit"),
  ],
  cmd: [
    "findstr KEY .env",
    "if exist x git push --force",
    "call git push -f",
    "type < .env",
    ...["0", "false"].map((v) => "set LEFTHOOK=" + v + " && git commit"),
  ],
  bash: [
    "timeout 60 git push --force origin main",
    "timeout 30s rm -rf ~",
    "nice git push -f",
    "cd / && rm -rf *",
    ...["0", "false"].map((v) => "LEFTHOOK=" + v + " git commit"),
  ],
};
const allowed = [
  "powershell -Command Get-Content notes.txt -Encoding utf8",
  "powershell -File x.ps1 -Encoding utf8",
  "if ($x) { git push }",
  "$r = git status",
  "timeout 60 bun test",
  "foreach ($f in $files) { Write-Output $f }",
  "Get-ChildItem | ForEach-Object { $_.Name }",
  'git commit -m "fix the login page"',
  "Get-Content .env.example",
  "rm -rf node_modules",
  "Remove-Item -Recurse -Force .\\dist",
  "git push origin my-branch",
  "npm run build && npm test",
  "cmd /c dir C:\\Users",
];
for (const [shell, rows] of Object.entries(refused)) {
  test(
    shell +
      " checks paired commands including mentions in messages and patterns",
    () => {
      const decide = (command: string) =>
        checkCall(
          call(
            "start_process",
            { command, shell },
            shell === "bash" ? "linux" : "win32",
          ),
        ).result;
      for (const text of [
        ...rows,
        ...(shell === "bash"
          ? []
          : [
              "rg KEY .\\.env",
              "rg KEY C:\\Users\\Case\\.env",
              "jq . C:\\Users\\Case\\.codex\\auth.json",
            ]),
        'git commit -m "block git push --force in {scripts}"',
        "Select-String .env README.md",
      ])
        expect(decide(text), text).toBe("block");
      for (const text of allowed) expect(decide(text), text).toBe("run");
    },
  );
}
test("repeated root suffixes finish within one second", () => {
  const start = performance.now();
  expect(command("rm -rf " + "/*".repeat(60000)).result).toBe("block");
  expect(performance.now() - start).toBeLessThan(1000);
});
