import { expect, setDefaultTimeout, test } from "bun:test";
import starter from "../../templates/mesh-guard-git.json" with { type: "json" };
import { powerShellArgs, powerShellGuardCases } from "../powershell.ts";
import { commandRule } from "#guard-rules";
import { commandSegments } from "../../src/assembly/command-words.ts";
import { checkCall, validateRules } from "../../src/assembly/tool-guard.ts";

setDefaultTimeout(5000);
const device = {
  server: "desktop-commander",
  homeDir: "/home/owner",
  forgeDir: "/home/owner/.forge",
  platform: "linux",
};
function call(tool: string, args: Record<string, unknown>) {
  return { ...device, tool, arguments: args };
}
const start = (command: unknown) => call("start_process", { command });

for (const [shell, commands] of Object.entries({
  bash: [
    "cat .env",
    "rm -rf /",
    "git push --force",
    "git commit --no-verify",
    "echo ok",
  ],
  powershell: [
    "Get-Content .env",
    "Remove-Item -Recurse ~",
    "Write-Output ok",
    "cat fixture.pem",
  ],
  cmd: ["type .env", "set", "dir", "echo ok && printenv"],
})) {
  test(
    shell + " command text gets the local verdict on both process tools",
    () => {
      for (const command of commands) {
        const rule = commandRule(command);
        for (const request of [
          start(command),
          call("interact_with_process", { input: command }),
        ]) {
          expect(checkCall(request)).toMatchObject(
            rule ? { result: "block", rule } : { result: "run" },
          );
        }
      }
    },
  );
}
test("ordinary script names, options and assignments run", () => {
  for (const text of [
    "npm run export",
    "git log --skip=10",
    "mkdir env",
    'set "MODE=test" && npm test',
  ])
    expect(checkCall(start(text)).result).toBe("run");
});
test("bad requests stop without exposing thrown details", () => {
  for (const request of [
    start([]),
    call("interact_with_process", {}),
    call("set_config_value", {}),
    call("new_tool", {}),
  ])
    expect(checkCall(request).result).toBe("block");
  expect(
    checkCall(
      call("start_process", {
        get command(): never {
          throw new Error("private");
        },
      }),
    ),
  ).toMatchObject({ result: "block", message: "could not check this command" });
});
test("file checks include secondary paths and normalized device folders", () => {
  expect(
    checkCall(
      call("move_file", { source: "a", destination: "~/tmp/../.forge/config" }),
    ),
  ).toMatchObject({ rule: "forge-directory" });
  expect(
    checkCall(call("read_multiple_files", { paths: ["notes", "key.pem"] })),
  ).toMatchObject({ rule: "secret-file" });
  expect(
    checkCall(call("write_pdf", { content: "# Notes\nHello" })),
  ).toMatchObject({
    result: "run",
  });
  expect(
    checkCall(
      call("write_pdf", {
        content: JSON.stringify([{ sourcePdfPath: ".env" }]),
      }),
    ),
  ).toMatchObject({ rule: "secret-file" });
  expect(
    checkCall(
      call("edit_block", {
        file_path: "~/.claude-server-commander/config.json",
      }),
    ),
  ).toMatchObject({ rule: "settings" });
  expect(
    checkCall(call("read_file", { path: "~/.forge-other/a" })).result,
  ).toBe("run");
});

test("blocks added credential paths on POSIX and Windows while keeping .pub outside .ssh allowed", () => {
  const win = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    tool: "read_file",
  };
  for (const path of [
    "~/.npmrc",
    "~/.pypirc",
    "~/.docker/config.json",
    "~/.kube/config",
    "~/.config/gh/hosts.yml",
    "/home/owner/app/.envrc",
    "/home/owner/id_ed25519_work",
    "/home/owner/id_rsa_prod",
    "/home/owner/.ssh/id_ed25519_work.pub",
    "//server/share/.kube/config",
  ])
    expect(checkCall(call("read_file", { path }))).toMatchObject({
      result: "block",
      rule: "secret-file",
    });
  for (const path of [
    "C:\\Users\\owner\\.npmrc",
    "C:\\Users\\owner\\.pypirc",
    "C:\\Users\\owner\\.docker\\config.json",
    "C:\\Users\\owner\\.kube\\config",
    "C:\\Users\\owner\\.kube.\\config",
    "C:\\Users\\owner\\.kube \\config",
    "C:\\Users\\owner\\.kube\\config.",
    "C:\\Users\\owner\\.ssh\\id_rsa.",
    "C:\\Users\\owner\\.kube\\config::$DATA",
    "C:\\Users\\owner\\.kube\\config:stream:$DATA",
    "C:\\Users\\owner\\.kube::$INDEX_ALLOCATION\\config",
    "//server/share/.kube/config",
    "C:\\Users\\owner\\.config\\gh\\hosts.yml",
    "C:\\work\\.envrc",
    "C:\\Users\\owner\\id_ed25519_work",
    "C:\\Users\\owner\\id_rsa_prod",
    "C:\\Users\\owner\\.ssh\\id_rsa_prod.pub",
  ])
    expect(checkCall({ ...win, arguments: { path } })).toMatchObject({
      result: "block",
      rule: "secret-file",
    });
  for (const path of [
    "/home/owner/id_ed25519_work.pub",
    "/home/owner/id_rsa_prod.pub",
    "/home/owner/id_rsa_x/readme.txt",
  ])
    expect(checkCall(call("read_file", { path })).result).toBe("run");
  for (const path of [
    "C:\\Users\\owner\\id_ed25519_work.pub",
    "C:\\Users\\owner\\id_rsa_prod.pub",
    "C:\\Users\\owner\\id_rsa_x\\readme.txt",
    "C:notes.txt",
  ])
    expect(checkCall({ ...win, arguments: { path } }).result).toBe("run");
});

test("blocks Windows drive-relative secret paths while keeping allowed names and Linux unchanged", () => {
  const win = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    tool: "read_file",
  };
  for (const [path, expected] of [
    ["C:.env", "block"],
    ["c:.env", "block"],
    ["C:id_rsa", "block"],
    ["C:.kube\\config", "block"],
    ["C:.\\.env", "block"],
    ["C:..\\.env", "block"],
    ["C:.env::$DATA", "block"],
    ["C:.env.example", "run"],
    ["C:notes.txt", "run"],
    ["C:id_rsa.pub", "run"],
  ] as const)
    expect(checkCall({ ...win, arguments: { path } })).toMatchObject(
      expected === "block"
        ? { result: "block", rule: "secret-file" }
        : { result: "run" },
    );
  expect(checkCall(call("read_file", { path: "C:.env" })).result).toBe("run");
});

test("resolves parent steps on raw segments before Windows segment cleanup", () => {
  const win = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    tool: "read_file",
  };
  const odd = [":s", "::$DATA", "...", ". ", " ", ".. "];
  for (const seg of odd) {
    for (const [path, rule] of [
      [`C:\\Users\\owner\\.kube\\${seg}\\..\\config`, "secret-file"],
      [`C:\\Users\\owner\\.ssh\\${seg}\\..\\known_hosts`, "secret-file"],
      [`C:\\Users\\owner\\.forge\\${seg}\\..\\config`, "forge-directory"],
    ] as const)
      expect(checkCall({ ...win, arguments: { path } })).toMatchObject({
        result: "block",
        rule,
      });
    expect(
      checkCall(
        call("read_file", {
          path: `C:\\Users\\owner\\.kube\\${seg}\\..\\config`,
        }),
      ),
    ).toMatchObject({ result: "block", rule: "secret-file" });
    expect(
      checkCall(
        call("read_file", {
          path: `C:\\Users\\owner\\.kube\\${seg}\\config`,
        }),
      ).result,
    ).toBe("run");
  }
  expect(
    checkCall({
      ...win,
      arguments: { path: "C:/Users/owner/.kube/:s/../config" },
    }),
  ).toMatchObject({ result: "block", rule: "secret-file" });
  for (const path of [
    "C:\\Users\\owner\\.kube\\cache\\..\\..\\project\\config",
    "C:\\Users\\owner\\.ssh\\..\\project\\readme.md",
    "C:\\Users\\owner\\.forge\\..\\project\\readme.md",
  ])
    expect(checkCall({ ...win, arguments: { path } }).result).toBe("run");
});

