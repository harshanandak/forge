import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, win32 } from "node:path";
import {
  patchWindowsShim,
  readCmdShimTarget,
} from "../../../bin/install-native.ts";
import { patchPackageLauncher } from "../../../src/adapters/package-manager/windows-launcher.ts";

setDefaultTimeout(5_000);

const root = mkdtempSync(join(tmpdir(), "forge-install-native-test-"));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const version = "1.2.3";
const unixOnly = test.skipIf(process.platform === "win32");

type Fixture = {
  packageRoot: string;
  script: string;
  nativeTarget: string;
  globalEntry: string;
  localEntry: string;
  nodeEntry: string;
};
function fixture(options: {
  platform?: "missing" | "matching" | "other-version";
  binary?: "matching" | "wrong-version" | "failing";
  global?: "npm" | "other" | "none";
  local?: "npm" | "pnpm" | "none";
  nestedPlatform?: boolean;
}): Fixture {
  const folder = mkdtempSync(join(root, "install-"));
  const modules = join(folder, "prefix", "lib", "node_modules");
  const packageRoot = join(modules, "@southbrick", "forge");
  const bin = join(packageRoot, "dist", "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(folder, "prefix", "bin"), { recursive: true });
  mkdirSync(join(modules, ".bin"), { recursive: true });
  copyFileSync(
    join(import.meta.dirname, "../../../bin/install-native.ts"),
    join(bin, "install-native.ts"),
  );
  mkdirSync(join(packageRoot, "dist", "src", "adapters", "process"), {
    recursive: true,
  });
  copyFileSync(
    join(import.meta.dirname, "../../../src/adapters/process/probe.ts"),
    join(packageRoot, "dist", "src", "adapters", "process", "probe.ts"),
  );
  mkdirSync(join(packageRoot, "dist", "src", "assembly"), {
    recursive: true,
  });
  copyFileSync(
    join(import.meta.dirname, "../../../src/assembly/install-native.ts"),
    join(packageRoot, "dist", "src", "assembly", "install-native.ts"),
  );
  mkdirSync(join(packageRoot, "dist", "src", "adapters", "package-manager"), {
    recursive: true,
  });
  copyFileSync(
    join(
      import.meta.dirname,
      "../../../src/adapters/package-manager/install-script.ts",
    ),
    join(
      packageRoot,
      "dist",
      "src",
      "adapters",
      "package-manager",
      "install-script.ts",
    ),
  );
  copyFileSync(
    join(
      import.meta.dirname,
      "../../../src/adapters/package-manager/windows-launcher.ts",
    ),
    join(
      packageRoot,
      "dist",
      "src",
      "adapters",
      "package-manager",
      "windows-launcher.ts",
    ),
  );
  writeFileSync(
    join(packageRoot, "package.json"),
    `${JSON.stringify({ name: "@southbrick/forge", version })}\n`,
  );
  const nodeEntry = join(bin, "forge.js");
  writeFileSync(nodeEntry, '#!/usr/bin/env node\nconsole.log("node-entry")\n');
  chmodSync(nodeEntry, 0o755);
  if (options.platform !== "missing") {
    const platform = join(
      options.nestedPlatform ? join(packageRoot, "node_modules") : modules,
      `@southbrick/forge-${process.platform}-${process.arch}`,
    );
    mkdirSync(platform, { recursive: true });
    writeFileSync(
      join(platform, "package.json"),
      `${JSON.stringify({
        name: `@southbrick/forge-${process.platform}-${process.arch}`,
        version: options.platform === "other-version" ? "1.2.4" : version,
      })}\n`,
    );
    const behavior = options.binary ?? "matching";
    const text =
      behavior === "failing"
        ? "#!/bin/sh\nexit 1\n"
        : `#!/bin/sh\nprintf '%s\\n' '${behavior === "wrong-version" ? "1.2.4" : version}'\n`;
    const binary = join(platform, "forge-native");
    writeFileSync(binary, text);
    chmodSync(binary, 0o755);
  }
  const globalEntry = join(folder, "prefix", "bin", "forge");
  const localEntry = join(modules, ".bin", "forge");
  const link = (entry: string, target: string) => {
    symlinkSync(relative(dirname(entry), target), entry);
  };
  if (options.global === "npm") link(globalEntry, nodeEntry);
  if (options.global === "other") {
    const other = join(folder, "other.js");
    writeFileSync(other, "");
    link(globalEntry, other);
  }
  if (options.local === "npm") link(localEntry, nodeEntry);
  if (options.local === "pnpm")
    writeFileSync(
      localEntry,
      '#!/bin/sh\nexec node "$basedir/../@southbrick/forge/dist/bin/forge.js" "$@"\n',
    );
  return {
    packageRoot,
    script: join(bin, "install-native.ts"),
    nativeTarget: join(bin, "forge-native"),
    globalEntry,
    localEntry,
    nodeEntry,
  };
}

function install(
  run: Fixture,
  agent = "npm/11.0.0 node/v24 test",
  runtime?: "node",
): void {
  const result = spawnSync(process.execPath, [run.script], {
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_user_agent: agent,
      FORGE_RUNTIME: runtime,
    },
    windowsHide: true,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
}

function unixFixture(options: Parameters<typeof fixture>[0]): Fixture {
  const run = fixture({
    platform: "matching",
    binary: "matching",
    global: "npm",
    local: "npm",
    ...options,
  });
  install(run);
  return run;
}

unixOnly("leaves the Node entry when the platform package is missing", () => {
  const run = unixFixture({ platform: "missing" });
  expect(existsSync(run.nativeTarget)).toBe(false);
  expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
});

unixOnly(
  "leaves the Node entry when the platform package has another version",
  () => {
    const run = unixFixture({ platform: "other-version" });
    expect(existsSync(run.nativeTarget)).toBe(false);
    expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
  },
);

unixOnly("leaves the Node entry when the binary fails", () => {
  const run = unixFixture({ binary: "failing" });
  expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
});

unixOnly("leaves the Node entry when the binary prints another version", () => {
  const run = unixFixture({ binary: "wrong-version" });
  expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
});

unixOnly("retargets npm symlinks to the native binary", () => {
  const run = unixFixture({});
  for (const entry of [run.globalEntry, run.localEntry])
    expect(realpathSync(entry)).toBe(realpathSync(run.nativeTarget));
  const result = spawnSync(run.globalEntry, ["--version"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(`${version}\n`);
});

unixOnly(
  "retargets through a platform package nested in @southbrick/forge",
  () => {
    const run = unixFixture({ nestedPlatform: true });
    expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nativeTarget));
  },
);

unixOnly("retargets npm symlinks for a bun installer", () => {
  const run = fixture({
    platform: "matching",
    binary: "matching",
    global: "npm",
    local: "npm",
  });
  install(run, "bun/1.4.5 npm/? node/v26 test");
  for (const entry of [run.globalEntry, run.localEntry])
    expect(realpathSync(entry)).toBe(realpathSync(run.nativeTarget));
});

unixOnly("leaves npm-shaped entries alone for a non-npm installer", () => {
  const run = fixture({
    platform: "matching",
    binary: "matching",
    global: "npm",
    local: "npm",
  });
  install(run, "yarn/1.22.22 npm/? node/v24 test");
  expect(existsSync(run.nativeTarget)).toBe(false);
  expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
  expect(realpathSync(run.localEntry)).toBe(realpathSync(run.nodeEntry));
});

unixOnly(
  "FORGE_RUNTIME=node keeps the Node entry beside a working binary",
  () => {
    const run = fixture({ global: "npm", local: "npm" });
    install(run, undefined, "node");
    expect(existsSync(run.nativeTarget)).toBe(false);
    for (const entry of [run.globalEntry, run.localEntry])
      expect(realpathSync(entry)).toBe(realpathSync(run.nodeEntry));
    install(run);
    expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nativeTarget));
  },
);

