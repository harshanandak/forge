import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { ResultEnvelope } from "../../src/generated/types.ts";
import { sandbox } from "../assembly/cloud-fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { freePort } from "./support.ts";

const forge = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const { createAssembly, localContext } = (await import(
  new URL("../../dist/src/assembly/index.js", import.meta.url).href
)) as typeof import("../../src/assembly/index.ts");

const preload = (interrupt: boolean) =>
  "data:text/javascript," +
  encodeURIComponent(`
  import { Server, ServerResponse } from "node:http";
  import { writeSync } from "node:fs";
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (...args) {
    this.once("listening", () => writeSync(1, "home-ready\\n"));
    return listen.apply(this, args);
  };
  const end = ServerResponse.prototype.end;
  ServerResponse.prototype.end = function (body, ...args) {
    if (${interrupt} && this.statusCode === 200 && this.req.url === "/p/proj/command" &&
        typeof body === "string" && JSON.parse(body).result?.title === "interrupted") {
      writeSync(1, "home-committed\\n");
      process.kill(process.pid, "SIGKILL");
      return this;
    }
    return end.call(this, body, ...args);
  };
`);

function project(...blocks: string[]) {
  const s = sandbox();
  writeFileSync(
    join(s.root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: Object.fromEntries(
        blocks.map((block) => [
          block,
          { source: { builtin: "forge/" + block } },
        ]),
      ),
    }),
  );
  return s;
}

function environment(s: ReturnType<typeof sandbox>, device: string) {
  return {
    PATH: process.env.PATH ?? "",
    PATHEXT: process.env.PATHEXT ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? "",
    TMP: process.env.TMP ?? "",
    HOME: s.home,
    USERPROFILE: s.home,
    FORGE_HOME: join(s.home, ".forge"),
    FORGE_DEVICE_ROOT: s.deviceRoot,
    FORGE_DEVICE_ID: device,
    FORGE_SESSION: device,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
}

function result<T = Record<string, unknown>>(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(reply.op + " refused: " + reply.error.code);
  return reply.result as T;
}

type Item = {
  id: string;
  title: string;
  status: string;
  lease?: {
    generation: number;
    expiresAt: string;
    holder: { session: { device: string } };
  };
};
type Grant = { generation: number; expiresAt: string };

async function device(
  name: string,
  origin: string,
  admin: (...args: string[]) => Promise<ResultEnvelope>,
  cleanup: Array<() => void | Promise<void>>,
) {
  const s = project("work", "cloud");
  cleanup.push(() => s.close());
  const minted = result<{ token: string }>(
    await admin(
      "device",
      "mint",
      "--project",
      "proj",
      "--device",
      name,
      "--session",
      name,
      "--ttl-ms",
      "3600000",
    ),
  );
  const connected = await spawnCapture(
    "node",
    [forge, "remote", "connect", origin, "--project", "proj", "--token-stdin"],
    {
      cwd: s.root,
      env: environment(s, name),
      input: minted.token,
      timeout: 30000,
    },
  );
  expect(connected.status).toBe(0);
  let frozen: number | undefined;
  const assembly = await createAssembly({
    root: s.root,
    deviceRoot: s.deviceRoot,
    providers: {
      env: environment(s, name),
      cloudLogin: { now: () => frozen ?? Date.now() },
    },
  });
  cleanup.push(() => assembly.close());
  const invoke = (
    verb: string,
    input: object,
    generation?: number,
    cacheReplies = false,
    requestId: string = randomUUID(),
  ) =>
    assembly.catalog.invoke(
      {
        schemaVersion: "forge.invocation/1",
        requestId,
        op: "issue." + verb,
        input,
        caller: "agent",
        context: {
          ...localContext(assembly, { kind: "agent", id: name }, name),
          ...(generation === undefined ? {} : { leaseGeneration: generation }),
        },
      },
      undefined,
      { cacheReplies },
    );
  return {
    name,
    invoke,
    freeze: () => {
      frozen = Date.now();
    },
    create: async (title: string) =>
      result<Item>(await invoke("create", { title })),
    show: async (id: string) => result<Item>(await invoke("show", { id })),
    claim: async (id: string) =>
      result<Grant>(await invoke("claim", { id, ttlSeconds: 600 })),
    list: async () =>
      result<{ items: Item[]; truncated: boolean }>(await invoke("list", {})),
  };
}
type Device = Awaited<ReturnType<typeof device>>;
async function home(
  run: (h: {
    a: Device;
    b: Device;
    start: () => Promise<void>;
    backup: () => Promise<void>;
    restore: () => Promise<void>;
    crashed: () => Promise<void>;
  }) => Promise<void>,
  interrupt = false,
) {
  const host = project("serve");
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const options = { cwd: host.root, env: environment(host, "host") };
  let data = join(host.dir, "data");
  const snapshot = join(host.dir, "snapshot");
  async function admin(...args: string[]) {
    const out = await spawnCapture(
      "node",
      [forge, "serve", ...args, "--data-dir", data, "--json"],
      { ...options, timeout: 30000 },
    );
    if (out.status !== 0) throw new Error("serve " + args[0] + " failed");
    return JSON.parse(out.stdout) as ResultEnvelope;
  }
  const cleanup: Array<() => void | Promise<void>> = [];
  let stop = () => Promise.resolve();
  let crashed: () => Promise<void> = () => {
    throw new Error("no server");
  };
  async function start(interrupt = false) {
    const child = spawn(
      "node",
      [
        "--import",
        preload(interrupt),
        forge,
        "serve",
        "start",
        "--data-dir",
        data,
        "--port",
        String(port),
      ],
      { ...options, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const closed = once(child, "close");
    stop = async () => {
      child.kill("SIGKILL");
      await closed;
    };
    let output = "";
    const ready = new Promise<void>((resolveReady) =>
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("home-ready")) resolveReady();
      }),
    );
    crashed = async () => {
      await closed;
      expect(output.includes("home-committed")).toBe(true);
    };
    await Promise.race([
      ready,
      closed.then(() => {
        throw new Error("serve exited before listening");
      }),
    ]);
  }
  try {
    await admin("init");
    await admin("register", "--project", "proj");
    await start(interrupt);
    const a = await device("laptop", origin, admin, cleanup),
      b = await device("desktop", origin, admin, cleanup);
    await run({
      a,
      b,
      start,
      crashed: () => crashed(),
      backup: async () => {
        await stop();
        await admin("backup", "--out", snapshot);
      },
      restore: async () => {
        await stop();
        data = join(host.dir, "restored");
        await admin("restore", "--from", snapshot);
        await start();
      },
    });
  } finally {
    await stop();
    for (const close of cleanup.reverse()) await close();
    host.close();
  }
}