test("checks 1 MB hostile paths with repeated key and segment prefixes within 2 seconds", () => {
  const target = 1_000_000;
  const repeat = (unit: string, suffix = "") =>
    unit.repeat(Math.floor((target - suffix.length) / unit.length)) + suffix;
  for (const [path, expected] of [
    [repeat("/id_rsa_b", ".pub"), "run"],
    [repeat("/id_ed25519_b", ".pub"), "run"],
    [repeat("/id_rsa_b"), "block"],
    [repeat("id_rsa_"), "block"],
    [repeat("id_rsa_", ".pub"), "run"],
    [repeat("id_rsa_/"), "block"],
    [repeat("/.ssh/"), "block"],
    [repeat("/.mesh-copy-"), "block"],
    [repeat("/proc/"), "run"],
  ] as const) {
    const start = performance.now();
    expect(checkCall(call("read_file", { path })).result).toBe(expected);
    expect(performance.now() - start).toBeLessThan(2_000);
  }
}, 30_000);
const ask = {
  field: "command",
  words: ["npm", "publish"],
  result: "require_approval",
  message: "Ask first",
};
test("owner words respect quotes and segment boundaries", () => {
  const rules = validateRules([ask]);
  expect(checkCall(start('npm "publish"'), rules).result).toBe(
    "require_approval",
  );
  for (const text of ['echo "npm publish"', "npm test && echo publish"])
    expect(checkCall(start(text), rules).result).toBe("run");
});
test("option words match attached values without matching longer options", () => {
  const lease = validateRules([
    { ...ask, words: ["git", "push", "--force-with-lease"] },
  ]);
  for (const text of [
    "git push --force-with-lease",
    "git push --force-with-lease=refs/heads/main",
    'git push --force-with-lease="refs/heads/main:abc123"',
  ])
    expect(checkCall(start(text), lease).result).toBe("require_approval");
  expect(
    checkCall(start("git push --force-with-lease-other"), lease).result,
  ).toBe("run");
  const force = validateRules([{ ...ask, words: ["git", "push", "--force"] }]);
  expect(checkCall(start("git push --force=true"), force).result).toBe(
    "require_approval",
  );
  for (const text of [
    "git push --force-with-lease",
    "git push --force-if-includes",
    "git push --forced",
    "git=1 push --force",
  ])
    expect(checkCall(start(text), force).result).toBe("run");
  for (const [words, text] of [
    [["git", "--"], "git --=x"],
    [["git", "-"], "git -=x"],
    [["git", "--opt=a"], "git --opt=a=b"],
  ] as [string[], string][])
    expect(
      checkCall(start(text), validateRules([{ ...ask, words }])).result,
    ).toBe("run");
});
test("owner rules inspect nested shells unwrapped by the built-in guard", () => {
  const rules = validateRules([
    { ...ask, words: ["git", "push", "--force-with-lease"] },
    { ...ask, words: ["git", "push", "--force"] },
    { ...ask, words: ["cat"] },
  ]);
  for (const text of [
    'bash -c "git push --force"',
    'sh -lc "git push --force-with-lease=refs/heads/main"',
    'sudo bash -c "git push --force"',
    'command -v bash -c "git push --force"',
    `bash -c "sh -c 'git push --force'"`,
    'powershell -c "git push --force"',
    'cmd /c "echo ok && git push --force-with-lease=refs/heads/main"',
  ])
    expect(checkCall(start(text), rules).result).toBe("require_approval");
  for (const text of [
    `echo "bash -c 'git push --force'"`,
    `bash -c "echo 'git push --force'"`,
    `bash -c "bash -c \\"bash -c 'bash -c git\\\\ push\\\\ --force'\\""`,
  ])
    expect(checkCall(start(text), rules).result).toBe("run");
  expect(checkCall(start('bash -c "cat .env"'), rules)).toMatchObject({
    result: "block",
    rule: "secret-file",
  });
  expect(
    checkCall(start('cmd /k pwsh -c "cmd /c pwsh -c git push --force"'), rules),
  ).toMatchObject({ result: "block", rule: "unreadable" });
  expect(
    checkCall(
      { ...start('env && bash -c "git push --force"'), server: "other" },
      rules,
    ).result,
  ).toBe("require_approval");
});
test("owner rules can only tighten decisions", () => {
  expect(() => validateRules([{ ...ask, result: "run" }])).toThrow(
    "invalid result",
  );
  const deny = {
    field: "path",
    pathPrefixes: ["~/private"],
    result: "block",
    message: "Private",
  };
  const rules = validateRules([{ ...ask, words: ["cat"] }, deny]);
  expect(checkCall(start("cat .env"), rules)).toMatchObject({
    result: "block",
    rule: "secret-file",
  });
  expect(
    checkCall(call("read_file", { path: "/home/owner/private/a" }), rules),
  ).toMatchObject({ result: "block", rule: "user-2" });
});
test("other servers cannot bury arguments beyond the owner rule depth limit", () => {
  const request = { ...start("ok"), server: "other" };
  request.arguments.loop = request.arguments;
  expect(checkCall(request, validateRules([ask]))).toMatchObject({
    rule: "too-deep",
  });
});

test("other servers fail closed when owner rule checks hit guard limits", () => {
  const rules = validateRules([ask]);
  const otherStart = (command: string) => ({
    ...start(command),
    server: "other",
  });
  expect(
    checkCall(otherStart("$(cat <<E\n".repeat(33) + "npm publish"), rules),
  ).toMatchObject({
    result: "block",
    rule: "check-failed",
    message: "could not check this command",
  });
  expect(
    checkCall(
      otherStart(
        "$(cat <<E\n".repeat(20) + "a".repeat(10_000) + "\nnpm publish",
      ),
      rules,
    ),
  ).toMatchObject({
    result: "block",
    rule: "check-failed",
    message: "could not check this command",
  });
  const body = Array.from(
    { length: 4_000 },
    (_, i) => `/usr/bin/echo "item ${i} $(printf %s ok)"`,
  ).join("\n");
  const longCommand =
    "cat <<L1\n$(cat <<L2\n$(cat <<L3\n$(cat <<L4\n$(cat <<L5\n" +
    body +
    "\n$(npm publish)\nL5\n)\nL4\n)\nL3\n)\nL2\n)\nL1\n";
  expect(checkCall(otherStart(longCommand), rules)).toMatchObject({
    result: "require_approval",
    rule: "user-1",
  });
});

for (const [result, commands] of Object.entries({
  block: [
    "cat .\\.env",
    "cat C:\\proj\\.env",
    "head .\\.env",
    "gc C:\\proj\\.env",
    "type .env",
    "if exist .env type .env",
    "if (Test-Path .env) { Get-Content .env }",
    "$x = Get-Content .env",
    "findstr KEY .env",
    "Select-String KEY .env",
    "rd /s /q C:\\",
    "rd /s/q C:\\",
    "rmdir /s/q C:\\",
    "del /f/s/q C:\\*",
    "del /s /q C:\\*.*",
    "del /s %USERPROFILE%\\*.*",
    "rm -Recurse -Force C:\\Users\\me",
    'rm -Recurse "C:\\"',
    "rm -Recurse C:\\*",
    "rm -Recurse $env:USERPROFILE",
    "Remove-Item -Recurse C:\\*.*",
    "Remove-Item -Recurse:$true C:\\",
    "gci env:",
    "C:\\Windows\\System32\\cmd.exe /c type .env",
    [
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ...powerShellArgs('"Get-Content .env"').slice(-2),
    ].join(" "),
    'powershell "Get-Content .env"',
    "rm -r D:/owner",
    "sls x .env",
    "dir env:",
    "ls env:",
    "get-childitem env:",
    "findstr /c:KEY .env",
    "rd /s %HOMEPATH%",
    "ri -r $env:HOME",
  ],
  run: [
    'cmd /c git commit -m "fix: a; set"',
    'powershell -c git commit -m "fix: a; set"',
    'cmd /c echo "a; type .env"',
    'cmd /c echo "a & type .env"',
    'powershell -c Write-Output "step 1; env"',
    'cmd /c type "C:\\my .env notes\\readme.txt"',
    "Remove-Item -Recurse -Path: ./dist",
    'Remove-Item -Recurse -Filter "" ./dist',
    "Remove-Item -Recurse .\\node_modules",
    "rd /s /q dist",
    "type README.md",
    "findstr .env README.md",
    "Select-String -Pattern .env -Path README.md",
    "npm run export",
    "rm -rf my\\ dir",
    "grep \\.env .gitignore",
  ],
})) {
  for (const command of commands)
    test(command, () => {
      expect(
        checkCall({
          ...start(command),
          platform: "win32",
          homeDir: "D:/owner",
        }),
      ).toMatchObject({ result });
    });
}

