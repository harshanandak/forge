import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { PROJECT_ID } from "../assembly/cloud-fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { cleanupAttribution } from "../tools/cleanup-attribution.ts";
import { makeDatabase } from "./support.ts";

const forgeBin = resolve(import.meta.dirname, "../../dist/bin/forge.js");

const recordRefusedWalSwitch = (path: string) =>
  `data:text/javascript,${encodeURIComponent(`
    import { writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        if (sql.includes("journal_mode=WAL"))
          writeFileSync(${JSON.stringify(path)}, "");
        throw error;
      }
    };
  `)}`;

test("device mints started together on a new project all succeed after its database refuses one", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "forge-serve-mints-"));
  const refused = join(dir, "refused");
  const preload = recordRefusedWalSwitch(refused);
  const serve = async (...args: string[]) => {
    const out = await spawnCapture(
      "node",
      [
        ...["--import", preload, forgeBin, "serve"],
        ...[...args, "--data-dir", join(dir, "data")],
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          HOME: join(dir, "home"),
          FORGE_DEVICE_ROOT: join(dir, "device"),
          FORGE_DEVICE_ID: "laptop",
          FORGE_SESSION: "mints",
          FORGE_DAEMON: "0",
          FORGE_NO_BROWSER: "1",
        },
        timeout: 30_000,
      },
    );
    const reply = JSON.parse(out.stdout) as ResultEnvelope;
    return reply.ok ? "OK" : `${reply.error.code}: ${reply.error.message}`;
  };
  const errors: unknown[] = [];
  try {
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, ".forge"));
    writeFileSync(
      join(dir, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: { serve: { source: { builtin: "forge/serve" } } },
      }),
    );
    writeFileSync(
      join(dir, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: PROJECT_ID })}\n`,
    );
    expect(await serve("init")).toBe("OK");
    expect(await serve("register", "--project", "proj")).toBe("OK");
    const holder = makeDatabase(join(dir, "data", "proj.sqlite"));
    try {
      holder.exec("PRAGMA busy_timeout=5000");
      holder.exec("BEGIN IMMEDIATE");
      let running = true;
      const mints = Promise.all(
        ["a", "b", "c", "d"].map((session) =>
          serve(
            ...["device", "mint", "--project", "proj", "--device", "laptop"],
            ...["--session", session, "--ttl-ms", "600000"],
          ),
        ),
      ).finally(() => (running = false));
      while (running && !existsSync(refused)) await Bun.sleep(5);
      holder.exec("COMMIT");
      expect(await mints).toEqual(["OK", "OK", "OK", "OK"]);
      expect(existsSync(refused)).toBeTrue();
    } finally {
      holder.close();
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    cleanupAttribution(dir, () =>
      rmSync(dir, { recursive: true, force: true }),
    );
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, "test and cleanup failed");
}, 120_000);
