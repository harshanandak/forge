import { expect, test } from "bun:test";
import {
  POWERSHELL_FLAGS,
  powerShellArgs,
  powerShellGuardCases,
} from "../../powershell.ts";
import { commandRule, pathRule, segments } from "#guard-rules";

test("command and path guards agree on credential files", () => {
  expect(pathRule("fixture.pem")).toBe("secret-file");
  expect(commandRule("cat fixture.pem")).toBe(pathRule("fixture.pem"));
  expect(pathRule("readme.txt")).toBeUndefined();
  expect(commandRule("cat readme.txt")).toBeUndefined();
}, 5000);

test("blocks added credential paths on POSIX and Windows and keeps .pub public keys allowed", () => {
  for (const file of [
    ".npmrc",
    "/home/owner/.npmrc",
    "C:\\Users\\owner\\.npmrc",
    ".pypirc",
    "C:\\Users\\owner\\.pypirc",
    ".docker/config.json",
    "/home/owner/.docker/config.json",
    "C:\\Users\\owner\\.docker\\config.json",
    ".kube/config",
    "/home/owner/.kube/config",
    "C:\\Users\\owner\\.kube\\config",
    ".config/gh/hosts.yml",
    "/home/owner/.config/gh/hosts.yml",
    "C:\\Users\\owner\\.config\\gh\\hosts.yml",
    ".envrc",
    "C:\\work\\app\\.envrc",
    "id_ed25519_work",
    "/home/owner/id_ed25519_deploy",
    "C:\\Users\\owner\\id_ed25519_work",
    "id_rsa_prod",
    "C:\\Users\\owner\\id_rsa_prod",
    "id_ed25519_work.pub.bak",
  ]) {
    expect(pathRule(file)).toBe("secret-file");
    expect(commandRule(`cat "${file}"`)).toBe("secret-file");
  }
  for (const file of [
    "id_ed25519.pub",
    "id_rsa.pub",
    "id_ed25519_work.pub",
    "id_rsa_prod.pub",
    "id_rsa_x/readme.txt",
    "C:\\Users\\owner\\id_ed25519_work.pub",
    "C:\\Users\\owner\\id_rsa_prod.pub",
    "C:\\Users\\owner\\id_rsa_x\\readme.txt",
  ]) {
    expect(pathRule(file)).toBeUndefined();
    expect(commandRule(`cat "${file}"`)).toBeUndefined();
  }
}, 5000);

test("normalizes path segments before checking credential files", () => {
  const win = { platform: "win32", homeDir: "C:\\Users\\owner" };
  for (const file of [
    "~/.docker//config.json",
    "~/.kube/./config",
    "~/.config/gh/./hosts.yml",
    "~/.docker/x/../config.json",
    "~/.docker//a/./b/../c/../../config.json",
    "../.docker/config.json",
    "../x/../.kube/config",
    "/.docker//./x/../config.json",
    "//server/share/.docker/x/../config.json",
    "//server/share/.kube/config",
    "//proc/./self/environ",
    "//proc/1/../self/environ",
    "/proc/self/./environ",
    "/proc/123//x/../environ",
    "~//./.codex/x/../auth.json",
    "id_rsa_work/.",
    ".env/x/..",
  ]) {
    expect(pathRule(file)).toBe("secret-file");
    expect(commandRule(`cat "${file}"`)).toBe("secret-file");
  }
  const winFile = "C:\\Users\\owner\\.kube\\.\\config";
  expect(pathRule(winFile)).toBe("secret-file");
  expect(commandRule(`Get-Content "${winFile}"`, win)).toBe("secret-file");
  const linux = { platform: "linux", homeDir: "/home/owner" };
  for (const file of [
    "C:\\Users\\owner\\.kube.\\config",
    "C:\\Users\\owner\\.kube \\config",
    "C:\\Users\\owner\\.kube\\config.",
    "C:\\Users\\owner\\.ssh\\id_rsa.",
    "C:\\Users\\owner\\.kube\\config::$DATA",
    "C:\\Users\\owner\\.kube\\config:stream",
    "C:\\Users\\owner\\.kube\\config:stream:$DATA",
    "C:\\Users\\owner\\.kube\\config.::$DATA",
    "C:\\Users\\owner\\.kube::$INDEX_ALLOCATION\\config",
  ]) {
    expect(pathRule(file, win)).toBe("secret-file");
    expect(commandRule(`Get-Content '${file}'`, win)).toBe("secret-file");
    expect(pathRule(file, linux)).toBeUndefined();
    expect(commandRule(`cat '${file}'`, linux)).toBeUndefined();
  }
  expect(pathRule("//server/share/.kube/config", win)).toBe("secret-file");
  expect(commandRule('Get-Content "//server/share/.kube/config"', win)).toBe(
    "secret-file",
  );
  for (const file of [
    "C:\\work\\notes.txt",
    "C:\\work\\config.",
    "C:notes.txt",
  ]) {
    expect(pathRule(file, win)).toBeUndefined();
    expect(commandRule(`Get-Content '${file}'`, win)).toBeUndefined();
  }
  for (const file of [
    "readme.txt",
    "src/index.ts",
    "docs/config.json",
    "../docs/readme.md",
    "../../foo.txt",
    "//server/share/docs/file.txt",
    ".docker/docker-compose.yml",
    ".kube/cache/file",
    ".config/gh/config.yml",
    "C:\\Users\\owner\\docs\\notes.txt",
    "id_rsa_x/readme.txt",
  ]) {
    expect(pathRule(file)).toBeUndefined();
    expect(commandRule(`cat "${file}"`)).toBeUndefined();
  }
  expect(
    commandRule('Get-Content "C:\\Users\\owner\\docs\\notes.txt"', win),
  ).toBeUndefined();
}, 5000);