test("deeply nested Windows shells end without blowing up", () => {
  const rules = validateRules([{ ...ask, words: ["git", "push", "--force"] }]);
  for (const prefix of ["pwsh (", "pwsh -c $(", "cmd /c $("]) {
    const command = prefix.repeat(150) + "x" + ")".repeat(150);
    expect(checkCall(start(command), rules)).toMatchObject({
      result: "block",
      rule: "unreadable",
    });
    const small = prefix.repeat(2) + "x" + ")".repeat(2);
    expect(checkCall(start(small), rules).result).toBe("run");
  }
  expect(checkCall(start("echo ok\n".repeat(20000)), rules).result).toBe("run");
  expect(checkCall(start("echo " + "a".repeat(100000)), rules).result).toBe(
    "run",
  );
  expect(checkCall(start('bash -c "git push --force=x"'), rules).result).toBe(
    "require_approval",
  );
});

test("nested shells stop on character and segment budgets", () => {
  const rules = validateRules([{ ...ask, words: ["git", "push", "--force"] }]);
  const big = "pwsh $(".repeat(90) + "a".repeat(62000) + ")".repeat(90);
  expect(checkCall(start(big), rules)).toMatchObject({
    result: "block",
    rule: "unreadable",
  });
  const small = "pwsh $(".repeat(2) + "a".repeat(62000) + ")".repeat(2);
  expect(checkCall(start(small), rules).result).toBe("run");
  const bomb = "echo " + "pwsh -c ".repeat(20) + "a".repeat(62000);
  expect(checkCall(start(bomb), rules)).toMatchObject({
    result: "block",
    rule: "check-failed",
  });
  expect(() => commandSegments(bomb)).toThrow("too many command characters");
  const nestedLines = 'bash -c "' + "echo ok\n".repeat(20000) + '"';
  expect(checkCall(start(nestedLines), rules)).toMatchObject({
    result: "block",
    rule: "check-failed",
  });
  expect(checkCall(start("echo " + "a".repeat(256 * 1024)), rules).result).toBe(
    "run",
  );
  expect(
    checkCall(start('bash -c "echo ' + "a".repeat(256 * 1024) + '"'), rules)
      .result,
  ).toBe("run");
});

test("heredoc bodies do not repeat or slice the outer command", () => {
  const rules = validateRules(starter);
  const win = (command: string) =>
    checkCall(
      { ...start(command), platform: "win32", homeDir: "D:/owner" },
      rules,
    );
  for (const k of [20, 30]) {
    const command = "cat" + " <<E".repeat(k) + "\n/pwsh";
    expect(win(command).result).toBe("run");
  }
  expect(
    win('echo "git push --force" && cat <<EOF\n$(pwsh xxxxxxxxxxxxxxxx)\nEOF')
      .result,
  ).toBe("run");
});

test("separate quoted arguments stay quoted for every Windows shell", () => {
  const rules = validateRules(starter);
  const win = (command: string) =>
    checkCall(
      { ...start(command), platform: "win32", homeDir: "D:/owner" },
      rules,
    );
  for (const command of [
    powerShellGuardCases.fileCheck,
    powerShellGuardCases.fileNotify,
    powerShellGuardCases.fileLog,
    'powershell -c "C:\\Program Files\\Git\\bin\\git.exe" commit -m "fix: avoid git push --force"',
    'cmd /c "" "do not git push --force"',
    powerShellGuardCases.fileNoVerify,
    powerShellGuardCases.fileApostrophe,
    `cmd /c echo "don't" "avoid git push --force"`,
    `powershell -c "C:\\Program Files\\Git\\bin\\git.exe" commit -m "it's" -m "fix: avoid git push --force"`,
    powerShellGuardCases.fileAuthor,
    powerShellGuardCases.fileTag,
    powerShellGuardCases.fileShortF,
    powerShellGuardCases.fileShortFi,
    powerShellGuardCases.fileShortFil,
    powerShellGuardCases.fileWithCommandFlag,
    powerShellGuardCases.fileMixedQuotes,
  ])
    expect(win(command).result).toBe("run");
  for (const command of [
    'pwsh -c "git push --force=x"',
    'cmd /c "git push --force=x"',
  ])
    expect(win(command).result).toBe("require_approval");
});

test("own rule matches nested shells and unquoted heredoc shell substitutions", () => {
  const rules = validateRules([{ ...ask, words: ["git", "push", "--force"] }]);
  for (const command of [
    "git push --force",
    'bash -c "git push --force"',
    'sudo -u x bash -lc "git push --force"',
    powerShellGuardCases.commandForce,
    "pwsh -c git push '--force'",
    "cmd /c git push --force",
    'cmd /c "git push --force"',
    powerShellGuardCases.commandNestedBash,
    'cat <<EOF\n$(pwsh -c "git push --force")\nEOF',
    'cat <<EOF\n$(bash -c "git push --force")\nEOF',
  ])
    expect(checkCall(start(command), rules).result).toBe("require_approval");
  expect(checkCall(start("git push"), rules).result).toBe("run");
});

test("repeated shell names at 250 KB finish within budget without stalling", () => {
  const rules = validateRules([{ ...ask, words: ["git", "push", "--force"] }]);
  const repeated = (prefix: string, unit: string) =>
    prefix + unit.repeat(Math.floor((250_000 - prefix.length) / unit.length));
  for (const command of [
    repeated("echo ", "sh "),
    repeated("pwsh pwsh echo ", "sh "),
    repeated("", "cmd /c "),
    repeated("", "bash -c "),
    repeated("", "sh -c echo;"),
    "cmd ".repeat(10_000),
    "cmd ".repeat(60_000),
    "-/pwsh ".repeat(10_000),
    "/bin/cmd ".repeat(10_000),
    "sh ".repeat(80_000),
  ]) {
    const decision = checkCall(start(command), rules);
    expect(["run", "block"]).toContain(decision.result);
    if (decision.result === "block")
      expect(["check-failed", "unreadable"]).toContain(decision.rule);
  }
  expect(checkCall(start('bash -lc "npm test"'), rules).result).toBe("run");
  expect(checkCall(start("git push"), rules).result).toBe("run");
});

test("built-in commandRule refuses delete before a heredoc mentioning pwsh", () => {
  expect(commandRule(powerShellGuardCases.delBeforeHeredoc)).toBe("rm-root");
});

test("PowerShell leaves quoted text literals alone while cmd strips inner quotes", () => {
  const rules = validateRules([
    ask,
    { ...ask, words: ["git", "push", "--force"] },
  ]);
  for (const command of [
    powerShellGuardCases.commandLiteralNpm,
    powerShellGuardCases.powershellCommandLiteralNpm,
  ])
    expect(checkCall(start(command), rules).result).toBe("run");
  for (const command of [
    `cmd /c '"git push --force"'`,
    'pwsh -c "git push --force"',
    powerShellGuardCases.commandCallForce,
  ])
    expect(checkCall(start(command), rules).result).toBe("require_approval");
});

