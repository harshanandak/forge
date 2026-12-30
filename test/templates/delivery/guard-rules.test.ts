import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { powerShellArgs, powerShellGuardCases } from "../../powershell.ts";
import { commandRule, pathRule } from "#guard-rules";

const guardScript = resolve(
  import.meta.dirname,
  "../../../templates/delivery/harness/guard.mjs",
);
const nodeExecutable = Bun.which("node")!;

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
  ])
    expect(commandRule(command)).toBe("secret-file");
}, 5000);

for (const [label, command] of [
  ["repeated unquoted heredocs with newline", "<<E ".repeat(62_500) + "\n"],
  [
    "repeated tab-stripped heredocs with newline",
    "<<-E ".repeat(50_000) + "\n",
  ],
  ["repeated closed heredocs", "<<E\nE\n".repeat(41_667)],
  [
    "cmd invoking repeated unquoted heredocs",
    "cmd /c " + "<<E ".repeat(62_500) + "\n",
  ],
] as const) {
  test(`checks ${label} within 1.5s`, () => {
    const start = performance.now();
    expect(commandRule(command)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1_500);
  }, 30_000);
}

test("checks unquoted heredoc bodies even when the command ends with a Windows shell path", () => {
  expect(commandRule("echo ok <<E\n$API_KEY\nE | /powershell")).toBe(
    "secret-variable",
  );
  expect(commandRule("echo ok <<E\n$API_KEY\nE | /cmd")).toBe(
    "secret-variable",
  );
  expect(
    commandRule("cat .env.example << E\n\tE\nE \\pwsh.exe"),
  ).toBeUndefined();
}, 5000);

for (const [label, command, expected, location] of [
  [
    "deeply nested unquoted heredocs",
    "true\n" + "$(cat <<E\n".repeat(6_000),
    "unreadable",
  ],
  [
    "dangerous line followed by deeply nested heredocs",
    "env\n" + "$(cat <<E\n".repeat(6_000),
    "env-dump",
  ],
  [
    "repeated /s switches after pwsh del",
    "pwsh -c del " + "/s".repeat(124_000) + "!",
    undefined,
  ],
  [
    "repeated /s switches after pwsh del on win32",
    "pwsh -c del " + "/s".repeat(124_000) + "!",
    undefined,
    { platform: "win32", homeDir: "D:/owner" },
  ],
  [
    "repeated /s switches with root target",
    "pwsh -c del " + "/s".repeat(124_000) + " C:\\",
    "rm-root",
  ],
  [
    "heredocs nested through backticks",
    "<<E\n`".repeat(5_000) + "\ncat .env",
    "unreadable",
  ],
  [
    "heredocs nested through command substitution",
    "<<E\n$(".repeat(5_000) + "cat .env" + "\nE)".repeat(5_000),
    "unreadable",
  ],
  [
    "heredocs nested through backticks with large tail",
    "<<E\n`".repeat(3_500) + "a".repeat(238_000),
    "unreadable",
  ],
  [
    "32000 nested parentheses",
    "(".repeat(32_000) + "echo ok" + ")".repeat(32_000),
    "unreadable",
  ],
  [
    "125000 nested parentheses",
    "(".repeat(125_000) + "echo ok" + ")".repeat(125_000),
    "unreadable",
  ],
  [
    "nested pwsh command substitutions",
    "$(pwsh -".repeat(5_000) + "x" + ")".repeat(5_000),
    "unreadable",
  ],
  [
    "15000 nested cmd command substitutions",
    "$(cmd /".repeat(15_000) + "x" + ")".repeat(15_000),
    "unreadable",
  ],
  [
    "28000 nested cmd command substitutions",
    "$(cmd /".repeat(28_000) + "x" + ")".repeat(28_000),
    "unreadable",
  ],
] as const) {
  test(`handles ${label} within 1.5s`, () => {
    const start = performance.now();
    expect(commandRule(command, location)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(1_500);
  }, 30_000);
}

test("nested unquoted heredoc bodies stop after 32 levels", () => {
  expect(commandRule("$(cat <<E\n".repeat(32) + "echo ok")).toBeUndefined();
  expect(commandRule("$(cat <<E\n".repeat(32) + "echo $API_KEY")).toBe(
    "secret-variable",
  );
  expect(commandRule("$(cat <<E\n".repeat(33) + "echo ok")).toBe("unreadable");
}, 5000);

test("ordinary 250 KB script with quotes, heredocs and 5 levels is allowed", () => {
  const body = Array.from(
    { length: 4_000 },
    (_, i) => `/usr/bin/echo "item ${i} $(printf %s ok)"`,
  ).join("\n");
  const script =
    "cat <<L1\n$(cat <<L2\n$(cat <<L3\n$(cat <<L4\n$(cat <<L5\n" +
    body +
    "\nL5\n)\nL4\n)\nL3\n)\nL2\n)\nL1\n";
  expect(commandRule(script)).toBeUndefined();
}, 5000);

test("guard exits 2 with unreadable reason for deeply nested heredocs", () => {
  const payload = JSON.stringify({
    tool_name: "Bash",
    tool_input: { command: "true\n" + "$(cat <<E\n".repeat(6_000) },
  });
  const result = spawnSync(nodeExecutable, [guardScript], {
    input: payload,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(
    /^Forge guard refused \(unreadable\): [^\r\n]+\n$/,
  );
}, 30_000);

test("guard exits 2 when commandRule throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-guard-throw-"));
  try {
    copyFileSync(guardScript, join(dir, "guard.mjs"));
    writeFileSync(
      join(dir, "guard-rules.mjs"),
      'export function commandRule() { throw new Error("boom"); }\n',
    );
    const result = spawnSync(nodeExecutable, [join(dir, "guard.mjs")], {
      input: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^Forge guard refused \(unreadable\): [^\r\n]+\n$/,
    );
    expect(result.stderr).not.toContain("boom");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