test("blocks Windows drive-relative secret paths while keeping allowed names and Linux unchanged", () => {
  const win = { platform: "win32", homeDir: "C:\\Users\\owner" };
  const linux = { platform: "linux", homeDir: "/home/owner" };
  for (const [file, expected] of [
    ["C:.env", "secret-file"],
    ["c:.env", "secret-file"],
    ["C:id_rsa", "secret-file"],
    ["C:.kube\\config", "secret-file"],
    ["C:.\\.env", "secret-file"],
    ["C:..\\.env", "secret-file"],
    ["C:.env::$DATA", "secret-file"],
    ["C:.env.example", undefined],
    ["C:notes.txt", undefined],
    ["C:id_rsa.pub", undefined],
  ] as const) {
    expect(pathRule(file, win)).toBe(expected);
    expect(commandRule(`Get-Content '${file}'`, win)).toBe(expected);
  }
  expect(pathRule("C:.env", linux)).toBeUndefined();
  expect(commandRule("cat 'C:.env'", linux)).toBeUndefined();
}, 5000);

test("resolves parent steps on raw segments before Windows segment cleanup", () => {
  const win = { platform: "win32", homeDir: "C:\\Users\\owner" };
  const linux = { platform: "linux", homeDir: "/home/owner" };
  for (const seg of [":s", "::$DATA", "...", ". ", " ", ".. "]) {
    const through = `C:\\Users\\owner\\.kube\\${seg}\\..\\config`;
    expect(pathRule(through, win)).toBe("secret-file");
    expect(commandRule(`Get-Content '${through}'`, win)).toBe("secret-file");
    expect(pathRule(through, linux)).toBe("secret-file");
    expect(commandRule(`cat '${through}'`, linux)).toBe("secret-file");
    const literal = `C:\\Users\\owner\\.kube\\${seg}\\config`;
    expect(pathRule(literal, linux)).toBeUndefined();
    expect(commandRule(`cat '${literal}'`, linux)).toBeUndefined();
  }
  const slash = "C:/Users/owner/.kube/:s/../config";
  expect(pathRule(slash, win)).toBe("secret-file");
  expect(commandRule(`Get-Content '${slash}'`, win)).toBe("secret-file");
  for (const file of [
    "C:\\Users\\owner\\.kube\\cache\\..\\..\\project\\config",
    "C:\\Users\\owner\\.ssh\\..\\project\\readme.md",
  ]) {
    expect(pathRule(file, win)).toBeUndefined();
    expect(commandRule(`Get-Content '${file}'`, win)).toBeUndefined();
  }
}, 5000);

test("dots followed by a space name a folder on Windows, not a parent step", () => {
  const win = { platform: "win32", homeDir: "C:\\Users\\owner" };
  for (const seg of [".. ", "..  ", ".. ."]) {
    const file = `C:\\Users\\owner\\.kube\\x\\${seg}\\config`;
    expect(pathRule(file, win)).toBeUndefined();
    expect(commandRule(`Get-Content '${file}'`, win)).toBeUndefined();
  }
}, 5000);