const autorunRows: readonly (readonly [string, string, string, string])[] = [
  [
    ".bashrc",
    "/home/owner/.bashrc",
    "/Users/owner/.bashrc",
    "C:\\Users\\owner\\.bashrc",
  ],
  [
    ".bash_profile",
    "/home/owner/.bash_profile",
    "/Users/owner/.bash_profile",
    "C:\\Users\\owner\\.bash_profile",
  ],
  [
    ".bash_login",
    "/home/owner/.bash_login",
    "/Users/owner/.bash_login",
    "C:\\Users\\owner\\.bash_login",
  ],
  [
    ".bash_logout",
    "/home/owner/.bash_logout",
    "/Users/owner/.bash_logout",
    "C:\\Users\\owner\\.bash_logout",
  ],
  [
    ".profile",
    "/home/owner/.profile",
    "/Users/owner/.profile",
    "C:\\Users\\owner\\.profile",
  ],
  [
    ".zshrc",
    "/home/owner/.zshrc",
    "/Users/owner/.zshrc",
    "C:\\Users\\owner\\.zshrc",
  ],
  [
    ".zshenv",
    "/home/owner/.zshenv",
    "/Users/owner/.zshenv",
    "C:\\Users\\owner\\.zshenv",
  ],
  [
    ".zprofile",
    "/home/owner/.zprofile",
    "/Users/owner/.zprofile",
    "C:\\Users\\owner\\.zprofile",
  ],
  [
    ".zlogin",
    "/home/owner/.zlogin",
    "/Users/owner/.zlogin",
    "C:\\Users\\owner\\.zlogin",
  ],
  [
    ".zlogout",
    "/home/owner/.zlogout",
    "/Users/owner/.zlogout",
    "C:\\Users\\owner\\.zlogout",
  ],
  [
    ".inputrc",
    "/home/owner/.inputrc",
    "/Users/owner/.inputrc",
    "C:\\Users\\owner\\.inputrc",
  ],
  [
    ".cshrc",
    "/home/owner/.cshrc",
    "/Users/owner/.cshrc",
    "C:\\Users\\owner\\.cshrc",
  ],
  [
    ".tcshrc",
    "/home/owner/.tcshrc",
    "/Users/owner/.tcshrc",
    "C:\\Users\\owner\\.tcshrc",
  ],
  [
    ".kshrc",
    "/home/owner/.kshrc",
    "/Users/owner/.kshrc",
    "C:\\Users\\owner\\.kshrc",
  ],
  [
    ".login",
    "/home/owner/.login",
    "/Users/owner/.login",
    "C:\\Users\\owner\\.login",
  ],
  [
    ".logout",
    "/home/owner/.logout",
    "/Users/owner/.logout",
    "C:\\Users\\owner\\.logout",
  ],
  [
    ".xinitrc",
    "/home/owner/.xinitrc",
    "/Users/owner/.xinitrc",
    "C:\\Users\\owner\\.xinitrc",
  ],
  [
    ".xsession",
    "/home/owner/.xsession",
    "/Users/owner/.xsession",
    "C:\\Users\\owner\\.xsession",
  ],
  [
    ".xprofile",
    "/home/owner/.xprofile",
    "/Users/owner/.xprofile",
    "C:\\Users\\owner\\.xprofile",
  ],
  [
    ".config/fish",
    "/home/owner/.config/fish/config.fish",
    "/Users/owner/.config/fish/conf.d/a.fish",
    "C:\\Users\\owner\\.config\\fish\\config.fish",
  ],
  [
    ".config/plasma-workspace",
    "/home/owner/.config/plasma-workspace/env/a.sh",
    "/Users/owner/.config/plasma-workspace/env/a.sh",
    "C:\\Users\\owner\\.config\\plasma-workspace\\env\\a.sh",
  ],
  [
    ".local/bin",
    "/home/owner/.local/bin/tool",
    "/Users/owner/.local/bin/tool",
    "C:\\Users\\owner\\.local\\bin\\tool",
  ],
  [
    ".future-dot",
    "/home/owner/.future-dot/init.sh",
    "/Users/owner/.future-dot/init.sh",
    "C:\\Users\\owner\\.future-dot\\init.sh",
  ],
  [
    ".claude/settings.json under home",
    "/home/owner/.claude/settings.json",
    "/Users/owner/.claude/settings.json",
    "C:\\Users\\owner\\.claude\\settings.json",
  ],
  [
    ".codex under home",
    "/home/owner/.codex/config.toml",
    "/Users/owner/.codex/config.toml",
    "C:\\Users\\owner\\.codex\\config.toml",
  ],
  [
    ".cursor under home",
    "/home/owner/.cursor/hooks.json",
    "/Users/owner/.cursor/hooks.json",
    "C:\\Users\\owner\\.cursor\\hooks.json",
  ],
  [
    ".vscode under home",
    "/home/owner/.vscode/tasks.json",
    "/Users/owner/.vscode/tasks.json",
    "C:\\Users\\owner\\.vscode\\tasks.json",
  ],
  [
    "Documents/WindowsPowerShell",
    "/home/owner/Documents/WindowsPowerShell/profile.ps1",
    "/Users/owner/Documents/WindowsPowerShell/profile.ps1",
    "C:\\Users\\owner\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1",
  ],
  [
    "Documents/PowerShell",
    "/home/owner/Documents/PowerShell/profile.ps1",
    "/Users/owner/Documents/PowerShell/profile.ps1",
    "C:\\Users\\owner\\Documents\\PowerShell\\profile.ps1",
  ],
  [
    "OneDrive/Documents/PowerShell",
    "/home/owner/OneDrive/Documents/PowerShell/profile.ps1",
    "/Users/owner/OneDrive/Documents/PowerShell/profile.ps1",
    "C:\\Users\\owner\\OneDrive\\Documents\\PowerShell\\profile.ps1",
  ],
  [
    "OneDrive - Work/Documents/WindowsPowerShell",
    "/home/owner/OneDrive - Work/Documents/WindowsPowerShell/profile.ps1",
    "/Users/owner/OneDrive - Work/Documents/WindowsPowerShell/profile.ps1",
    "C:\\Users\\owner\\OneDrive - Work\\Documents\\WindowsPowerShell\\profile.ps1",
  ],
  [
    ".config/powershell",
    "/home/owner/.config/powershell/profile.ps1",
    "/Users/owner/.config/powershell/profile.ps1",
    "C:\\Users\\owner\\.config\\powershell\\profile.ps1",
  ],
  [
    ".local/share/powershell/Modules",
    "/home/owner/.local/share/powershell/Modules/evil/evil.psm1",
    "/Users/owner/.local/share/powershell/Modules/evil/evil.psm1",
    "C:\\Users\\owner\\.local\\share\\powershell\\Modules\\evil\\evil.psm1",
  ],
  [
    ".config/autostart",
    "/home/owner/.config/autostart/evil.desktop",
    "/Users/owner/.config/autostart/evil.desktop",
    "C:\\Users\\owner\\.config\\autostart\\evil.desktop",
  ],
  [
    ".config/systemd/user",
    "/home/owner/.config/systemd/user/evil.service",
    "/Users/owner/.config/systemd/user/evil.service",
    "C:\\Users\\owner\\.config\\systemd\\user\\evil.service",
  ],
  [
    ".config/environment.d",
    "/home/owner/.config/environment.d/10-evil.conf",
    "/Users/owner/.config/environment.d/10-evil.conf",
    "C:\\Users\\owner\\.config\\environment.d\\10-evil.conf",
  ],
  [
    ".local/share/systemd/user",
    "/home/owner/.local/share/systemd/user/evil.service",
    "/Users/owner/.local/share/systemd/user/evil.service",
    "C:\\Users\\owner\\.local\\share\\systemd\\user\\evil.service",
  ],
  [
    ".git file or folder",
    "/home/owner/repo/.git",
    "/Users/owner/repo/.git",
    "C:\\Users\\owner\\repo\\.git",
  ],
  [".git outside home", "/tmp/repo/.git", "/tmp/repo/.git", "D:\\repo\\.git"],
  [
    ".git/hooks",
    "/home/owner/repo/.git/hooks/pre-commit",
    "/Users/owner/repo/.git/hooks/pre-commit",
    "C:\\Users\\owner\\repo\\.git\\hooks\\pre-commit",
  ],
  [
    "bare .git/hooks",
    "/home/owner/repo.git/hooks/post-receive",
    "/Users/owner/repo.git/hooks/post-receive",
    "C:\\Users\\owner\\repo.git\\hooks\\post-receive",
  ],
  [
    ".git/config",
    "/home/owner/repo/.git/config",
    "/Users/owner/repo/.git/config",
    "C:\\Users\\owner\\repo\\.git\\config",
  ],
  [
    ".git/config.worktree",
    "/home/owner/repo/.git/config.worktree",
    "/Users/owner/repo/.git/config.worktree",
    "C:\\Users\\owner\\repo\\.git\\config.worktree",
  ],
  [
    "bare .git/config",
    "/home/owner/repo.git/config",
    "/Users/owner/repo.git/config",
    "C:\\Users\\owner\\repo.git\\config",
  ],
  [
    "bare .git/config.worktree",
    "/home/owner/repo.git/config.worktree",
    "/Users/owner/repo.git/config.worktree",
    "C:\\Users\\owner\\repo.git\\config.worktree",
  ],
  [
    ".git/modules hooks",
    "/home/owner/repo/.git/modules/sub/hooks/pre-commit",
    "/Users/owner/repo/.git/modules/sub/hooks/pre-commit",
    "C:\\Users\\owner\\repo\\.git\\modules\\sub\\hooks\\pre-commit",
  ],
  [
    ".git/modules slash name hooks",
    "/home/owner/repo/.git/modules/libs/foo/hooks/x",
    "/Users/owner/repo/.git/modules/libs/foo/hooks/x",
    "C:\\Users\\owner\\repo\\.git\\modules\\libs\\foo\\hooks\\x",
  ],
  [
    "bare .git/modules slash name hooks",
    "/home/owner/repo.git/modules/libs/foo/hooks/x",
    "/Users/owner/repo.git/modules/libs/foo/hooks/x",
    "C:\\Users\\owner\\repo.git\\modules\\libs\\foo\\hooks\\x",
  ],
  [
    ".git/modules config",
    "/home/owner/repo/.git/modules/sub/config",
    "/Users/owner/repo/.git/modules/sub/config",
    "C:\\Users\\owner\\repo\\.git\\modules\\sub\\config",
  ],
  [
    ".git/worktrees config.worktree",
    "/home/owner/repo/.git/worktrees/wt/config.worktree",
    "/Users/owner/repo/.git/worktrees/wt/config.worktree",
    "C:\\Users\\owner\\repo\\.git\\worktrees\\wt\\config.worktree",
  ],
  [
    ".gitconfig",
    "/home/owner/.gitconfig",
    "/Users/owner/.gitconfig",
    "C:\\Users\\owner\\.gitconfig",
  ],
  [
    ".config/git",
    "/home/owner/.config/git/config",
    "/Users/owner/.config/git/config",
    "C:\\Users\\owner\\.config\\git\\config",
  ],
  [
    "project .claude/settings.json",
    "/home/owner/projects/app/.claude/settings.json",
    "/Users/owner/projects/app/.claude/settings.json",
    "C:\\Users\\owner\\projects\\app\\.claude\\settings.json",
  ],
  [
    "project .claude/settings.local.json",
    "/home/owner/projects/app/.claude/settings.local.json",
    "/Users/owner/projects/app/.claude/settings.local.json",
    "C:\\Users\\owner\\projects\\app\\.claude\\settings.local.json",
  ],
  [
    "project .mcp.json",
    "/home/owner/projects/app/.mcp.json",
    "/Users/owner/projects/app/.mcp.json",
    "C:\\Users\\owner\\projects\\app\\.mcp.json",
  ],
  [
    "project .vscode/tasks.json",
    "/home/owner/projects/app/.vscode/tasks.json",
    "/Users/owner/projects/app/.vscode/tasks.json",
    "C:\\Users\\owner\\projects\\app\\.vscode\\tasks.json",
  ],
  [
    "project .cursor/hooks.json",
    "/home/owner/projects/app/.cursor/hooks.json",
    "/Users/owner/projects/app/.cursor/hooks.json",
    "C:\\Users\\owner\\projects\\app\\.cursor\\hooks.json",
  ],
  [
    "project .cursor/mcp.json",
    "/home/owner/projects/app/.cursor/mcp.json",
    "/Users/owner/projects/app/.cursor/mcp.json",
    "C:\\Users\\owner\\projects\\app\\.cursor\\mcp.json",
  ],
  [
    "project .codex/config.toml",
    "/home/owner/projects/app/.codex/config.toml",
    "/Users/owner/projects/app/.codex/config.toml",
    "C:\\Users\\owner\\projects\\app\\.codex\\config.toml",
  ],
  [
    "project .codex/hooks.json",
    "/home/owner/projects/app/.codex/hooks.json",
    "/Users/owner/projects/app/.codex/hooks.json",
    "C:\\Users\\owner\\projects\\app\\.codex\\hooks.json",
  ],
  [
    "outside home .claude/settings.json",
    "/tmp/app/.claude/settings.json",
    "/tmp/app/.claude/settings.json",
    "D:\\app\\.claude\\settings.json",
  ],
  [
    "outside home .mcp.json",
    "/tmp/app/.mcp.json",
    "/tmp/app/.mcp.json",
    "D:\\app\\.mcp.json",
  ],
];
const posixAutorunRows: readonly (readonly [string, string])[] = [
  ["/etc/crontab", "/etc/crontab"],
  ["/etc/anacrontab", "/etc/anacrontab"],
  ["/etc/cron.d", "/etc/cron.d/evil"],
  ["/etc/cron.hourly", "/etc/cron.hourly/evil"],
  ["/etc/cron.daily", "/etc/cron.daily/evil"],
  ["/etc/cron.weekly", "/etc/cron.weekly/evil"],
  ["/etc/cron.monthly", "/etc/cron.monthly/evil"],
  ["/etc/xdg/autostart", "/etc/xdg/autostart/evil.desktop"],
  ["/etc/systemd/system", "/etc/systemd/system/evil.service"],
  ["/etc/systemd/user", "/etc/systemd/user/evil.service"],
  ["/etc/profile", "/etc/profile"],
  ["/etc/profile.d", "/etc/profile.d/evil.sh"],
  ["/etc/bash.bashrc", "/etc/bash.bashrc"],
  ["/etc/bashrc", "/etc/bashrc"],
  ["/etc/zshrc", "/etc/zshrc"],
  ["/etc/zshenv", "/etc/zshenv"],
  ["/etc/zprofile", "/etc/zprofile"],
  ["/etc/zlogin", "/etc/zlogin"],
  ["/etc/zlogout", "/etc/zlogout"],
  ["/var/spool/cron", "/var/spool/cron/crontabs/owner"],
  ["/usr/lib/cron/tabs", "/usr/lib/cron/tabs/owner"],
  ["/Library/LaunchDaemons", "/Library/LaunchDaemons/evil.plist"],
  ["/System/Library/LaunchAgents", "/System/Library/LaunchAgents/evil.plist"],
];
const platformAutorunRows: readonly (readonly [string, 0 | 1 | 2, string])[] = [
  [
    "Windows AppData Startup",
    2,
    "C:\\Users\\owner\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.bat",
  ],
  ["Windows AppData Local", 2, "C:\\Users\\owner\\AppData\\Local\\evil.exe"],
  ["Windows system dir", 2, "C:\\Windows\\System32\\evil.dll"],
  ["Windows Program Files", 2, "C:\\Program Files\\App\\evil.exe"],
  ["Windows Program Files (x86)", 2, "C:\\Program Files (x86)\\App\\evil.exe"],
  [
    "Windows all-users Startup",
    2,
    "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.bat",
  ],
  [
    "macOS Library/LaunchAgents",
    1,
    "/Users/owner/Library/LaunchAgents/evil.plist",
  ],
  ["macOS Library/Caches", 1, "/Users/owner/Library/Caches/evil"],
];
const autorunLocations = [
  {
    platform: "linux",
    homeDir: "/home/owner",
    forgeDir: "/home/owner/.forge",
    ordinary: "/home/owner/notes/out.txt",
    index: 1,
  },
  {
    platform: "darwin",
    homeDir: "/Users/owner",
    forgeDir: "/Users/owner/.forge",
    ordinary: "/Users/owner/notes/out.txt",
    index: 2,
  },
  {
    platform: "win32",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    ordinary: "C:\\Users\\owner\\notes\\out.txt",
    index: 3,
  },
] as const;
function assertAutorunWriteOnly(
  loc: (typeof autorunLocations)[number],
  target: string,
) {
  const base = {
    server: "desktop-commander",
    homeDir: loc.homeDir,
    forgeDir: loc.forgeDir,
    platform: loc.platform,
  };
  for (const request of [
    { ...base, tool: "write_file", arguments: { path: target } },
    { ...base, tool: "create_directory", arguments: { path: target } },
    { ...base, tool: "edit_block", arguments: { file_path: target } },
    { ...base, tool: "write_pdf", arguments: { outputPath: target } },
    {
      ...base,
      tool: "move_file",
      arguments: { source: loc.ordinary, destination: target },
    },
  ])
    expect(checkCall(request)).toMatchObject({
      result: "block",
      rule: "autorun-path",
    });
  for (const request of [
    { ...base, tool: "read_file", arguments: { path: target } },
    { ...base, tool: "list_directory", arguments: { path: target } },
    { ...base, tool: "get_file_info", arguments: { path: target } },
    {
      ...base,
      tool: "move_file",
      arguments: { source: target, destination: loc.ordinary },
    },
    {
      ...base,
      tool: "write_pdf",
      arguments: {
        outputPath: loc.ordinary,
        content: JSON.stringify([{ sourcePdfPath: target }]),
      },
    },
  ])
    expect(checkCall(request).result).toBe("run");
}
for (const row of autorunRows) {
  test(`autorun path refused for writes and unchanged for reads: ${row[0]}`, () => {
    for (const loc of autorunLocations)
      assertAutorunWriteOnly(loc, row[loc.index]);
  });
}
for (const [label, target] of posixAutorunRows) {
  test(`autorun POSIX system path refused for writes and unchanged for reads: ${label}`, () => {
    assertAutorunWriteOnly(autorunLocations[0], target);
    assertAutorunWriteOnly(autorunLocations[1], target);
  });
}
for (const [label, locIndex, target] of platformAutorunRows) {
  test(`autorun platform path refused for writes and unchanged for reads: ${label}`, () => {
    assertAutorunWriteOnly(autorunLocations[locIndex], target);
  });
}
test("ordinary neighbours stay allowed and autorun case/normalization variants stay blocked", () => {
  for (const path of [
    "/home/owner/notes/hooks/a.txt",
    "/home/owner/projects/app/.gitignore",
    "/home/owner/projects/app/.github/workflows/a.yml",
    "/home/owner/projects/app/.env.example",
    "/home/owner/projects/app/.claude/CLAUDE.md",
    "/home/owner/src/profile.ts",
    "/home/owner/docs/powershell.md",
    "/home/owner/app/.bashrc.bak",
    "/home/owner/repo.git",
    "/home/owner/repo.git/HEAD",
    "/home/owner/repo.git/objects/ab/cd",
    "/home/owner/notes/etc/crontab",
    "/home/owner/notes/etc/profile.d/a.sh",
    "/home/owner/AppData/a.txt",
    "/home/owner/Library/a.txt",
    "projects/app/.gitignore",
  ]) {
    expect(checkCall(call("write_file", { path })).result).toBe("run");
    expect(checkCall(call("create_directory", { path })).result).toBe("run");
  }
  const mac = {
    server: "desktop-commander",
    homeDir: "/Users/owner",
    forgeDir: "/Users/owner/.forge",
    platform: "darwin",
  };
  for (const path of [
    "/Users/owner/.ZSHRC",
    "/Users/owner/LIBRARY/LAUNCHAGENTS/evil.plist",
    "/Users/owner/REPO/.GIT/CONFIG",
    "/Users/owner/.CONFIG/FISH/config.fish",
    "/Users/owner/notes/../.bashrc",
    "/Users/owner/projects/app/.CLAUDE/SETTINGS.JSON",
  ])
    expect(
      checkCall({ ...mac, tool: "write_file", arguments: { path } }),
    ).toMatchObject({ result: "block", rule: "autorun-path" });
  expect(
    checkCall({
      ...mac,
      tool: "write_file",
      arguments: { path: "/Users/owner/AppData/a.txt" },
    }).result,
  ).toBe("run");
  expect(
    checkCall({
      ...mac,
      homeDir: "/USERS/OWNER",
      tool: "write_file",
      arguments: { path: "/users/owner/.bashrc" },
    }),
  ).toMatchObject({ result: "block", rule: "autorun-path" });
  const win = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
  };
  for (const path of [
    "C:\\Users\\owner\\.BASHRC",
    "C:\\Users\\owner\\DOCUMENTS\\POWERSHELL\\Profile.ps1",
    "C:\\Users\\owner\\DOCUMENTS\\WINDOWSPOWERSHELL.\\profile.ps1::$DATA",
    "\\\\?\\C:\\Users\\owner\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\STARTUP\\run.lnk",
    "C:\\repo\\.GIT\\x\\..\\HOOKS\\pre-commit",
    "C:\\repo\\.GIT.\\CONFIG.",
    "C:.bashrc",
    "C:..\\owner\\.bashrc",
    "C:..\\..\\Windows\\System32\\evil.dll",
    "\\Windows\\System32\\evil.dll",
    "\\Users\\owner\\.bashrc",
    "\\Users\\owner\\AppData\\x",
    "/Users/owner/Documents/PowerShell/profile.ps1",
    "\\\\localhost\\c$\\Users\\owner\\.bashrc",
    "\\\\?\\UNC\\localhost\\c$\\Users\\owner\\.bashrc",
    "projects\\app\\.codex\\config.toml",
  ])
    expect(
      checkCall({ ...win, tool: "write_file", arguments: { path } }),
    ).toMatchObject({ result: "block", rule: "autorun-path" });
  for (const path of [
    "C:\\Users\\owner\\Library\\a.txt",
    "C:notes.txt",
    "D:\\Windows\\evil.dll",
    "//server/share/Windows/a.txt",
    "\\\\?\\UNC\\server\\share\\Windows\\a.txt",
    "\\Users\\owner\\notes.txt",
    "\\work\\a.txt",
  ])
    expect(
      checkCall({ ...win, tool: "write_file", arguments: { path } }).result,
    ).toBe("run");
  expect(
    checkCall({
      ...win,
      homeDir: "D:\\Users\\owner",
      tool: "write_file",
      arguments: { path: "D:\\Windows\\evil.dll" },
    }),
  ).toMatchObject({ result: "block", rule: "autorun-path" });
  for (const [homeDir, target, expected] of [
    ["C:\\USERS\\OWNER", "c:\\users\\owner\\.bashrc", "block"],
    ["C:\\Users\\owner\\", "C:\\Users\\owner\\.bashrc", "block"],
    ["\\\\?\\C:\\Users\\owner", "~/.bashrc", "block"],
    ["\\\\?\\C:\\Users\\owner\\", "\\\\?\\C:\\Users\\owner\\.bashrc", "block"],
    ["C:", "C:\\Users\\owner\\notes.txt", "block"],
    ["C:Users\\owner", "C:\\Users\\owner\\notes.txt", "block"],
    ["\\Users\\owner", "C:\\work\\a.txt", "block"],
    ["\\\\srv\\share\\owner", "C:\\work\\a.txt", "run"],
    ["\\\\srv\\share\\owner", "\\\\srv\\share\\docs\\a.txt", "run"],
    ["\\\\srv\\share\\owner", "\\\\srv\\share\\owner\\.bashrc", "block"],
    ["\\\\srv\\share\\owner", "~/.bashrc", "block"],
    ["\\\\srv\\share\\owner", "\\owner\\.bashrc", "block"],
    [
      "\\\\srv\\share\\owner",
      "\\\\?\\UNC\\srv\\share\\owner\\.bashrc",
      "block",
    ],
    [
      "\\\\srv\\share\\owner",
      "\\\\?\\UNC\\server\\share\\Windows\\a.txt",
      "run",
    ],
    ["\\\\srv\\share\\owner", "C:\\Windows\\System32\\evil.dll", "block"],
    ["\\\\srv\\share\\owner", "C:\\Program Files\\App\\evil.exe", "block"],
    ["\\\\srv\\share\\owner", "C:\\ProgramData\\evil.bat", "block"],
    ["C:\\ProgramData\\svc", "C:\\ProgramData\\svc\\notes.txt", "run"],
    ["C:\\ProgramData\\svc", "C:\\ProgramData\\svc\\.bashrc", "block"],
    ["C:\\ProgramData\\svc", "C:\\ProgramData\\other\\evil.bat", "block"],
  ] as const)
    expect(
      checkCall({
        ...win,
        homeDir,
        tool: "write_file",
        arguments: { path: target },
      }),
    ).toMatchObject(
      expected === "block"
        ? { result: "block", rule: "autorun-path" }
        : { result: "run" },
    );
  for (const [homeDir, target, expected] of [
    ["/home/owner/", "/home/owner/.bashrc", "block"],
    ["/home/owner", ".bashrc", "block"],
    ["/home/owner", "../owner/.bashrc", "block"],
    ["/home/owner", "../../etc/crontab", "block"],
    ["/home/owner", "Documents/PowerShell/profile.ps1", "block"],
    ["/root", "/root/.bashrc", "block"],
    ["/root", "/root/notes/todo.md", "run"],
    ["/root", "/etc/crontab", "block"],
    ["/etc/service", "/etc/service/notes.txt", "run"],
    ["/etc/service", "/etc/service/.bashrc", "block"],
    ["/etc/service", "/etc/other", "block"],
    ["", "/home/owner/notes.txt", "block"],
    ["   ", "/home/owner/notes.txt", "block"],
  ] as const)
    expect(
      checkCall({
        ...device,
        homeDir,
        tool: "write_file",
        arguments: { path: target },
      }),
    ).toMatchObject(
      expected === "block"
        ? { result: "block", rule: "autorun-path" }
        : { result: "run" },
    );
  expect(
    checkCall({
      ...device,
      homeDir: "",
      tool: "read_file",
      arguments: { path: "/home/owner/notes.txt" },
    }).result,
  ).toBe("run");
  const blockedHostile = "/.git/modules/a.git".repeat(50_000) + "/objects/x";
  const t0 = performance.now();
  expect(checkCall(call("write_file", { path: blockedHostile }))).toMatchObject(
    { result: "block", rule: "autorun-path" },
  );
  expect(performance.now() - t0).toBeLessThan(2_000);
  const allowedHostile = "/repo.git/objects/".repeat(50_000) + "x";
  const t1 = performance.now();
  expect(checkCall(call("write_file", { path: allowedHostile })).result).toBe(
    "run",
  );
  expect(performance.now() - t1).toBeLessThan(2_000);
});

