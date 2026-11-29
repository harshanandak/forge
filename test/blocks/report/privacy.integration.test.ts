import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PROJECT_MANIFEST } from "../../../src/assembly/project-manifest.ts";
import { powerShellArgs } from "../../powershell.ts";
import { type open, readDeviceReport, reportFixture } from "./fixtures.ts";
import { keyFor, namespace, ok } from "./probes.ts";

test("default filing recovers from absent and malformed configuration without editing it", async () => {
  using f = reportFixture();
  for (const config of [undefined, "not: [valid"]) {
    if (config !== undefined) writeFileSync(f.config, config);
    await f.withAssembly(async ({ cli }) => {
      const result = await cli(["report", "create", "Fixture recovery"]);
      expect(result.envelope).toMatchObject({ ok: true, warnings: [] });
    });
    expect(
      existsSync(f.config) ? readFileSync(f.config, "utf8") : undefined,
    ).toBe(config);
    expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
  }
}, 30_000);

async function withUnreadableManifest(
  path: string,
  prove: () => Promise<void>,
) {
  if (process.platform !== "win32") {
    chmodSync(path, 0);
    try {
      await prove();
    } finally {
      chmodSync(path, 0o600);
    }
    return;
  }
  const holder = spawn(
    "powershell.exe",
    powerShellArgs(
      "$held = [IO.File]::Open($env:FORGE_HELD, 'Open', 'Write', 'None'); 'ready'; [Console]::Out.Flush(); Start-Sleep -Seconds 25",
    ),
    {
      env: { ...process.env, FORGE_HELD: path },
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  const closed = once(holder, "close");
  try {
    await Promise.race([
      once(holder.stdout, "data", { signal: AbortSignal.timeout(5_000) }),
      closed.then(() => {
        throw Error("Manifest holder exited before it was ready");
      }),
    ]);
    await prove();
  } finally {
    holder.kill();
    await closed;
  }
}

test("unsafe optional manifests leave device filing available and project writes refused", async () => {
  using f = reportFixture();
  f.configure({ memory: { source: { builtin: "forge/memory" } } });
  const path = join(f.root, PROJECT_MANIFEST);
  const manifest = {
    schema: 1,
    id: "11111111-1111-4111-8111-111111111111",
    name: "ManifestCanary",
  };
  const valid = JSON.stringify(manifest);
  const projectStore = join(f.root, ".forge/state.sqlite");
  const prove = async (
    { cli, call }: Awaited<ReturnType<typeof open>>,
    row: string,
    error: "INPUT_INVALID" | "PROJECT_MANIFEST_UNSAFE",
  ) => {
    const before = lstatSync(path);
    const message = "ManifestCanary during " + row;
    const fingerprint = keyFor(message);
    const project = readFileSync(projectStore);
    expect(
      ok((await cli(["report", "create", message])).envelope),
    ).toMatchObject({
      fingerprint,
      count: 1,
    });
    const stored = await readDeviceReport(f.device, namespace, fingerprint);
    expect(stored.row?.value).toMatchObject({ summary: message, fingerprint });
    const projectWrite = await call("memory.add", {
      level: "project",
      text: message,
    });
    expect(projectWrite).toMatchObject({ ok: false, error: { code: error } });
    expect(projectWrite.ok ? "" : projectWrite.error.message).toContain(
      PROJECT_MANIFEST,
    );
    expect(await readDeviceReport(f.device, namespace, fingerprint)).toEqual(
      stored,
    );
    expect(readFileSync(projectStore)).toEqual(project);
    expect(lstatSync(path)).toMatchObject({
      mode: before.mode,
      ino: before.ino,
      dev: before.dev,
      mtimeMs: before.mtimeMs,
    });
  };

  writeFileSync(path, valid);
  await f.withAssembly(async (assembly) => {
    ok(
      await assembly.call("memory.add", {
        level: "project",
        text: "Valid manifest control",
      }),
    );
    unlinkSync(path);
    mkdirSync(path);
    await prove(
      assembly,
      "same assembly replacement",
      "PROJECT_MANIFEST_UNSAFE",
    );
    expect(readdirSync(path)).toEqual([]);
  });
  rmdirSync(path);

  for (const [row, bytes] of [
    ["malformed JSON", "{"],
    ["invalid schema", JSON.stringify({ ...manifest, schema: 2 })],
  ] as const) {
    writeFileSync(path, bytes);
    await f.withAssembly((assembly) => prove(assembly, row, "INPUT_INVALID"));
    expect(readFileSync(path, "utf8")).toBe(bytes);
  }

  writeFileSync(path, valid);
  await withUnreadableManifest(path, async () => {
    expect(() => readFileSync(path)).toThrow(/EACCES|EPERM|EBUSY/);
    await f.withAssembly((assembly) =>
      prove(assembly, "unreadable file", "PROJECT_MANIFEST_UNSAFE"),
    );
    expect(() => readFileSync(path)).toThrow(/EACCES|EPERM|EBUSY/);
  });
  expect(readFileSync(path, "utf8")).toBe(valid);
  unlinkSync(path);

  const windows = process.platform === "win32";
  const target = join(f.root, "manifest-target");
  if (windows) mkdirSync(target);
  const targetFile = windows ? join(target, "data.json") : target;
  writeFileSync(targetFile, valid);
  symlinkSync(target, path, windows ? "junction" : "file");
  const link = readlinkSync(path);
  await f.withAssembly((assembly) =>
    prove(assembly, "linked entry", "PROJECT_MANIFEST_UNSAFE"),
  );
  expect(readlinkSync(path)).toBe(link);
  expect(readFileSync(targetFile, "utf8")).toBe(valid);
  unlinkSync(path);

  mkdirSync(path);
  await f.withAssembly((assembly) =>
    prove(assembly, "directory", "PROJECT_MANIFEST_UNSAFE"),
  );
  expect(readdirSync(path)).toEqual([]);
}, 30_000);
