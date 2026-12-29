import { pathToFileURL } from "node:url";
import { mkdirSync, readdirSync } from "node:fs";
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
import manifest from "../../src/blocks/cloud/forge.block.json" with { type: "json" };
import { guardFixture } from "../cloud/v3-project.fixture.ts";

async function remoteAdminJourney(journey: "restore" | "dump" | "device") {
  const cwd = mkdtempSync(join(tmpdir(), "forge-admin-"));
  const guard =
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles())
      : undefined;
  guard?.directory(cwd, true);
  const admin = crypto.randomUUID() + '"\\';
  writeFileSync(join(cwd, "admin"), admin, { mode: 0o600 });
  const cloud = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  let fault = "";
  let restoring = false,
    initialized = false;
  const posted: string[] = [];
  const counts = {
    state_records: 1,
    state_events: 0,
    state_leases: 0,
    state_requests: 0,
    domain_cloud_requests: 0,
    domain_cloud_command_receipts: 0,
  };
  let deny = false,
    redirect = false,
    race = false;
  const calls: string[] = [],
    secrets: string[] = [admin, "private-record"];
  const page = (n: number) => ({
    format: fault === "format" ? "bad" : "forge-cloud-dump-page/2",
    page: fault === "number" ? 5 : n,
    last: n === 2,
    next:
      n === 2
        ? null
        : fault === "cursor"
          ? admin
          : fault === "device-cursor"
            ? "fct_0123456789abcdef." + "a".repeat(43)
            : n === 1
              ? "end"
              : "a+b&c",
    ...(fault === "large" && { extra: "x".repeat(4 * 1024 * 1024) }),
    ...(fault === "echo" && { extra: admin }),
    ...(fault === "credential" && {
      extra: "fct_0123456789abcdef." + "a".repeat(43),
    }),
    tables: { state_records: [{ body: "private-record" }] },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      if (req.headers.get("authorization") !== "Bearer " + admin)
        return new Response(null, { status: 401 });
      if (fault === "deadline") return Response.json({});
      if (path === "/p/a/dump") {
        const cursor = new URL(req.url).searchParams.get("cursor");
        if (
          req.method !== "GET" ||
          !["start", "a+b&c", "end"].includes(cursor ?? "")
        )
          return new Response(null, { status: 400 });
        if (fault === "INPUT_CONFLICT" || (cursor !== "start" && fault))
          return Response.json(
            { ok: false, error: { code: fault, message: admin } },
            { status: 409 },
          );
        return Response.json({
          ok: true,
          value: page(cursor === "start" ? 0 : cursor === "end" ? 2 : 1),
        });
      }
      if (fault === "lost-status") return new Response(admin);
      if (restoring && path === "/p/a/status")
        return Response.json({
          ok: true,
          value: {
            initialized,
            ...(fault === "v3"
              ? { selected: true }
              : {
                  dump: {
                    bytes: 0,
                    rows: {
                      ...counts,
                      state_records: fault === "occupied" ? 1 : 0,
                    },
                  },
                }),
          },
        });
      if (restoring && path === "/p/a/restore" && req.method === "POST") {
        const body = await req.text();
        posted.push(body);
        const { page, last } = JSON.parse(body) as {
          page: number;
          last: boolean;
        };
        if (page === 1 && fault === "fail")
          return new Response(admin, { status: 503 });
        initialized = last;
        if (last && fault === "lost") return new Response(admin);
        return Response.json({
          ok: true,
          value: {
            page,
            done: last,
            restored: counts,
            ...(last && { stopWindow: [123, 456] }),
          },
        });
      }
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
        ...(fault === "deadline"
          ? [
              "--import",
              pathToFileURL(
                resolve(import.meta.dirname, "remote-deadline.fixture.mjs"),
              ).href,
            ]
          : []),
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
    expect(manifest.operations["cloud.remote-dump"].timeoutMs).toBe(
      12 * 24 * 60 * 60 * 1000,
    );
    const dump = (name: string) => run("dump", "--out", name);
    if (process.platform === "darwin") {
      expect((await dump("backup")).error.message).toContain(
        "Linux or Windows",
      );
      expect(readdirSync(cwd)).not.toContain("backup");
      expect(
        (
          await run(
            "provision",
            "--device",
            "laptop",
            "--session",
            "session1",
            "--ttl-ms",
            "60000",
            "--out",
            "device",
          )
        ).error.message,
      ).toContain("Linux or Windows");
      expect(calls).toEqual([]);
      return;
    }
    if (journey === "device") return await devices();
    if (journey === "dump") return await dumpRefusals();
    const folder = join(cwd, "backup");
    expect((await dump("backup")).result).toEqual({ pages: 3, path: folder });
    guard?.directory(folder);
    const files = readdirSync(folder).sort();
    expect(files).toEqual(["000000.json", "000001.json", "000002.json"]);
    files.forEach((name, n) => {
      const file = join(folder, name);
      expect(privateEntry(file, false)).toBe(true);
      guard?.file(file);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(page(n));
    });
    expect((await dump("backup")).code).not.toBe(0);
    expect(calls).toHaveLength(3);
    restoring = true;
    expect(manifest.operations["cloud.remote-restore"].timeoutMs).toBe(
      12 * 24 * 60 * 60 * 1000,
    );
    const restore = () => run("restore", "--from", "backup");
    for (const name of [".incomplete", "000004.json", "private-record"]) {
      writeFileSync(join(folder, name), "");
      expect((await restore()).code).not.toBe(0);
      rmSync(join(folder, name));
    }
    const last = join(folder, files[2]!);
    const original = readFileSync(last, "utf8");
    for (const change of [
      { page: 3 },
      { last: false },
      { format: "bad" },
      { tables: { state_records: [{ body: "x".repeat(4 * 1024 * 1024) }] } },
    ]) {
      writeFileSync(last, JSON.stringify({ ...page(2), ...change }));
      expect((await restore()).code).not.toBe(0);
    }
    writeFileSync(last, original + "\n");
    expect(calls).toHaveLength(3);
    fault = "lost-status";
    expect((await restore()).error.message).toContain(
      "No restore pages were sent",
    );
    expect(posted).toHaveLength(0);
    fault = "occupied";
    expect((await restore()).error.message).toContain("not empty");
    expect(posted).toHaveLength(0);
    fault = "v3";
    expect((await restore()).error.message).toContain("v3-backup.mjs");
    expect(posted).toHaveLength(0);
    fault = "fail";
    expect((await restore()).error.message).toContain("page 1");
    fault = "";
    expect((await restore()).result).toEqual({
      restored: { ...counts, state_records: 3 },
      stopWindow: [123, 456],
    });
    const bodies = files.map((name) =>
      readFileSync(join(folder, name), "utf8"),
    );
    expect(posted).toEqual([...bodies.slice(0, 2), ...bodies]);
    expect((await restore()).error.message).toContain("initialized");
    initialized = false;
    fault = "lost";
    expect((await restore()).error.message).toContain("page 2");
    expect((await restore()).error.message).toContain("initialized");
    expect(posted).toHaveLength(8);
    fault = "deadline";
    const config = join(cwd, ".forge");
    mkdirSync(config, { recursive: true });
    const cutOffAfterAsking = async (
      path: string,
      start: (deadlineMs: number) => ReturnType<typeof run>,
    ) => {
      const asked = calls.length;
      for (let deadlineMs = 300; deadlineMs <= 4800; deadlineMs *= 2) {
        writeFileSync(
          join(config, "config.yaml"),
          `schemaVersion: forge.config/1
blocks:
  cloud:
    source: { builtin: forge/cloud }
    enabled: true
    operationTimeouts:
      cloud.remote-dump: ${deadlineMs}
      cloud.remote-restore: ${deadlineMs}
`,
        );
        const result = await start(deadlineMs);
        expect(result.code).not.toBe(0);
        if (calls.length === asked) continue;
        expect(calls.slice(asked)).toEqual([path]);
        return result;
      }
      throw new Error(`Server never received ${path}`);
    };
    let partial = "";
    const interrupted = await cutOffAfterAsking("/p/a/dump", (deadlineMs) => {
      partial = `partial-${deadlineMs}`;
      return dump(partial);
    });
    expect(readdirSync(join(cwd, partial))).toContain(".incomplete");
    expect(interrupted.error.message).toContain("new folder");
    expect(interrupted.error.message).toContain("only read");
    const stopped = await cutOffAfterAsking("/p/a/status", restore);
    expect(stopped.error.message).toContain("page 0");
    expect(stopped.error.message).toContain(
      'operationTimeouts["cloud.remote-restore"]',
    );
    expect(stopped.error.message).toContain("Local pages are unchanged");
    rmSync(join(config, "config.yaml"));

    async function dumpRefusals() {
      for (fault of [
        "DUMP_CHANGED",
        "OTHER",
        "INPUT_CONFLICT",
        "number",
        "format",
        "large",
        "echo",
        "credential",
        "cursor",
        "device-cursor",
      ]) {
        const before = calls.length;
        const result = await dump(fault);
        expect(result.code).not.toBe(0);
        if (fault === "INPUT_CONFLICT" || fault === "DUMP_CHANGED")
          expect(result.error).toMatchObject({ code: fault });
        if (fault === "INPUT_CONFLICT")
          expect(JSON.stringify(result.error)).toContain("v3-backup.mjs");
        if (fault.endsWith("cursor")) expect(calls.length).toBe(before + 1);
        if (
          [
            "number",
            "format",
            "large",
            "echo",
            "credential",
            "cursor",
            "device-cursor",
          ].includes(fault)
        )
          expect(readdirSync(join(cwd, fault))).toEqual([".incomplete"]);
        if (fault === "OTHER")
          expect(result.error.message).toContain(
            "only read. Discard the folder marked .incomplete",
          );
        if (fault === "OTHER" || fault === "DUMP_CHANGED")
          expect(readdirSync(join(cwd, fault)).sort()).toEqual([
            ".incomplete",
            "000000.json",
          ]);
      }
    }
    async function devices() {
      secrets.pop();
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

      calls.length = 0;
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
      const refused = await provision("denied-device");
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
      expect(readFileSync(join(cwd, "race"), "utf8") === "untouched").toBe(
        true,
      );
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
    }
  } finally {
    await server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}

test(
  "remote admin keeps credentials out of dump and restore recovery output",
  () => remoteAdminJourney("restore"),
  60_000,
);
test(
  "remote admin keeps credentials out of dump refusals",
  () => remoteAdminJourney("dump"),
  60_000,
);
test(
  "remote admin keeps both credentials out of device success, refusal and recovery output",
  () => remoteAdminJourney("device"),
  60_000,
);