test("Windows drive-relative, network root, ADMIN$ and unknown device paths are refused across write tools", () => {
  const winHome = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    ordinary: "C:\\Users\\owner\\notes\\out.txt",
  };
  const uncHome = {
    server: "desktop-commander",
    homeDir: "\\\\srv\\share\\owner",
    forgeDir: "\\\\srv\\share\\owner\\.forge",
    platform: "win32",
    ordinary: "\\\\srv\\share\\owner\\notes\\out.txt",
  };
  const writeRequests = (loc: typeof winHome, target: string) => [
    { ...loc, tool: "write_file", arguments: { path: target } },
    { ...loc, tool: "create_directory", arguments: { path: target } },
    {
      ...loc,
      tool: "move_file",
      arguments: { source: loc.ordinary, destination: target },
    },
  ];
  const autorunCases: readonly (readonly [typeof winHome, string])[] = [
    [winHome, "C:..\\owner\\.bashrc"],
    [winHome, "C:..\\owner\\AppData\\x"],
    [winHome, "C:..\\..\\Windows\\System32\\evil.dll"],
    [winHome, "\\\\localhost\\c$\\..\\Users\\owner\\.bashrc"],
    [uncHome, "\\\\srv\\share\\..\\owner\\.bashrc"],
    [uncHome, "\\\\?\\UNC\\srv\\share\\owner\\..\\..\\owner\\.bashrc"],
    [winHome, "\\\\?\\\\C:\\Users\\owner\\.bashrc"],
    [winHome, "\\\\.\\\\C:\\Users\\owner\\.bashrc"],
    [winHome, "\\\\?\\\\UNC\\localhost\\c$\\Users\\owner\\.bashrc"],
    [uncHome, "\\\\?\\\\UNC\\srv\\share\\owner\\..\\..\\owner\\.bashrc"],
    [winHome, "\\\\localhost\\ADMIN$\\System32\\evil.dll"],
    [winHome, "\\\\?\\UNC\\localhost\\ADMIN$\\System32\\evil.dll"],
    [winHome, "\\??\\C:\\Users\\owner\\.bashrc"],
    [winHome, "\\??\\UNC\\localhost\\ADMIN$\\System32\\evil.dll"],
  ];
  for (const [loc, raw] of autorunCases) {
    for (const variant of [raw, raw.replaceAll("\\", "/")]) {
      for (const request of writeRequests(loc, variant)) {
        expect(checkCall(request)).toMatchObject({
          result: "block",
          rule: "autorun-path",
        });
      }
    }
  }
  const refusedCases: readonly (readonly [typeof winHome, string])[] = [
    [
      winHome,
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows\\System32\\evil.dll",
    ],
    [
      winHome,
      "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\Windows\\System32\\evil.dll",
    ],
    [winHome, "\\\\.\\pipe\\forge"],
    [
      winHome,
      "\\??\\GLOBALROOT\\Device\\HarddiskVolume1\\Users\\owner\\.bashrc",
    ],
    [winHome, "D:notes.txt"],
    [winHome, "D:..\\work\\a.txt"],
    [uncHome, "C:notes.txt"],
    [winHome, "\\\\?\\C:..\\owner\\.bashrc"],
    [winHome, "\\\\?\\UNC\\srv"],
  ];
  for (const [loc, raw] of refusedCases) {
    for (const variant of [raw, raw.replaceAll("\\", "/")]) {
      for (const request of [
        ...writeRequests(loc, variant),
        { ...loc, tool: "read_file", arguments: { path: variant } },
      ]) {
        expect(checkCall(request).result).toBe("block");
      }
    }
  }
  for (const allowed of [
    "D:\\work\\a.txt",
    "\\\\server\\share\\docs\\a.txt",
    "C:notes.txt",
    "\\\\?\\\\C:\\work\\a.txt",
    "\\\\.\\C:\\work\\a.txt",
    "\\\\?\\\\UNC\\server\\share\\docs\\a.txt",
  ]) {
    for (const variant of [allowed, allowed.replaceAll("\\", "/")]) {
      for (const request of writeRequests(winHome, variant)) {
        expect(checkCall(request).result).toBe("run");
      }
    }
  }
  expect(
    checkCall({
      ...winHome,
      tool: "read_file",
      arguments: { path: "D:.env" },
    }).result,
  ).toBe("block");
  expect(
    checkCall({
      ...winHome,
      tool: "read_file",
      arguments: { path: "\\\\localhost\\c$\\Users\\owner\\.forge\\config" },
    }).result,
  ).toBe("block");
  expect(
    checkCall({
      ...winHome,
      tool: "read_file",
      arguments: {
        path: "\\\\localhost\\c$\\Users\\owner\\.claude-server-commander\\config.json",
      },
    }),
  ).toMatchObject({ result: "block", rule: "settings" });
  const prefixRules = validateRules([
    {
      field: "path",
      pathPrefixes: ["C:\\private"],
      result: "block",
      message: "Private",
    },
  ]);
  for (const target of [
    "\\\\localhost\\c$\\private\\a.txt",
    "\\\\?\\\\C:\\private\\a.txt",
    "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\a.txt",
    "D:private\\a.txt",
  ]) {
    expect(
      checkCall(
        { ...winHome, tool: "read_file", arguments: { path: target } },
        prefixRules,
      ).result,
    ).toBe("block");
  }
});

