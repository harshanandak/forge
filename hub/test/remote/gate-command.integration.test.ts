import { expect, setDefaultTimeout, test } from "bun:test";
import { ok } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { HOST_KEY_PATTERN, TOKEN_PATTERN } from "../../src/contract/ids.ts";
import * as core from "../../src/core/index.ts";
import { a, fixture } from "../core/fixture.ts";
import { timeout } from "../core/protect-fixture.ts";
import { powershell, readInput } from "../core/protect-windows-reference.ts";
import { create, output, refusal } from "./admin-fixtures.ts";

setDefaultTimeout(30_000);
const windows = process.platform === "win32";
const kinds = ["token", "host"] as const;
const bin = fileURLToPath(new URL("../../bin/forge-hub.mjs", import.meta.url));

function run(args: string[], config: string, cwd?: string) {
  const { status, stdout, stderr, error } = spawnSync("node", [bin, ...args], {
    encoding: "utf8",
    cwd,
    windowsHide: true,
    timeout,
    env: { ...process.env, FORGE_HUB_CONFIG: config },
  });
  if (error) throw error;
  ok(!hasSecretPattern(stdout + stderr), "Unexpected credential output");
  return { status, stdout, stderr };
}

async function workspace(messages = false) {
  const f = await fixture({
    chat: { adapter: "off" },
    slack: { mode: "off", buttons: false },
    hooks: { enabled: true },
    ...(messages ? {} : { people: [a], projects: [] }),
    doorbells: [],
  });
  const settings = join(f.config.dataDir, "-");
  await fs.writeFile(settings, JSON.stringify(f.config));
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
  const stat = await fs.lstat(path);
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

test.each(kinds)("%s refuses unsafe paths and unknown people", async (kind) => {
  const f = await workspace();
  const ancestor = join(await fs.realpath(f.root), "ancestor");
  const parent = join(ancestor, "private");
  const link = join(await fs.realpath(f.root), "link");
  expect(await core.createPrivateDirectory(ancestor)).toBe(true);
  expect(await core.createPrivateDirectory(parent)).toBe(true);
  expect(core.protectDirectoryChain(parent)).toBe(true);
  await fs.symlink(f.config.dataDir, link, windows ? "junction" : "dir");
  if (windows)
    expect(windowsCheck<boolean>(makeReplaceable, ancestor)).toBe(true);
  else await fs.chmod(ancestor, 0o770);
  expect(core.protectPath(parent, "dir")).toBe(true);
  expect(core.protectDirectoryChain(parent)).toBe(false);
  const missing = join(ancestor, "missing");
  for (const dir of [parent, missing, link]) {
    const path = join(dir, "credential");
    expect(run(create(kind, path), f.settings)).toEqual(
      refusal("OUTPUT_PARENT_UNSAFE"),
    );
    expect(existsSync(path)).toBe(false);
  }
  expect(existsSync(missing)).toBe(false);
  const rejected = join(f.config.dataDir, "unknown-person");
  expect(run(create(kind, rejected, "per_nobody"), f.settings)).toEqual(
    refusal("PERSON_UNKNOWN"),
  );
  expect(existsSync(rejected)).toBe(false);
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
  const forms = [[], ["--config", "-"], ["--config=-"]];
  const launch = (args: string[]) =>
    run(args, ambient.settings, wanted.config.dataDir);
  for (const [index, form] of forms.entries()) {
    const path = join(wanted.config.dataDir, kind, String(index));
    const result = launch([...create(kind, path), ...form]);
    const [id = ""] = result.stdout.split(" ");
    expect(result).toEqual(output(0, id + " " + path + "\n"));
    expect(id.startsWith(token ? "tok_" : "hst_")).toBe(true);
    const body = await fs.readFile(path, "utf8");
    const secret = body.trimEnd().slice(prefix.length);
    expect(pattern.test(secret) && body === prefix + secret + "\n").toBe(true);
    const hash = createHash("sha256").update(secret).digest("hex");
    const stored = hashes();
    const selected = index === 0 ? 1 : 0;
    expect(stored[selected] === hash).toBe(true);
    expect(stored[1 - selected]).toBeUndefined();
    await verifyPrivate(path);
    expect(launch([kind, "revoke", id, ...form])).toEqual(
      output(0, "revoked\n"),
    );
    expect(hashes()).toEqual([undefined, undefined]);
  }
});

test.skipIf(!windows)("Windows sharing blocks deletion", async () => {
  const f = await workspace();
  const path = join(f.config.dataDir, "sharing-control");
  await fs.writeFile(path, "fixture");
  const denied = windowsCheck<boolean>(
    `
$handle = [IO.File]::Open($request, 'Open', 'Read', 'ReadWrite')
try {
  try { [IO.File]::Delete($request); $denied = $false }
  catch { $denied = ($_.Exception.GetBaseException().HResult -band 0xFFFF) -eq 32 }
} finally { $handle.Dispose() }
[IO.File]::Delete($request)
ConvertTo-Json -InputObject $denied -Compress
`,
    path,
  );
  expect(denied).toBe(true);
  expect(existsSync(path)).toBe(false);
});

const forms = [
  ["ambient", [], 1],
  ["separate", ["--config", "-"], 0],
  ["inline", ["--config=-"], 0],
  ["invalid", [], -1],
] as const;

test.each(forms)(
  "H23 messages use the selected store for %s",
  async (_form, flags, selected) => {
    const wanted = await workspace(true);
    const ambient = await workspace(true);
    const execute = (args: string[]) =>
      run(args, ambient.settings, wanted.config.dataDir);
    const common = ["--person", a.personId, "--project", "prj_one"];
    const inbox = ["inbox", ...common];
    const message = join(wanted.config.dataDir, "message");
    await fs.writeFile(message, "Selected store");
    const send = (id: string) => [
      "send",
      ...common,
      "--session",
      id,
      "--to",
      a.personId,
      "--file",
      message,
    ];
    const rows = (table: string) =>
      [wanted, ambient].map(({ db }) =>
        db.prepare("SELECT * FROM " + table).all(),
      );
    const snapshot = () => ["sessions", "inbox_items"].map(rows);
    if (selected < 0) {
      const before = snapshot();
      const invalid = [
        ["--config"],
        ["--config="],
        ["--config", ""],
        ["--config", "-", "--config", "-"],
        ["--config=-", "--config", "-"],
      ];
      for (const extra of invalid)
        for (const args of [inbox, send("ses_unknown")])
          expect(execute([...args, ...extra]).status).toBe(2);
      expect(snapshot()).toEqual(before);
      return;
    }
    const opened = execute([...inbox, ...flags]);
    expect(opened.status).toBe(0);
    const parsed = JSON.parse(opened.stdout) as {
      result: { sessionId: string };
    };
    const { sessionId } = parsed.result;
    expect(execute([...send(sessionId), ...flags]).status).toBe(0);
    expect(rows("sessions")[selected]).toMatchObject([
      { session_id: sessionId },
    ]);
    const item = { kind: "cli_message", text: "Selected store" };
    expect(rows("inbox_items")[selected]).toMatchObject([item]);
    expect(snapshot().map((stores) => stores[1 - selected])).toEqual([[], []]);
  },
);
