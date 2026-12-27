import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";
import { reportFixture } from "../blocks/report/fixtures.ts";
import { ok } from "../blocks/report/probes.ts";

test("laws check reports retryable contention without losing an admitted external enforcer or writing", async () => {
  using f = reportFixture("laws-check");
  const folder = join(f.root, "hello");
  cpSync(new URL("../../examples/hello-block", import.meta.url), folder, {
    recursive: true,
  });
  const manifest = join(folder, "forge.block.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifest, "utf8")),
      enforces: { merge: "/gate" },
    }),
  );
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        hello: {
          source: { path: "./hello" },
          config: { gate: { reviewers: ["owner"] } },
        },
      },
      laws: {
        review: {
          says: "Require owner review",
          at: "merge",
          requires: {
            "/blocks/hello/config/gate/reviewers": { contains: "owner" },
          },
        },
      },
    }),
  );
  await f.withAssembly(async ({ call }) => {
    const { digest } = ok(await call("block.check", { path: "./hello" }));
    expect(ok(await call("block.admit", { digest }))).toMatchObject({
      admitted: true,
    });
  });
  const check = (): unknown => {
    const result = spawnSync(
      "node",
      [
        resolve(import.meta.dirname, "../../dist/bin/forge.js"),
        "laws",
        "check",
      ],
      {
        cwd: f.root,
        env: {
          ...process.env,
          HOME: f.home,
          USERPROFILE: f.home,
          FORGE_HOME: join(f.home, ".forge"),
          FORGE_DEVICE_ROOT: f.device,
        },
        encoding: "utf8",
        timeout: 12000,
      },
    );
    expect(result.error).toBeUndefined();
    return JSON.parse(result.stdout);
  };
  expect(check()).toMatchObject({
    ok: true,
    result: { summary: { enforced: 1 } },
  });
  const snapshot = () =>
    [f.device, f.root, f.home].map((dir) =>
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => {
          const file = join(dir, name);
          const stat = statSync(file);
          return [
            name,
            stat.mtimeMs,
            stat.isFile() ? readFileSync(file) : null,
          ];
        }),
    );
  const lock = await openAuthorityLock(f.device, { scope: "device-trust" });
  const before = snapshot();
  try {
    const release = lock.enter(() => {});
    try {
      const blocked = check();
      expect(blocked).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", retry: "safe" },
      });
      expect(blocked).not.toHaveProperty("result");
    } finally {
      release();
    }
  } finally {
    lock.close();
  }
  expect(snapshot()).toEqual(before);
}, 30_000);