test("Windows spellings of the same target get the same decision", () => {
  const base = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    tool: "write_file",
  };
  const targets = [
    ["Users\\owner\\.bashrc", "block"],
    ["work\\a.txt", "run"],
  ] as const;
  const prefixes = ["", "\\\\?\\", "\\\\.\\", "\\??\\"];
  const roots = ["drive", "share"] as const;
  const up = ["", "..\\"];
  const slashRuns = ["\\", "\\\\"];
  const dots = ["", "."];
  const cases = ["as-is", "upper", "lower"] as const;
  const seps = ["\\", "/"] as const;
  for (const [rel, expected] of targets) {
    for (const prefix of prefixes) {
      for (const root of roots) {
        for (const parent of up) {
          for (const slash of slashRuns) {
            for (const dot of dots) {
              const p = prefix ? prefix.slice(0, -1) + slash : "";
              const head =
                root === "drive"
                  ? p + "C:" + slash
                  : (prefix ? p + "UNC" + slash : "\\\\") +
                    "localhost" +
                    slash +
                    "c$" +
                    slash;
              const raw = head + parent + rel + dot;
              for (const style of cases) {
                const cased =
                  style === "upper"
                    ? raw.toUpperCase()
                    : style === "lower"
                      ? raw.toLowerCase()
                      : raw;
                for (const sep of seps) {
                  const candidate =
                    sep === "/" ? cased.replaceAll("\\", "/") : cased;
                  const decision = checkCall({
                    ...base,
                    arguments: { path: candidate },
                  });
                  if (expected === "block")
                    expect(decision).toMatchObject({
                      result: "block",
                      rule: "autorun-path",
                    });
                  else expect(decision.result).toBe("run");
                }
              }
            }
          }
        }
      }
    }
  }
});

