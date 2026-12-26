import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import {
  privateEntry,
  privateFileGuard,
} from "../../src/adapters/store-sqlite/private-files.ts";
import { guardFixture } from "../cloud/v3-project.fixture.ts";

test("remote admin keeps both credentials out of success, refusal and recovery output", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-admin-"));
  const guard =
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles())
      : undefined;
  guard?.directory(cwd, true);
  const admin = crypto.randomUUID();
  writeFileSync(join(cwd, "admin"), admin, { mode: 0o600 });
  const cloud = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  let fault = "";
  let deny = false,
    redirect = false,
    race = false;
  const calls: string[] = [],
    secrets: string[] = [admin];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (req.headers.get("authorization") !== "Bearer " + admin)
        return new Response(null, { status: 401 });
      if (redirect)
        return Response.redirect(new URL(req.url).origin + "/unexpected");
      if (deny)
        return Response.json(
          {
            ok: false,
            error: { code: "AUTH_FORBIDDEN", message: secrets.join(" ") },
          },
          { status: 403 },
        );
      if (path.endsWith("/revoke") && fault) {
        if (fault === "stall") await Bun.sleep(9000);
        return Response.json({ ok: true, value: {} });
      }
      const res = await cloud.fetch(req);
      if (path.endsWith("/devices") && res.ok) {
        const data = (await res.clone().json()) as { value: { token: string } };
        secrets.push(data.value.token);
        if (fault === "lost") return new Response(secrets.join(" "));
        if (race) writeFileSync(join(cwd, fault || "race"), "untouched");
      }
      return res;
    },
  });
  async function run(command: string, ...flags: string[]) {
    const child = Bun.spawn(
      [
        "node",
        resolve(import.meta.dirname, "../../dist/bin/forge.js"),
        "remote",
        command,
        server.url.origin,
        "--project",
        "a",
        "--admin-token-file",
        "admin",
        "--json",
        ...flags,
      ],
      {
        cwd,
        env: { ...process.env, FORGE_DAEMON: "0" },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(secrets.some((s) => (out + err).includes(s))).toBe(false);
    return { code, ...JSON.parse(out) };
  }
  try {
    const provision = (out: string) =>
      run(
        "provision",
        "--device",
        "laptop",
        "--session",
        "session1",
        "--agent",
        "agent1",
        "--harness",
        "cli",
        "--ttl-ms",
        "60000",
        "--out",
        out,
      );

    const issued = await provision("device");
    expect(issued).toMatchObject({ code: 0, ok: true });
    const { id, path } = issued.result;
    expect(Object.keys(issued.result).sort()).toEqual([
      "expiresAt",
      "id",
      "path",
    ]);
    expect(privateEntry(path, false)).toBe(true);
    guard?.file(path);
    expect(readFileSync(path, "utf8").trim() === secrets[1]).toBe(true);
    expect((await provision("device")).code).not.toBe(0);
    expect(calls).toEqual(["/p/a/devices"]);
    expect(await run("revoke", "--id", id)).toMatchObject({
      code: 0,
      result: { released: [] },
    });
    deny = true;
    const refused = await provision("other");
    expect(refused.error.message).not.toContain("may have been created");
    for (const result of [refused, await run("revoke", "--id", id)])
      expect(result.code).not.toBe(0);
    expect(calls.slice(2)).toEqual(["/p/a/devices", "/p/a/revoke"]);
    deny = false;
    redirect = true;
    expect((await run("revoke", "--id", id)).code).not.toBe(0);
    expect(calls.at(-1)).toBe("/p/a/revoke");
    redirect = false;
    race = true;
    const failed = await provision("race");
    expect(failed.error.message).toContain(secrets[2]!.slice(4, 20));
    expect(calls.slice(-2)).toEqual(["/p/a/devices", "/p/a/revoke"]);
    expect(readFileSync(join(cwd, "race"), "utf8") === "untouched").toBe(true);
    expect(failed.error.message).toContain("It was revoked.");
    expect((await run("revoke", "--id", id)).code).toBe(0);
    fault = "lost";
    const lost = await provision(fault);
    fault = "empty";
    const direct = await run("revoke", "--id", id);
    const empty = await provision(fault);
    const emptyId = secrets.at(-1)!.slice(4, 20);
    fault = "stall";
    const start = Date.now();
    const stalled = await provision(fault);
    expect({
      bounded: Date.now() - start < 8000,
      stalled: stalled.error.message,
      direct: direct.code !== 0,
      empty: empty.error.message,
      lost: lost.error.message,
    }).toEqual({
      bounded: true,
      stalled: expect.stringContaining(secrets.at(-1)!.slice(4, 20)),
      direct: true,
      empty: expect.stringMatching(new RegExp(emptyId + ".*Revoke it by id")),
      lost: expect.stringMatching(
        /may have been created.*device.*remote revoke/,
      ),
    });
  } finally {
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60000);
