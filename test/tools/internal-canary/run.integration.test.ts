import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Report } from "../../../tools/e2e/internal-canary/canary.ts";

const TIMEOUT = 30_000;
const script = join(
  import.meta.dirname,
  "../../../tools/e2e/internal-canary/canary.ts",
);
const folder = mkdtempSync(join(tmpdir(), "canary-test-"));
const home = join(folder, "someone");
const device = join(home, ".forge");
mkdirSync(device, { recursive: true });
const tarball = join(folder, "build.tgz");
writeFileSync(tarball, "not the approved build");
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function start(out: string, workDir: string, build = tarball) {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH");
  const options = {
    forge: "forge",
    tarball: build,
    "expect-sha256": "0".repeat(64),
    commit: "a".repeat(40),
    machine: "test machine",
    "work-dir": workDir,
    out,
  };
  return spawnSync(
    node,
    [
      script,
      "run",
      ...Object.entries(options).flatMap(([name, value]) => [
        `--${name}`,
        value,
      ]),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: TIMEOUT,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
}

test(
  "a wrong SHA-256 fails before anything is installed and the result names nobody",
  () => {
    const out = join(folder, "wrong.json");
    const work = join(folder, "work");
    mkdirSync(work);
    const result = start(out, work);
    expect(result.status).toBe(1);
    const text = readFileSync(out, "utf8");
    const report = JSON.parse(text) as Report;
    expect(report.proofs[0]).toMatchObject({
      id: "approved-digest",
      status: "FAIL",
      sentence: "The tarball's SHA-256 is not the approved one.",
    });
    expect(
      report.proofs.slice(1).every(({ status }) => status === "NOT_EXECUTED"),
    ).toBe(true);
    expect(report.installedSha256).toBeNull();
    for (const personal of [
      home,
      folder,
      homedir(),
      "someone",
      userInfo().username,
      hostname(),
    ])
      expect(text).not.toContain(JSON.stringify(personal).slice(1, -1));
    expect(readdirSync(work)).toEqual([]);
  },
  TIMEOUT,
);

test(
  "a work folder inside the real device folder is refused untouched",
  () => {
    const out = join(folder, "refused.json");
    const result = start(out, device);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("real Forge device folder");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(device)).toEqual([]);
  },
  TIMEOUT,
);

test(
  "a run that cannot start or save its result names no folder",
  () => {
    const work = join(folder, "work-errors");
    mkdirSync(work);
    const missing = join(folder, "missing");
    for (const [result, reason] of [
      [start(join(folder, "a.json"), work, missing), "tarball does not exist"],
      [start(join(folder, "b.json"), missing), "ENOENT"],
      [start(join(missing, "c.json"), work), "ENOENT"],
    ] as const) {
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(reason);
      expect(result.stderr).not.toContain("canary-test-");
      expect(result.stderr).not.toContain("forge-canary-");
    }
    expect(readdirSync(work)).toEqual([]);
  },
  TIMEOUT,
);