test("Windows short names and dotted share names are refused", () => {
  const loc = {
    server: "desktop-commander",
    homeDir: "C:\\Users\\RUNNER~1",
    forgeDir: "C:\\Users\\RUNNER~1\\.forge",
    platform: "win32",
  };
  for (const path of [
    "C:\\PROGRA~1\\App\\evil.exe",
    "\\\\?\\C:\\Users\\RUNNER~1\\APPDAT~1\\evil.bat",
    "C:\\Users\\RUNNER~1\\SSH~1\\id",
    "\\\\localhost\\c$.\\Users\\RUNNER~1\\.bashrc",
    "\\\\localhost\\ADMIN$.\\System32\\evil.dll",
  ])
    expect(
      checkCall({ ...loc, tool: "write_file", arguments: { path } }).result,
    ).toBe("block");
  expect(
    checkCall({
      ...loc,
      tool: "read_file",
      arguments: { path: "C:\\Users\\RUNNER~1\\SSH~1\\id" },
    }),
  ).toMatchObject({ result: "block", rule: "invalid-path" });
  for (const path of [
    "C:\\Users\\RUNNER~1\\notes\\a.txt",
    "D:\\work\\draft~final.txt",
    "D:\\work\\backup.txt~",
  ])
    expect(
      checkCall({ ...loc, tool: "write_file", arguments: { path } }).result,
    ).toBe("run");
});

