import { expect, test } from "bun:test";
import { powerShellArgs } from "../../powershell.ts";
import { commandRule, pathRule } from "#guard-rules";

test("command and path guards agree on credential files", () => {
  expect(pathRule("fixture.pem")).toBe("secret-file");
  expect(commandRule("cat fixture.pem")).toBe(pathRule("fixture.pem"));
  expect(pathRule("readme.txt")).toBeUndefined();
  expect(commandRule("cat readme.txt")).toBeUndefined();
}, 5000);

for (const [rule, commands] of Object.entries({
  "secret-file": [
    "Select-String -Pattern x -Path .env",
    "Select-String x .env",
    "Select-String -LiteralPath .env x",
    "Select-String -Path:.env x",
    "Get-Content -Tail 5 .env",
    "type .env",
    "Get-Content -Path .\\.env",
    'gc -LiteralPath "C:\\my files\\credentials.json"',
    "Select-String -Pattern token -Path .env.local",
    "more < .\\.env",
    ["powershell", ...powerShellArgs("'Get-Content .env'")].join(" "),
    'pwsh -c "gc .env"',
    "cmd.exe /C type .\\.env",
    "cmd /k more .env",
  ],
  "rm-root": [
    "Remove-Item -Recurse C:\\",
    'Remove-Item -LiteralPath "C:\\" -Recurse',
    "ri -r ~",
    "rd /s /q C:\\",
    'rmdir /S "%USERPROFILE%\\"',
    "del /s C:\\*",
    "erase /s %USERPROFILE%\\*",
    "Remove-Item -rec -Path $env:USERPROFILE\\*",
    "ri -Recurse '$HOME/'",
    ["pwsh", ...powerShellArgs('"ri -r $HOME"')].join(" "),
    "powershell -c Remove-Item -Recurse C:\\",
    'cmd /c rd /s /q "D:\\"',
    "cmd /k pwsh -c cmd /c rd /s C:/",
  ],
  unreadable: ["cmd /k pwsh -c cmd /c pwsh -c type .env"],
  allow: [
    "Select-String -Pattern '.env' -Path README.md",
    "Select-String -Context 2 -Include .env '.env' README.md",
    "Select-String -LiteralPath README.md -pAtTeRn .env",
    "Get-Content -Delimiter .env -TotalCount 2 README.md",
    "type README.md",
    "Remove-Item -Recurse .\\dist",
    "rd /s /q build",
    "del *.log",
    "Get-Content package.json",
    "npm run type",
    "echo type .env",
    "Remove-Item C:\\",
    "ri -r $env:USERPROFILE\\build",
    "cmd /c echo type .env",
  ],
})) {
  for (const command of commands) {
    test(
      command,
      () => {
        expect(rule === "allow" ? undefined : rule).toBe(
          commandRule(command, { platform: "win32", homeDir: "D:/owner" }),
        );
      },
      5000,
    );
  }
}

test("local Bash hands only shell invocations to the Windows reader", () => {
  for (const command of [
    "more foo\\.env",
    "type .env",
    'cmd /c echo "a; type .env"',
  ])
    expect(commandRule(command)).toBeUndefined();
  for (const command of [
    "C:\\Windows\\System32\\cmd.exe /c type .env",
    'powershell "Get-Content .env"',
  ])
    expect(commandRule(command)).toBe("secret-file");
}, 5000);
