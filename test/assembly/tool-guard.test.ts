import { expect, setDefaultTimeout, test } from "bun:test";
import { powerShellArgs } from "../powershell.ts";
import { commandRule } from "#guard-rules";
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
