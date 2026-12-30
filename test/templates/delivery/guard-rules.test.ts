import { expect, test } from "bun:test";
import {
  POWERSHELL_FLAGS,
  powerShellArgs,
  powerShellGuardCases,
} from "../../powershell.ts";
import { commandRule, pathRule } from "#guard-rules";

test("command and path guards agree on credential files", () => {
  expect(pathRule("fixture.pem")).toBe("secret-file");
  expect(commandRule("cat fixture.pem")).toBe(pathRule("fixture.pem"));
  expect(pathRule("readme.txt")).toBeUndefined();
  expect(commandRule("cat readme.txt")).toBeUndefined();
}, 5000);

for (const [rule, commands] of Object.entries({
  "secret-file": [
    powerShellGuardCases.read,
    powerShellGuardCases.execPrefix,
    powerShellGuardCases.execPrefixMixedCase,
    powerShellGuardCases.pipeline,
    'cmd /c "type "C:\\my files\\.env""',
    'cmd /c "echo \\"hello\\" && type .env"',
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
    powerShellGuardCases.remove,
    powerShellGuardCases.quotedRemove,
    'cmd /c "rd /s /q "C:\\Users\\me""',
    "rm -rf C:\\Users\\owner",
    "rm -rf C:\\*",
    "rm -rf $env:USERPROFILE",
    "rm -rf %USERPROFILE%",
    "rm -rf C:\\ && echo done",
    "rm -fr C:\\Users\\me",
    "rm -Rf C:\\Users\\me",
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
  "env-dump": ["dir Env:\\", "gci env:*"],
  unreadable: ["cmd /k pwsh -c cmd /c pwsh -c type .env"],
  allow: [
    powerShellGuardCases.file,
    powerShellGuardCases.fileExecPrefix,
    'cmd /c echo "a & type .env"',
    'powershell -c "Write-Host \\"a; type .env\\""',
    'cmd /c "git commit -m \\"fix: a; type .env; b\\""',
    "rm -rf C:\\work\\app\\dist",
    "rm -Force C:\\work\\a.txt",
    "rm -Filter *.txt C:\\Users\\me",
    "rm -Force C:\\Users\\me",
    'cmd /c "echo" "a & type .env"',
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
    powerShellGuardCases.readWithExtraArg,
    `cat <<E\nhello\n$(pwsh ${POWERSHELL_FLAGS[0]} -c "Get-Content .env | Select-String KEY")\nE`,
  ])
    expect(commandRule(command)).toBe("secret-file");
}, 5000);

for (const [label, location] of [
  ["win32", { platform: "win32", homeDir: "D:/owner" }],
  ["linux", { platform: "linux", homeDir: "/home/owner" }],
] as const) {
  test(`built-in rules keep separate quoted args and heredoc refusals on ${label}`, () => {
    expect(
      commandRule(
        "del /s ~\ncat <<E > notes.txt\nthe shell lives in /usr/bin/pwsh",
        location,
      ),
    ).toBe("rm-root");
    expect(commandRule('pwsh "rm -rf ~" "z"', location)).toBe("rm-root");
    expect(commandRule(powerShellGuardCases.removeWithExtraArg, location)).toBe(
      "rm-root",
    );
    expect(commandRule(powerShellGuardCases.readWithExtraArg, location)).toBe(
      "secret-file",
    );
    expect(
      commandRule(
        'cat <<E\n$(pwsh -c "rm -rf ~; echo aaaaaaaaaaaaaaaaaaaaaaaa")\nE',
        location,
      ),
    ).toBe("rm-root");
    expect(
      commandRule(
        `cat <<E\nhello\n$(pwsh ${POWERSHELL_FLAGS[0]} -c "Get-Content .env | Select-String KEY")\nE`,
        location,
      ),
    ).toBe("secret-file");
  }, 5000);
}
