import { expect, setDefaultTimeout, test } from "bun:test";
import { ok } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { HOST_KEY_PATTERN, TOKEN_PATTERN } from "../../src/contract/ids.ts";
import {
  createPrivateDirectory,
  protectDirectoryChain,
  protectPath,
} from "../../src/core/index.ts";
import { a, fixture } from "../core/fixture.ts";
import { timeout } from "../core/protect-fixture.ts";
import { powershell, readInput } from "../core/protect-windows-reference.ts";
import { create, output } from "./admin-fixtures.ts";

setDefaultTimeout(timeout);
const windows = process.platform === "win32";
const kinds = ["token", "host"] as const;
const bin = fileURLToPath(new URL("../../bin/forge-hub.mjs", import.meta.url));

function run(args: string[], config: string) {
  const { status, stdout, stderr, error } = spawnSync("node", [bin, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout,
    env: { ...process.env, FORGE_HUB_CONFIG: config },
  });
  if (error) throw error;
  ok(!hasSecretPattern(stdout + stderr), "Unexpected credential output");
  return { status, stdout, stderr };
}

async function workspace() {
  const f = await fixture({
    chat: { adapter: "off" },
    slack: { mode: "off", buttons: false },
    hooks: { enabled: true },
    people: [a],
    projects: [],
    doorbells: [],
  });
  const settings = join(f.config.dataDir, "settings.json");
  await writeFile(settings, JSON.stringify(f.config));
  return { ...f, settings };
}

function windowsCheck<T>(script: string, input: unknown) {
  const setup =
    "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n$request = ";
  return powershell<T>(setup + readInput + "\n" + script, input, 8_000);
}

const makeReplaceable = `
$acl = [IO.Directory]::GetAccessControl($request)
$world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$grant = [Security.AccessControl.FileSystemAccessRule]::new($world, 'DeleteSubdirectoriesAndFiles', 'Allow')
$acl.AddAccessRule($grant)
[IO.Directory]::SetAccessControl($request, $acl)
ConvertTo-Json -InputObject $true -Compress
`;

const privateFile = `
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [IO.File]::GetAccessControl($request)
$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
$rules = $raw.DiscretionaryAcl
$ok = $raw.Owner -eq $owner -and $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
  $rules[0].SecurityIdentifier -eq $owner -and $rules[0].AceType -eq 'AccessAllowed' -and
  [int]$rules[0].AceFlags -eq 0 -and $rules[0].AccessMask -eq [int][Security.AccessControl.FileSystemRights]::FullControl
ConvertTo-Json -InputObject $ok -Compress
`;

async function verifyPrivate(path: string) {
  const stat = await lstat(path);
  expect(stat.isFile()).toBe(true);
  if (windows) {
    expect(windowsCheck<boolean>(privateFile, path)).toBe(true);
    return;
  }
  expect(stat.mode & 0o7777).toBe(0o600);
  expect(process.geteuid?.()).toBe(stat.uid);
  if (process.platform === "darwin") {
    const result = execFileSync("/bin/ls", ["-lde", path], {
      encoding: "utf8",
    });
    expect(result.trimEnd().split("\n")).toHaveLength(1);
    expect(result).toMatch(/^-rw-------(?!\+)/);
  }
}

test.each(kinds)("%s rejects unsafe output chains", async (kind) => {
  const f = await workspace();
  const ancestor = join(await realpath(f.root), "ancestor");
  const parent = join(ancestor, "private");
  const link = join(await realpath(f.root), "link");
  expect(await createPrivateDirectory(ancestor)).toBe(true);
  expect(await createPrivateDirectory(parent)).toBe(true);
  expect(protectDirectoryChain(parent)).toBe(true);
  await symlink(f.config.dataDir, link, windows ? "junction" : "dir");
  if (windows)
    expect(windowsCheck<boolean>(makeReplaceable, ancestor)).toBe(true);
  else await chmod(ancestor, 0o770);
  expect(protectPath(parent, "dir")).toBe(true);
  expect(protectDirectoryChain(parent)).toBe(false);
  const missing = join(ancestor, "missing");
  for (const dir of [parent, missing, link]) {
    const path = join(dir, "credential");
    expect(run(create(kind, path), f.settings)).toEqual(
      output(1, "", "OUTPUT_PARENT_UNSAFE\n"),
    );
    expect(existsSync(path)).toBe(false);
  }
  expect(existsSync(missing)).toBe(false);
  for (const table of ["tokens", "host_keys"]) {
    expect(
      f.db.prepare("SELECT COUNT(*) AS count FROM " + table).get(),
    ).toEqual({ count: 0 });
  }
});

test.each(kinds)("%s uses the selected credential store", async (kind) => {
  const wanted = await workspace();
  const ambient = await workspace();
  const token = kind === "token";
  const table = token ? "tokens" : "host_keys";
  const hashColumn = token ? "token_hash" : "key_hash";
  const pattern = token ? TOKEN_PATTERN : HOST_KEY_PATTERN;
  const prefix = token ? "FORGE_HUB_TOKEN=" : "";
  const query = `SELECT ${hashColumn} AS hash FROM ${table} WHERE revoked_at IS NULL`;
  const hashes = () =>
    [wanted, ambient].map(({ db }) => db.prepare(query).get()?.hash);
  const forms = [
    [],
    ["--config", wanted.settings],
    ["--config=" + wanted.settings],
  ];
  for (const [index, form] of forms.entries()) {
    const path = join(wanted.config.dataDir, kind, String(index));
    const result = run([...create(kind, path), ...form], ambient.settings);
    expect(result.status, result.stderr).toBe(0);
    const id = result.stdout.split(" ")[0];
    ok(id);
    expect(id.startsWith(token ? "tok_" : "hst_")).toBe(true);
    expect(result).toEqual(output(0, id + " " + path + "\n"));
    const body = await readFile(path, "utf8");
    const secret = body.trimEnd().slice(prefix.length);
    expect(pattern.test(secret) && body === prefix + secret + "\n").toBe(true);
    const hash = createHash("sha256").update(secret).digest("hex");
    const stored = hashes();
    const selected = index === 0 ? 1 : 0;
    expect(stored[selected] === hash).toBe(true);
    expect(stored[1 - selected]).toBeUndefined();
    if (index === 0) await verifyPrivate(path);
    expect(run([kind, "revoke", id, ...form], ambient.settings)).toEqual(
      output(0, "revoked\n"),
    );
    expect(hashes()).toEqual([undefined, undefined]);
  }
});

test("invalid config flags refuse before opening either store", async () => {
  const wanted = await workspace();
  const ambient = await workspace();
  const path = join(wanted.config.dataDir, "unused");
  const separate = ["--config", wanted.settings];
  const inline = ["--config=" + wanted.settings];
  for (const form of [
    ["--config"],
    ["--config="],
    ["--config", "--unknown"],
    [...separate, ...separate],
    [...inline, ...separate],
    [...inline, ...inline],
  ]) {
    const args = [...create("token", path), ...form];
    expect(run(args, ambient.settings)).toEqual(
      output(2, "", "usage: forge-hub <command>\n"),
    );
  }
  expect(existsSync(path)).toBe(false);
  for (const { db } of [wanted, ambient]) {
    expect(db.prepare("SELECT COUNT(*) AS count FROM people").get()).toEqual({
      count: 0,
    });
  }
});
