import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalCli } from "../../local-cli.ts";

function snapshot(root: string) {
  return ["", ...readdirSync(root).sort()].map((name) => {
    const path = join(root, name);
    const { mode, mtimeNs } = statSync(path, { bigint: true });
    return {
      name,
      mode,
      mtimeNs,
      bytes: name ? readFileSync(path) : undefined,
    };
  });
}

if (process.platform === "linux") {
  for (const [verb, mode] of [
    ["show", 0o644],
    ["show", 0o666],
    ["add", 0o644],
  ] as const) {
    test(`device memory ${verb} with mode ${mode.toString(8)}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-device-mode-"));
      try {
        const device = join(root, "device");
        mkdirSync(join(root, ".forge"));
        writeFileSync(
          join(root, ".forge/config.yaml"),
          "schemaVersion: forge.config/1\nblocks:\n  memory:\n    source:\n      builtin: forge/memory\n",
        );
        const cli = (...args: string[]) =>
          runLocalCli(root, device, ["memory", ...args, "--json"], {
            FORGE_DEVICE_ROOT: device,
            FORGE_DEVICE_ID: "device-mode",
            FORGE_SESSION: "device-mode",
            FORGE_DAEMON: "0",
          });
        const added = await cli(
          "add",
          "--input",
          JSON.stringify({ level: "device", text: "original note" }),
        );
        expect(added.status, added.stdout).toBe(0);
        const { id } = (JSON.parse(added.stdout) as { result: { id: string } })
          .result;
        const path = join(device, "records.sqlite");
        chmodSync(path, mode);
        const before = snapshot(device);
        if (verb === "add") {
          const result = await cli(
            "add",
            "--input",
            JSON.stringify({ level: "device", text: "second note" }),
          );
          expect(result.status, result.stdout).toBe(0);
          expect(statSync(path).mode & 0o777).toBe(0o600);
        } else {
          const result = await cli("show", "--input", JSON.stringify({ id }));
          expect(result.status, result.stdout).toBe(mode === 0o644 ? 0 : 1);
          if (mode === 0o644)
            expect(JSON.parse(result.stdout) as unknown).toMatchObject({
              ok: true,
              result: {
                status: "found",
                note: { text: { text: "original note" } },
              },
            });
          expect(snapshot(device)).toEqual(before);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);
  }
}
