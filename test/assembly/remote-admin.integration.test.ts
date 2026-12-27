import { test, expect } from "bun:test";
import {
  linkSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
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
      if (path.endsWith("/status") && fault)
        return Response.json({
          ok: true,
          value: {
            initialized: true,
            ...(fault === "future"
              ? {
                  v3: { coveredHead: 3, activated: false },
                  selected: true,
                  future: admin,
                  token: "fct_private",
                  selectionReason: admin,
                }
              : {}),
          },
        });
      const res = await cloud.fetch(req);
      if (path.endsWith("/devices") && res.ok) {
        const data = (await res.clone().json()) as { value: { token: string } };
        secrets.push(data.value.token);
        if (fault === "missing-envelope") return Response.json({});
        if (fault === "missing-id")
          return Response.json({ ok: true, value: {} });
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
    const reply = JSON.parse(out) as {
      result: unknown;
      error: { message: string };
    };
    return { code, ...reply };
  }
  try {
    const provision = (out: string, ttl = "60000") =>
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
        ttl,
        "--out",
        out,
      );

    if (process.platform === "darwin") {
      expect((await provision("device")).error.message).toContain(
        "Linux or Windows",
      );
      expect(calls).toEqual([]);
      return;
    }
    expect(
      (
        await run(
          "provision",
          "--device",
          "laptop",
          "--ttl-ms",
          "60000",
          "--out",
          "missing-session",
        )
      ).code,
    ).not.toBe(0);
    expect((await provision("over-a-week", "604800001")).code).not.toBe(0);
    expect(calls).toEqual([]);
    linkSync(join(cwd, "admin"), join(cwd, "alias"));
    expect((await provision("linked")).code).not.toBe(0);
    expect(calls).toEqual([]);
    rmSync(join(cwd, "alias"));
    expect(await run("status")).toMatchObject({
      code: 0,
      result: { initialized: false, dump: { bytes: 0 } },
    });
    fault = "future";
    expect((await run("status")).result).toEqual({
      initialized: true,
      selected: true,
      v3: { coveredHead: 3, activated: false },
    });
    fault = "invalid";
    expect((await run("status")).code).not.toBe(0);
    deny = true;
    expect((await run("status")).code).not.toBe(0);
    deny = false;
    calls.length = 0;
    fault = "";
    const issued = await provision("device");
    expect(issued).toMatchObject({ code: 0, ok: true });
    const { id, path } = issued.result as { id: string; path: string };
    expect(Object.keys(issued.result as object).sort()).toEqual([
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
    for (fault of ["missing-envelope", "missing-id"])
      expect((await provision(fault)).error.message).toBe(lost.error.message);
    fault = "empty";
    const direct = await run("revoke", "--id", id);
    const empty = await provision(fault);
    const emptyId = secrets.at(-1)!.slice(4, 20);
    fault = "stall";
    const start = Date.now();
    const stalled = await provision(fault);
    expect(Date.now() - start).toBeLessThan(8000);
    expect(stalled.error.message).toContain(secrets.at(-1)!.slice(4, 20));
    expect(direct.code).not.toBe(0);
    expect(empty.error.message).toMatch(
      new RegExp(emptyId + ".*Revoke it by id"),
    );
    expect(lost.error.message).toMatch(
      /may have been created.*device.*remote revoke/,
    );
  } finally {
    await server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60000);
