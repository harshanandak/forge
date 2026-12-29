import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { safeName, windowsFilePath } from "../../src/adapters/fs/durable-io.ts";
test("authenticated mesh get transfers and faults", () => {
  const result = spawnSync(
    "node",
    [join(import.meta.dirname, "mesh-get-cases.ts")],
    { encoding: "utf8", timeout: 90000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 95000);
test("Windows implicit names cannot select devices or streams", () => {
  for (const name of [
    "a:b.txt",
    "NUL",
    "con.log",
    "LPT1",
    "COM²",
    "bad.",
    "bad ",
    "..\\x",
  ])
    expect(safeName(name, true)).toBe(false);
  expect(safeName("ok.txt", true)).toBe(true);
}, 5000);
test("Windows devices and pipe shares are rejected before opening", () => {
  for (const path of [
    String.raw`C:\dir\NUL`,
    "CON",
    "//?/PhysicalDrive0",
    "//./GLOBALROOT/Device/HarddiskVolume1/file",
    String.raw`\\.\GLOBALROOT`,
    "//?/Volume{01234567-89ab-cdef-0123-456789abcdef}/file",
    "//?/C:",
    "//?/GLOBALROOT/Device/NamedPipe/x",
    "//host//pIpE. //x/",
    "//?/UNC/host/IpC$ . /x",
    "//?/UNC/./share/x",
    "//?/UNC/?/share/x",
    "//host",
    "C:/dir/CON. /",
    "//?/C:/NUL.txt",
    "//host/ipc$/",
    "//host/MailSlot/x",
    "//?/UNC/host/mailslot/x",
    String.raw`\\.\PhysicalDrive0`,
    String.raw`\\.\pipe\x`,
    String.raw`\\?\pipe\x`,
    String.raw`\\localhost\pipe\x`,
    String.raw`\\?\UNC\host\PIPE\x`,
  ])
    expect(windowsFilePath(path)).toBe(false);
  for (const path of [
    String.raw`\\host\share\file`,
    String.raw`\\?\UNC\host\share\file`,
    "C:/data/日本語.txt",
    "//?/C:/" + "長い/".repeat(120) + "file",
    "//?/UNC//host//share//файл/",
    "//host//share. /file",
  ])
    expect(windowsFilePath(path)).toBe(true);
}, 5000);