test("checks 1 MB hostile paths in pathRule within 2 seconds", () => {
  const target = 1_000_000;
  const repeat = (unit: string, suffix = "") =>
    unit.repeat(Math.floor((target - suffix.length) / unit.length)) + suffix;
  const win = { platform: "win32", homeDir: "C:\\Users\\owner" };
  for (const [file, expected, location] of [
    [repeat("/id_rsa_b", ".pub"), undefined, undefined],
    [repeat("/id_rsa_b"), "secret-file", undefined],
    [repeat("id_rsa_"), "secret-file", undefined],
    [repeat("id_rsa_", ".pub"), undefined, undefined],
    [repeat("/.docker/x/.."), undefined, undefined],
    [repeat("x/../"), undefined, undefined],
    [repeat("/proc/"), undefined, undefined],
    [repeat(". "), undefined, win],
    [repeat(":"), undefined, win],
  ] as const) {
    const start = performance.now();
    expect(pathRule(file, location)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(2_000);
  }
}, 30_000);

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
    expect(commandRule(powerShellGuardCases.delBeforeHeredoc, location)).toBe(
      "rm-root",
    );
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

test("segments throws when nesting or work limits are exceeded", () => {
  expect(() => segments("$(cat <<E\n".repeat(33) + "echo ok")).toThrow();
  expect(() =>
    segments("$(cat <<E\n".repeat(20) + "a".repeat(10_000) + "\necho ok"),
  ).toThrow();
  expect(
    segments("$(cat <<E\n".repeat(32) + "$(echo ok)").some((tokens) =>
      tokens.some((token) => token.text === "echo"),
    ),
  ).toBe(true);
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

for (const [prefix, body, depth] of [
  ["$(! pwsh ", "}rm " + "=".repeat(261981) + " -r", 16],
  ["$(x=1 pwsh ", "}rm " + "=".repeat(261981) + " -r", 16],
  ["$(pwsh ", "rd /s a{".repeat(31900), 16],
  ["$(cmd /c ", "rd /s a{".repeat(31900), 16],
  ["$(cmd /c ", "a{".repeat(127900), 16],
  ["$(pwsh ", "a", 32000],
] as const) {
  test(`bounds Windows tokenization for ${depth} levels of ${prefix} with ${body.length} characters`, () => {
    const command = prefix.repeat(depth) + body + ")".repeat(depth);
    const limit = command.length * 8 + 5000;
    const original = Reflect.get(String.prototype, "matchAll");
    let work = 0;
    try {
      String.prototype.matchAll = new Proxy(original, {
        apply(target, input: string, args: [RegExp]) {
          if (args[0].source.includes("(?==)")) {
            work += input.length + 1;
            if (work > limit) throw new Error("Windows scan budget exceeded");
          }
          return target.call(input, args[0]);
        },
      });
      expect(
        commandRule(command, { platform: "win32", homeDir: "D:/owner" }),
      ).toBe("unreadable");
    } finally {
      String.prototype.matchAll = original;
    }
    expect(work).toBeGreaterThan(0);
    expect(work).toBeLessThanOrEqual(limit);
  }, 30000);
}

function copyScript(size: number) {
  let script = "";
  for (let index = 0; script.length < size; index++)
    script += String.raw`Copy-Item .\src\f${index}.txt .\out; `;
  return script;
}

for (const location of [
  { platform: "win32", homeDir: "D:/owner" },
  { platform: "linux", homeDir: "/home/owner" },
  undefined,
] as const) {
  for (const [shell, sizes] of [
    [
      ["cmd /c powershell", ...powerShellArgs("").slice(0, -1)].join(" "),
      [2600, 4000, 8000, 32000, 250000],
    ],
    [
      ["cmd /c cmd /c powershell", ...powerShellArgs("").slice(0, -1)].join(
        " ",
      ),
      [2600, 4000, 8000, 32000, 250000],
    ],
    ["cmd /c pwsh -c powershell -c", [4000]],
    ["cmd /c pwsh -c", [3000, 8000, 32000]],
  ] as const) {
    for (const size of sizes) {
      test(`${location?.platform ?? "default"} checks the end of ${size} bytes through ${shell}`, () => {
        const lines = shell === "cmd /c pwsh -c";
        const script = copyScript(lines ? 1 : size);
        const line = `${shell} "${script}"\n`;
        const prefix = lines ? line.repeat(Math.floor(size / line.length)) : "";
        expect(commandRule(prefix + line, location)).toBeUndefined();
        expect(
          commandRule(
            `${prefix}${shell} "${script}Get-Content .env"`,
            location,
          ),
        ).toBe("secret-file");
      }, 5000);
    }
  }
}