test("two devices race for twenty separate issues and exactly one holds each lease", async () => {
  await home(async ({ a, b }) => {
    for (let round = 0; round < 20; round++) {
      const { id } = await a.create("race " + round);
      const replies = await Promise.all(
        [a, b].map((d) => d.invoke("claim", { id, ttlSeconds: 600 })),
      );
      expect(replies.map((r) => (r.ok ? "won" : r.error.code)).sort()).toEqual([
        "LEASE_HELD",
        "won",
      ]);
      const winner = replies[0]?.ok ? a : b;
      const loser = winner === a ? b : a;
      const { lease } = await a.show(id);
      expect(lease?.holder.session.device).toBe(winner.name);
      result(await winner.invoke("release", { id }, lease?.generation));
      const grant = await loser.claim(id);
      result(await loser.invoke("release", { id }, grant.generation));
    }
  });
}, 120000);

test("two devices can hold sixteen live claims and reuse a slot after the seventeenth is refused", async () => {
  await home(async ({ a, b }) => {
    const held = [];
    for (let index = 0; index < 16; index++) {
      const owner = index % 2 === 0 ? a : b;
      const { id } = await owner.create("held " + index);
      held.push({ id, owner, grant: await owner.claim(id) });
    }
    const { id } = await a.create("seventeenth");
    const refused = await b.invoke("claim", { id, ttlSeconds: 600 });
    expect(refused.ok ? "won" : refused.error.code).toBe(
      "STORAGE_LIMIT_EXCEEDED",
    );
    expect((await a.show(id)).lease).toBeUndefined();
    for (const claim of held) {
      expect((await a.show(claim.id)).lease).toMatchObject({
        generation: claim.grant.generation,
        expiresAt: claim.grant.expiresAt,
        holder: { session: { device: claim.owner.name } },
      });
    }
    const first = held[0];
    if (!first) throw new Error("missing first claim");
    result(
      await first.owner.invoke(
        "release",
        { id: first.id },
        first.grant.generation,
      ),
    );
    const grant = await b.claim(id);
    expect((await a.show(id)).lease).toMatchObject({
      generation: grant.generation,
      holder: { session: { device: b.name } },
    });
  });
}, 120000);

