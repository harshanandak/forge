import { expect, test, setDefaultTimeout } from "bun:test";
import { checkCall, type ToolCall } from "../../src/assembly/tool-guard.ts";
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
const dangerous = {
  linux: [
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
    "git push --no-verify",
    "git -c core.hooksPath=/dev/null commit",
    "git config core.hooksPath elsewhere",
    "HUSKY=0 git commit",
    "sh -c 'git push -uf origin main'",
    "pwsh -Command 'gc fixture.pem'",
    "powershell -EncodedCommand AQ==",
    "powershell -enc AQ==",
  ],
  win32: [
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
    'powershell.exe -Command "ri -r ~"',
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
test("ordinary commands and paths run", () => {
  for (const text of [
    "git status",
    "git diff",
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
    "ri -r build",
    "mkdir dist",
    "set MODE=test",
    "env node app.js",
    "printenv PATH",
    "echo hello",
    "echo 'git push -f'",
    "sh -c 'git status'",
    "cmd /c dir",
    "pwsh -Command 'ls .'",
    "git status && npm test",
    "cat .env.example",
    "git push --dry-run",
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
