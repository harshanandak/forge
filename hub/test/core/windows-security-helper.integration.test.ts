import { afterAll, afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsDirectoryCreator } from "../../src/adapters/windows-security.ts";
import { verifyWindowsDescriptor } from "../../src/core/windows-security.ts";
import { protectionFixture, timeout } from "./protect-fixture.ts";

const { temp, cleanup } = protectionFixture();
const windows = process.platform === "win32";
const entry = fileURLToPath(
  new URL("../../bin/windows-security-helper.mjs", import.meta.url),
);
const samples: string[] = [];
const refused = { status: 1, stdout: "", stderr: "" };
const accepted = { status: 0, stdout: "private", stderr: "" };

afterEach(cleanup);
afterAll(() => {
  for (const sample of samples) console.log(`COLD START ${sample}`);
});

type Request = { operation: string } & Record<string, unknown>;

type Launch = { runtime?: string; prefix?: string; cwd?: string };

function launch(
  request: Request | string,
  { runtime = process.execPath, prefix = "", cwd }: Launch = {},
) {
  const json = typeof request === "string" ? request : JSON.stringify(request);
  const started = performance.now();
  const { status, stdout, stderr } = spawnSync(runtime, [entry], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    input: prefix + Buffer.from(json).toString("base64"),
  });
  const elapsed = Math.round(performance.now() - started);
  const operation = typeof request === "string" ? "raw" : request.operation;
  samples.push(
    `${runtime === "node" ? "node" : "bun"} ${operation} ${elapsed}ms`,
  );
  return { status, stdout, stderr };
}

const request = (operation: string, path: string, kind = "dir") => ({
  path,
  kind,
  operation,
  end: Date.now() + 5_000,
});

test.each([
  ["not JSON", "{"],
  ["null", "null"],
  [
    "missing path",
    JSON.stringify({ kind: "dir", operation: "verify", end: 1 }),
  ],
  [
    "bad kind",
    JSON.stringify({ path: "x", kind: "link", operation: "verify", end: 1 }),
  ],
  [
    "inherited operation",
    JSON.stringify({ path: "x", kind: "dir", operation: "toString", end: 1 }),
  ],
  [
    "string end",
    JSON.stringify({ path: "x", kind: "dir", operation: "verify", end: "1" }),
  ],
])(
  "refuses a malformed request: %s",
  (_name, json) => {
    expect(launch(json)).toEqual(refused);
  },
  timeout,
);

test.skipIf(windows)(
  "refuses every operation off Windows",
  () => {
    expect(launch(request("verify", temp()))).toEqual(refused);
  },
  timeout,
);

test.skipIf(!windows)(
  "runs each Windows operation in a fresh child",
  async () => {
    const reader = await windowsDirectoryCreator();
    const base = temp();
    const dir = join(base, "private-dir");
    const file = join(dir, "private-file");
    const plain = join(base, "plain-file");
    writeFileSync(plain, "plain");
    const parity = (operation: string, path: string, kind: "dir" | "file") =>
      verifyWindowsDescriptor(reader, path, kind, operation === "verify-chain")
        ? accepted
        : refused;
    expect(launch(request("create-dir", dir))).toEqual(accepted);
    expect(verifyWindowsDescriptor(reader, dir, "dir", false)).toBe(true);
    expect(launch(request("create-dir", dir))).toEqual(refused);
    expect(launch(request("verify", dir))).toEqual(accepted);
    expect(launch(request("verify-chain", dir))).toEqual(
      parity("verify-chain", dir, "dir"),
    );
    expect(launch(request("verify", plain, "file"))).toEqual(
      parity("verify", plain, "file"),
    );
    expect(launch(request("create-file", file, "file"))).toEqual(accepted);
    expect(verifyWindowsDescriptor(reader, file, "file", false)).toBe(true);
    expect(launch(request("create-file", file, "file"))).toEqual(refused);
    expect(launch(request("harden-file", file, "file"))).toEqual(accepted);
    expect(launch(request("harden-file", plain, "file"))).toEqual(refused);
    const late = join(base, "late");
    expect(
      launch({ ...request("create-dir", late), end: Date.now() - 1 }),
    ).toEqual(refused);
    expect(existsSync(late)).toBe(false);
  },
  timeout,
);

test.skipIf(!windows)(
  "runs the helper entry under Node",
  () => {
    const dir = join(temp(), "node-dir");
    const node = { runtime: "node" };
    expect(launch(request("create-dir", dir), node)).toEqual(accepted);
    expect(launch(request("verify", dir), node)).toEqual(accepted);
  },
  timeout,
);

test.skipIf(!windows)(
  "refuses a bad envelope, an empty path or a mismatched kind without changes",
  async () => {
    const reader = await windowsDirectoryCreator();
    const dir = join(temp(), "private-dir");
    expect(launch(request("create-dir", dir))).toEqual(accepted);
    const verify = request("verify", dir);
    expect(launch(verify, { prefix: "!" })).toEqual(refused);
    expect(launch(verify, { prefix: " \r\n\t" })).toEqual(accepted);
    expect(launch(request("verify", ""), { cwd: dir })).toEqual(refused);
    expect(launch(request("verify-chain", dir, "file"))).toEqual(refused);
    const file = join(dir, "file");
    const folder = join(dir, "folder");
    expect(launch(request("create-file", file, "dir"))).toEqual(refused);
    expect(launch(request("create-dir", folder, "file"))).toEqual(refused);
    expect([existsSync(file), existsSync(folder)]).toEqual([false, false]);
    const plain = join(dir, "plain");
    writeFileSync(plain, "plain");
    const before = reader.read(plain, false);
    expect(launch(request("harden-file", plain, "dir"))).toEqual(refused);
    expect(reader.read(plain, false)).toEqual(before);
  },
  timeout,
);