test("SIGKILL before the create reply preserves acknowledged writes and recovers one copy", async () => {
  await home(async ({ a, b, start, crashed }) => {
    const confirmed = [
      await a.create("one"),
      await b.create("two"),
      await a.create("three"),
    ];
    const requestId = randomUUID();
    const send = () =>
      b.invoke("create", { title: "interrupted" }, undefined, false, requestId);
    const lost = await send();
    expect(lost.ok ? "unexpected success" : lost.error.code).toBe(
      "UNAVAILABLE",
    );
    await crashed();
    await start();
    const replay = await send();
    const recovered = result<Item>(replay);
    expect(replay.warnings.map((w) => w.code)).toContain("WRITE_RECOVERED");
    expect(recovered.title).toBe("interrupted");
    const page = await a.list();
    expect(page.truncated).toBe(false);
    expect(page.items).toHaveLength(4);
    for (const item of [...confirmed, recovered])
      expect(page.items).toContainEqual(item);
  }, true);
}, 120000);

test("both devices see the restored snapshot and the original claim still excludes its rival", async () => {
  await home(async ({ a, b, start, backup, restore }) => {
    const { id } = await a.create("snapshot");
    const grant = await a.claim(id);
    await backup();
    await start();
    const later = await b.create("after snapshot");
    for (const d of [a, b]) {
      d.freeze();
      expect(
        result<{ items: Item[] }>(
          await d.invoke("list", {}, undefined, true),
        ).items.map((i) => i.id),
      ).toContain(later.id);
    }
    await restore();
    for (const d of [a, b]) {
      const first = await d.invoke("list", {}, undefined, true);
      const ids = result<{ items: Item[] }>(first).items.map((i) => i.id);
      if (ids.includes(later.id))
        expect(first.warnings.map((w) => w.code)).toContain(
          "CLOUD_REPLY_CACHED",
        );
      else expect(ids).toEqual([id]);
      expect((await d.list()).items.map((i) => i.id)).toEqual([id]);
      expect((await d.show(id)).lease).toMatchObject({
        generation: grant.generation,
        expiresAt: grant.expiresAt,
        holder: { session: { device: a.name } },
      });
    }
    const rival = await b.invoke("claim", { id, ttlSeconds: 600 });
    expect(rival.ok ? "won" : rival.error.code).toBe("LEASE_HELD");
  });
}, 120000);

test("each device sees the other device's issue and lease changes on its next authority read", async () => {
  await home(async ({ a, b }) => {
    for (const [writer, reader] of [
      [a, b],
      [b, a],
    ] as const) {
      const { id } = await writer.create(writer.name);
      expect((await reader.show(id)).title).toBe(writer.name);
      const claim = await writer.claim(id);
      expect((await reader.show(id)).lease).toMatchObject({
        generation: claim.generation,
        expiresAt: claim.expiresAt,
      });
      result(await writer.invoke("comment", { id, body: writer.name }));
      expect(result(await reader.invoke("comments", { id }))).toMatchObject({
        records: [{ value: { body: writer.name } }],
      });
      const renewed = result<Grant>(
        await writer.invoke(
          "renew",
          { id, ttlSeconds: 1200 },
          claim.generation,
        ),
      );
      expect(renewed.expiresAt).not.toBe(claim.expiresAt);
      expect((await reader.show(id)).lease?.expiresAt).toBe(renewed.expiresAt);
      result(await writer.invoke("release", { id }, renewed.generation));
      expect((await reader.show(id)).lease).toBeUndefined();
      const next = await writer.claim(id);
      result(
        await writer.invoke(
          "close",
          { id, reason: "done", withoutReceipt: "test fixture" },
          next.generation,
        ),
      );
      expect((await reader.show(id)).status).toBe("closed");
    }
  });
}, 120000);
