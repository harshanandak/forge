import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { guardFixture, probe } from "../cloud/v3-project.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");

test(
  "remote hold outside a checkout shows a plain hold and requires confirmation to release it",
  async () => {
    const cloud = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
    });
    const cwd = mkdtempSync(join(tmpdir(), "forge-remote-hold-"));
    const token = crypto.randomUUID();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (
          new URL(request.url).pathname !== "/p/a/hold" ||
          request.headers.get("authorization") !== `Bearer ${token}`
        )
          return new Response(null, { status: 403 });
        return cloud.fetch(request);
      },
    });
    async function run(...flags: string[]) {
      const child = Bun.spawn(
        [
          "node",
          bin,
          "remote",
          "hold",
          server.url.origin,
          "--project",
          "a",
          "--admin-token-env",
          "HOLD_ADMIN",
          "--json",
          ...flags,
        ],
        {
          cwd,
          env: { ...process.env, FORGE_DAEMON: "0", HOLD_ADMIN: token },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stdout.includes(token) || stderr.includes(token)).toBe(false);
      return { ...JSON.parse(stdout), code };
    }
    try {
      expect((await cloud.send(probe, {})).status).toBe(200);
      expect((await cloud.send("hold", { action: "hold" })).status).toBe(200);
      expect(await run()).toMatchObject({ code: 0, result: { state: "held" } });
      expect(await run("--release")).toMatchObject({
        code: 4,
        error: { message: expect.stringContaining("--confirm-stopped") },
      });
      expect((await cloud.send("hold")).body).toMatchObject({
        value: { state: "held" },
      });
      expect(await run("--release", "--confirm-stopped")).toMatchObject({
        code: 0,
        result: { state: "free", message: "Hold released." },
      });
      expect((await cloud.send("hold")).body).toMatchObject({
        value: { state: "free" },
      });
    } finally {
      await server.stop(true);
      cloud.db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  30_000,
);
