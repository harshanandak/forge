import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, lstat, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createPrivateDirectory,
  protectDirectoryChain,
  protectPath,
} from "../../src/core/index.ts";
import { runAdminCommand } from "../../src/remote/index.ts";
import { a, b, fixture, p1 } from "../core/fixture.ts";
import { powershell, readInput } from "../core/protect-windows-reference.ts";
import { capture } from "./admin-fixtures.ts";
import { config, fakeCore, key, token } from "./fixtures.ts";
import { child, hubCommand } from "./hook-fixtures.ts";

const timeout = 30_000;
const windows = process.platform === "win32";
const kinds = ["token", "host"] as const;
const exportArgs = (
  kind: (typeof kinds)[number],
  path: string,
  person = a.personId,
) => [
  kind,
  "create",
  "--person",
  person,
  "--label",
  "fixture",
  "--output",
  path,
];

async function workspace() {
  const f = await fixture({
    chat: { adapter: "off" },
    slack: { mode: "off", buttons: false },
    hooks: { enabled: true },
    people: [a, b],
    projects: [
      {
        projectId: p1,
        name: "Fixture",
        frontPersonId: a.personId,
        memberIds: [a.personId, b.personId],
      },
    ],
    doorbells: [],
  });
  const settings = join(f.config.dataDir, "settings.json");
  await writeFile(settings, JSON.stringify(f.config));
  const run = (args: string[]) =>
    child(f.root, [...hubCommand, ...args, "--config", settings]);
  return { ...f, settings, run };
}

function windowsCheck<T>(script: string, input: unknown) {
  return powershell<T>(
    "$ErrorActionPreference = 'Stop'\n" +
      "$ProgressPreference = 'SilentlyContinue'\n" +
      "$request = " +
      readInput +
      "\n" +
      script,
    input,
    8_000,
  );
}

async function allowReplacement(path: string) {
  if (!windows) {
    await chmod(path, 0o770);
    return;
  }
  expect(
    windowsCheck<boolean>(
      `
$acl = [IO.Directory]::GetAccessControl($request)
$world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$grant = [Security.AccessControl.FileSystemAccessRule]::new($world, 'DeleteSubdirectoriesAndFiles', 'Allow')
$acl.AddAccessRule($grant)
[IO.Directory]::SetAccessControl($request, $acl)
ConvertTo-Json -InputObject $true -Compress
`,
      path,
    ),
  ).toBe(true);
}

for (const kind of kinds) {
  test(
    "Gate A1 credential export rejects a replaceable ancestor for " + kind,
    async () => {
      const f = await workspace();
      const ancestor = join(await realpath(f.root), "ancestor");
      const parent = join(ancestor, "private");
      const path = join(parent, "credential");
      expect(await createPrivateDirectory(ancestor)).toBe(true);
      expect(await createPrivateDirectory(parent)).toBe(true);
      expect(protectDirectoryChain(parent)).toBe(true);
      await allowReplacement(ancestor);
      expect(protectPath(parent, "dir")).toBe(true);
      expect(protectDirectoryChain(parent)).toBe(false);
      const result = await f.run(exportArgs(kind, path));
      expect(result).toEqual({
        status: 1,
        stdout: "",
        stderr: "OUTPUT_PARENT_UNSAFE\n",
      });
      expect(await Bun.file(path).exists()).toBe(false);
      for (const table of ["tokens", "host_keys"])
        expect(
          f.db.prepare("SELECT COUNT(*) AS count FROM " + table).get(),
        ).toEqual({ count: 0 });
    },
    timeout,
  );
}

test(
  "Gate A6 output names cannot reflect a credential",
  async () => {
    const f = await workspace();
    const settings = config();
    const core = fakeCore(settings);
    for (const kind of kinds) {
      for (const value of [token, key]) {
        const parent = join(f.config.dataDir, "missing");
        const path = join(parent, value);
        const result = await capture(() =>
          runAdminCommand(
            exportArgs(kind, path, settings.people[0]?.personId),
            {
              config: settings,
              core,
              protectPath,
              readStdin: () => Promise.resolve(""),
            },
          ),
        );
        expect((result.stdout + result.stderr).includes(value)).toBe(false);
        expect(result).toEqual({
          status: 1,
          stdout: "",
          stderr: "OUTPUT_UNSAFE\n",
        });
        expect(await lstat(parent).catch(() => undefined)).toBeUndefined();
        expect(core.calls).toEqual([]);
      }
    }
  },
  timeout,
);

test(
  "Gate D3 real CLI selects the stated store and refuses duplicate config",
  async () => {
    const wanted = await workspace();
    const ambient = await workspace();
    const run = (flags: string[]) =>
      child(
        wanted.root,
        [
          ...hubCommand,
          "inbox",
          "--person",
          a.personId,
          "--project",
          p1,
          ...flags,
        ],
        "",
        { FORGE_HUB_CONFIG: ambient.settings },
      );
    const counts = () =>
      [wanted, ambient].map(({ db }) =>
        db.prepare("SELECT COUNT(*) AS count FROM sessions").get(),
      );
    for (const [flags, status, wantedCount, ambientCount] of [
      [[], 0, 0, 1],
      [["--config", wanted.settings], 0, 1, 1],
      [["--config=" + wanted.settings], 0, 2, 1],
      [["--config", wanted.settings, "--config", ambient.settings], 2, 2, 1],
      [["--config=" + wanted.settings, "--config", ambient.settings], 2, 2, 1],
    ] as const) {
      const result = await run([...flags]);
      expect(result.status, result.stderr).toBe(status);
      expect(counts()).toEqual([
        { count: wantedCount },
        { count: ambientCount },
      ]);
    }
  },
  timeout,
);

test(
  "Gate T4 final credential permissions are private after real export",
  async () => {
    const f = await workspace();
    const paths = kinds.map((kind) => join(f.config.dataDir, kind + "-output"));
    for (const [index, kind] of kinds.entries()) {
      const path = paths[index]!;
      const result = await f.run(exportArgs(kind, path));
      expect(result.status, result.stderr).toBe(0);
      const stat = await lstat(path);
      expect(stat.isFile()).toBe(true);
      if (windows) continue;
      expect(stat.mode & 0o7777).toBe(0o600);
      expect(process.geteuid?.()).toBe(stat.uid);
      if (process.platform === "darwin") {
        const entries = execFileSync("/bin/ls", ["-lde", path], {
          encoding: "utf8",
        })
          .trimEnd()
          .split("\n");
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatch(/^-rw-------(?!\+)/);
      }
    }
    if (windows)
      expect(
        windowsCheck<boolean[]>(
          `
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$results = @($request | ForEach-Object {
  $acl = [IO.File]::GetAccessControl($_)
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -eq $owner -and
   $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
   $rules[0].IdentityReference -eq $owner -and !$rules[0].IsInherited -and
   $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl' -and
   [int]$rules[0].InheritanceFlags -eq 0 -and [int]$rules[0].PropagationFlags -eq 0)
})
ConvertTo-Json -InputObject $results -Compress
`,
          paths,
        ),
      ).toEqual([true, true]);
  },
  timeout,
);
