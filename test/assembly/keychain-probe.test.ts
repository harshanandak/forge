import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const security = "/usr/bin/security";
function run(label: string, home: string, args: string[], input?: string) {
  const began = performance.now();
  const out = spawnSync(security, args, {
    encoding: "utf8",
    timeout: 8_000,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    ...(input === undefined ? {} : { input }),
  });
  console.log(
    `PROBE ${label} ${Math.round(performance.now() - began)}ms status=${out.status} signal=${out.signal} stderr=${out.stderr.trim()}`,
  );
  return out;
}
const add =
  "add-generic-password -U -s forge-probe -a probe -w cHJvYmU\n";

test("keychain probe", () => {
  const real = homedir();
  run("real default", real, ["default-keychain"]);
  run("real add", real, ["-i"], add);
  run("real find", real, [
    "find-generic-password",
    "-s",
    "forge-probe",
    "-a",
    "probe",
  ]);
  const empty = mkdtempSync(join(tmpdir(), "probe-"));
  run("empty default", empty, ["default-keychain"]);
  run("empty find", empty, [
    "find-generic-password",
    "-s",
    "forge-probe",
    "-a",
    "missing",
  ]);
  run("empty add", empty, ["-i"], add);
  expect(true).toBe(true);
}, 60_000);
