import { expect, test } from "bun:test";
import {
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

const root = resolve(import.meta.dirname, "../..");
const forgeBin = join(root, "dist/bin/forge.js");
const PROJECTS = 30;
const MINTS = 4;

test("parallel mints on a new project all succeed", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "forge-mint-proof-"));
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
  const serve = async (data: string, ...args: string[]) => {
    const out = await spawnCapture(
      "node",
      [forgeBin, "serve", ...args, "--data-dir", join(dir, data)],
      {
        cwd: dir,
        env: {
          ...process.env,
          HOME: join(dir, "home"),
          FORGE_DEVICE_ROOT: join(dir, "device"),
          FORGE_DEVICE_ID: "proof",
          FORGE_SESSION: "proof",
          FORGE_DAEMON: "0",
          FORGE_NO_BROWSER: "1",
        },
        timeout: 60_000,
      },
    );
    const reply = JSON.parse(out.stdout) as ResultEnvelope;
    return {
      ok: reply.ok,
      code: reply.ok ? undefined : reply.error.code,
      stderr: out.stderr.replaceAll(root, "[repo]").replaceAll(dir, "[data]"),
    };
  };
  const failed = { new: 0, used: 0 };
  try {
    for (let index = 0; index < PROJECTS; index += 1) {
      const data = `data-${index}`;
      expect(await serve(data, "init")).toMatchObject({ ok: true });
      expect(await serve(data, "register", "--project", "proof")).toMatchObject(
        { ok: true },
      );
      for (const state of ["new", "used"] as const) {
        const mints = await Promise.all(
          Array.from({ length: MINTS }, (_, mint) =>
            serve(
              data,
              "device",
              "mint",
              ...["--project", "proof", "--device", "proof"],
              ...["--session", `${state}-${mint}`, "--ttl-ms", "600000"],
            ),
          ),
        );
        for (const mint of mints.filter(({ ok }) => !ok)) {
          failed[state] += 1;
          console.log(
            `PROOF ${data} ${state} ${String(mint.code)}\n${mint.stderr}`,
          );
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(
    `PROOF failed mints of ${PROJECTS * MINTS} each: ${JSON.stringify(failed)}`,
  );
  expect(failed).toEqual({ new: 0, used: 0 });
}, 300_000);