unixOnly("leaves an entry that is not ours alone", () => {
  const run = unixFixture({ global: "other", local: "none" });
  expect(realpathSync(run.globalEntry)).not.toBe(
    realpathSync(run.nativeTarget),
  );
  expect(lstatSync(run.globalEntry).isSymbolicLink()).toBe(true);
});

unixOnly("leaves a pnpm-style shim alone", () => {
  const run = unixFixture({ global: "none", local: "pnpm" });
  expect(lstatSync(run.localEntry).isSymbolicLink()).toBe(false);
  expect(readFileSync(run.localEntry, "utf8")).toContain("dist/bin/forge.js");
});

unixOnly("a second run changes nothing", () => {
  const run = unixFixture({});
  const before = lstatSync(run.globalEntry).ino;
  const target = readlinkSync(run.globalEntry);
  install(run);
  expect(lstatSync(run.globalEntry).ino).toBe(before);
  expect(readlinkSync(run.globalEntry)).toBe(target);
});

unixOnly("a validation failure half way leaves a working Node entry", () => {
  const run = unixFixture({ binary: "failing", local: "none" });
  expect(realpathSync(run.globalEntry)).toBe(realpathSync(run.nodeEntry));
  const result = spawnSync(run.globalEntry, [], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("node-entry\n");
});

function stockSh(target: string): string {
  return `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\n\ncase \`uname\` in\n    *CYGWIN*|*MINGW*|*MSYS*)\n        if command -v cygpath > /dev/null 2>&1; then\n            basedir=\`cygpath -w "$basedir"\`\n        fi\n    ;;\nesac\n\nif [ -x "$basedir/node" ]; then\n  exec "$basedir/node"  "$basedir/${target}" "$@"\nelse \n  exec node  "$basedir/${target}" "$@"\nfi\n`;
}
function stockCmd(target: string): string {
  return `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;
}
function stockPs1(target: string): string {
  return `#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n\n$exe=""\nif ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {\n  $exe=".exe"\n}\n$ret=0\nif (Test-Path "$basedir/node$exe") {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & "$basedir/node$exe"  "$basedir/${target}" $args\n  } else {\n    & "$basedir/node$exe"  "$basedir/${target}" $args\n  }\n  $ret=$LASTEXITCODE\n} else {\n  if ($MyInvocation.ExpectingInput) {\n    $input | & "node$exe"  "$basedir/${target}" $args\n  } else {\n    & "node$exe"  "$basedir/${target}" $args\n  }\n  $ret=$LASTEXITCODE\n}\nexit $ret\n`;
}

const layouts = [
  {
    name: "local",
    root: "C:\\project\\node_modules\\@southbrick\\forge",
    shim: "C:\\project\\node_modules\\.bin\\forge",
    forward: "../@southbrick/forge/dist/bin/forge.js",
    backward: "..\\@southbrick\\forge\\dist\\bin\\forge.js",
  },
  {
    name: "global",
    root: "C:\\npm\\node_modules\\@southbrick\\forge",
    shim: "C:\\npm\\forge",
    forward: "node_modules/@southbrick/forge/dist/bin/forge.js",
    backward: "node_modules\\@southbrick\\forge\\dist\\bin\\forge.js",
  },
];

for (const layout of layouts) {
  test(`patched ${layout.name} Windows shims still read inside our package`, () => {
    const stocks = [
      ["", stockSh(layout.forward)],
      [".cmd", stockCmd(layout.backward)],
      [".ps1", stockPs1(layout.forward)],
    ] as const;
    for (const [extension, stock] of stocks) {
      const file = `${layout.shim}${extension}`;
      const patched = patchWindowsShim(file, stock, layout.root);
      expect(patched).toBeDefined();
      expect(patched).not.toBe(stock);
      const target = readCmdShimTarget(file, patched!);
      expect(target).toBeDefined();
      expect(win32.resolve(win32.dirname(file), target!).toLowerCase()).toBe(
        win32.resolve(layout.root, "dist", "bin", "forge.js").toLowerCase(),
      );
      expect(patched).toContain("forge-native.exe");
      expect(patchWindowsShim(file, patched!, layout.root)).toBe(patched);
    }
  });
}

test("the Windows fast paths keep shell, cmd and PowerShell argument and exit handling", () => {
  const layout = layouts[0]!;
  const sh = patchWindowsShim(
    layout.shim,
    stockSh(layout.forward),
    layout.root,
  )!;
  expect(sh).toContain('exec "$forge_native" "$@"');
  const fast = sh.slice(0, sh.indexOf("basedir=$(dirname"));
  for (const external of ["dirname", "sed", "uname", "cygpath"])
    expect(fast).not.toContain(external);
  const cmd = patchWindowsShim(
    `${layout.shim}.cmd`,
    stockCmd(layout.backward),
    layout.root,
  )!;
  expect(cmd).toContain('exe" %*\r\n@EXIT /B %ERRORLEVEL%');
  expect(cmd.split(":forge_stock")[0]).not.toContain("(");
  const ps1 = patchWindowsShim(
    `${layout.shim}.ps1`,
    stockPs1(layout.forward),
    layout.root,
  )!;
  expect(ps1).toContain("$input | & $forge_native $args");
  expect(ps1).toContain("exit $LASTEXITCODE");
});

function buildBunxShebang(
  binPath: string,
  launcher: string,
  flags = 0xab37,
): Buffer {
  const binBytes = Buffer.from(binPath, "utf16le");
  const launcherBytes = Buffer.from(launcher, "utf16le");
  const trailer = Buffer.alloc(10);
  trailer.writeUInt32LE(binBytes.length, 0);
  trailer.writeUInt32LE(launcherBytes.length, 4);
  trailer.writeUInt16LE(flags, 8);
  return Buffer.concat([
    binBytes,
    Buffer.from([0x22, 0x00, 0x00, 0x00]),
    launcherBytes,
    trailer,
  ]);
}

function buildBunxDirect(binPath: string, flags = 0xab30): Buffer {
  const trailer = Buffer.alloc(6);
  trailer.writeUInt16LE(0x22, 0);
  trailer.writeUInt16LE(0, 2);
  trailer.writeUInt16LE(flags, 4);
  return Buffer.concat([Buffer.from(binPath, "utf16le"), trailer]);
}

const realLocalBunxHex =
  "400073006f0075007400680062007200690063006b005c0066006f007200670065005c0064006900730074005c00620069006e005c0066006f007200670065002e006a007300220000006e006f00640065002000460000000a00000037ab";
const realGlobalBunxHex =
  "69006e007300740061006c006c005c0067006c006f00620061006c005c006e006f00640065005f006d006f00640075006c00650073005c00400073006f0075007400680062007200690063006b005c0066006f007200670065005c0064006900730074005c00620069006e005c0066006f007200670065002e006a007300220000006e006f006400650020007e0000000a00000037ab";

test("patchPackageLauncher matches real Bun v1.4.5 local and global launcher bytes and re-runs as a no-op", () => {
  const localRoot = "C:\\project\\node_modules\\@southbrick\\forge";
  const localFile = "C:\\project\\node_modules\\.bin\\forge.bunx";
  const localStock = buildBunxShebang(
    "@southbrick\\forge\\dist\\bin\\forge.js",
    "node ",
  );
  expect(localStock.toString("hex")).toBe(realLocalBunxHex);
  const localPatched = patchPackageLauncher(localFile, localStock, localRoot);
  expect(localPatched).toEqual(
    buildBunxDirect("@southbrick\\forge\\dist\\bin\\forge-native.exe"),
  );
  expect(patchPackageLauncher(localFile, localPatched!, localRoot)).toBe(
    localPatched,
  );

  const globalRoot =
    "C:\\bun\\install\\global\\node_modules\\@southbrick\\forge";
  const globalFile = "C:\\bun\\bin\\forge.bunx";
  const globalStock = buildBunxShebang(
    "install\\global\\node_modules\\@southbrick\\forge\\dist\\bin\\forge.js",
    "node ",
  );
  expect(globalStock.toString("hex")).toBe(realGlobalBunxHex);
  const globalPatched = patchPackageLauncher(
    globalFile,
    globalStock,
    globalRoot,
  );
  expect(globalPatched).toEqual(
    buildBunxDirect(
      "install\\global\\node_modules\\@southbrick\\forge\\dist\\bin\\forge-native.exe",
    ),
  );
  expect(patchPackageLauncher(globalFile, globalPatched!, globalRoot)).toBe(
    globalPatched,
  );
});

test("patchPackageLauncher rejects foreign targets, unknown versions, absolute flags and malformed files", () => {
  const root = "C:\\project\\node_modules\\@southbrick\\forge";
  const file = "C:\\project\\node_modules\\.bin\\forge.bunx";
  const stock = buildBunxShebang(
    "@southbrick\\forge\\dist\\bin\\forge.js",
    "node ",
  );
  expect(
    patchPackageLauncher(
      file,
      buildBunxShebang("other\\dist\\bin\\forge.js", "node "),
      root,
    ),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(
      file,
      buildBunxDirect("@southbrick\\forge\\dist\\bin\\other.exe"),
      root,
    ),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(
      file,
      buildBunxShebang(
        "@southbrick\\forge\\dist\\bin\\forge.js",
        "node ",
        (2738 << 4) | 0b0111,
      ),
      root,
    ),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(
      file,
      buildBunxShebang(
        "@southbrick\\forge\\dist\\bin\\forge.js",
        "node ",
        (2739 << 4) | 0b1111,
      ),
      root,
    ),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(
      file,
      buildBunxShebang("@southbrick\\forge\\dist\\bin\\forge.js", "node"),
      root,
    ),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(file, stock.subarray(0, stock.length - 1), root),
  ).toBeUndefined();
  expect(
    patchPackageLauncher(file, stock.subarray(0, stock.length - 4), root),
  ).toBeUndefined();
  expect(patchPackageLauncher(file, Buffer.alloc(4), root)).toBeUndefined();
  const badTerminator = Buffer.from(stock);
  badTerminator.writeUInt16LE(0x21, 70);
  expect(patchPackageLauncher(file, badTerminator, root)).toBeUndefined();
  const badLen = Buffer.from(stock);
  badLen.writeUInt32LE(68, badLen.length - 10);
  expect(patchPackageLauncher(file, badLen, root)).toBeUndefined();
});