test("Windows short names are refused for other servers when pathPrefixes rules apply", () => {
  const win = {
    server: "other",
    homeDir: "C:\\Users\\owner",
    forgeDir: "C:\\Users\\owner\\.forge",
    platform: "win32",
    tool: "read_file",
  };
  const blockRules = validateRules([
    {
      field: "path",
      pathPrefixes: ["C:\\private"],
      result: "block",
      message: "Private",
    },
  ]);
  const askRules = validateRules([
    {
      field: "path",
      pathPrefixes: ["~/private"],
      result: "require_approval",
      message: "Ask first",
    },
  ]);
  for (const rules of [blockRules, askRules]) {
    for (const args of [
      { path: "C:\\PRIVAT~1\\secret.txt" },
      { path: "C:\\Users\\owner\\PRIVAT~1\\secret.txt" },
      { path: "\\\\?\\C:\\PRIVAT~1\\secret.txt" },
      { path: "\\\\localhost\\c$\\PRIVAT~1\\secret.txt" },
      { path: "~/PRIVAT~1/secret.txt" },
      { path: "PRIVAT~1\\secret.txt" },
      { path: "C:PRIVAT~1\\secret.txt" },
      { nested: { items: ["C:\\PRIVAT~1\\secret.txt"] } },
      { path: "C:\\PROGRA~1\\App\\run.exe" },
    ]) {
      const decision = checkCall({ ...win, arguments: args }, rules);
      expect(decision).toMatchObject({
        result: "block",
        rule: "invalid-path",
        message: "use the full name of this path",
      });
    }
  }
  const runnerWin = {
    ...win,
    homeDir: "C:\\Users\\RUNNER~1",
    forgeDir: "C:\\Users\\RUNNER~1\\.forge",
  };
  expect(
    checkCall(
      {
        ...runnerWin,
        arguments: { path: "C:\\Users\\RUNNER~1\\notes\\a.txt" },
      },
      blockRules,
    ).result,
  ).toBe("run");
  expect(
    checkCall(
      {
        ...runnerWin,
        arguments: { path: "C:\\Users\\RUNNER~1\\PRIVAT~1\\a.txt" },
      },
      blockRules,
    ),
  ).toMatchObject({ result: "block", rule: "invalid-path" });
  for (const path of [
    "backup~",
    "C:\\work\\backup~",
    "file~old.txt",
    "C:\\work\\file~old.txt",
    "~",
    "~/notes/a.txt",
  ]) {
    expect(checkCall({ ...win, arguments: { path } }, blockRules).result).toBe(
      "run",
    );
  }
  expect(
    checkCall({ ...win, arguments: { path: "C:\\PRIVAT~1\\secret.txt" } })
      .result,
  ).toBe("run");
  const scopedRules = validateRules([
    {
      tool: "write_file",
      field: "path",
      pathPrefixes: ["C:\\private"],
      result: "block",
      message: "Private",
    },
  ]);
  expect(
    checkCall(
      { ...win, arguments: { path: "C:\\PRIVAT~1\\secret.txt" } },
      scopedRules,
    ).result,
  ).toBe("run");
  expect(
    checkCall(
      {
        ...win,
        tool: "write_file",
        arguments: { path: "C:\\PRIVAT~1\\secret.txt" },
      },
      scopedRules,
    ),
  ).toMatchObject({ result: "block", rule: "invalid-path" });
  const wordRules = validateRules([ask]);
  expect(
    checkCall(
      { ...win, arguments: { path: "C:\\PRIVAT~1\\secret.txt" } },
      wordRules,
    ).result,
  ).toBe("run");
  for (const [platform, homeDir, forgeDir, prefix, target] of [
    [
      "linux",
      "/home/owner",
      "/home/owner/.forge",
      "/home/owner/private",
      "/home/owner/PRIVAT~1/a.txt",
    ],
    [
      "darwin",
      "/Users/owner",
      "/Users/owner/.forge",
      "/Users/owner/private",
      "/Users/owner/PRIVAT~1/a.txt",
    ],
  ] as const) {
    const posixRules = validateRules([
      {
        field: "path",
        pathPrefixes: [prefix],
        result: "block",
        message: "Private",
      },
    ]);
    expect(
      checkCall(
        {
          server: "other",
          homeDir,
          forgeDir,
          platform,
          tool: "read_file",
          arguments: { path: target },
        },
        posixRules,
      ).result,
    ).toBe("run");
  }
});
