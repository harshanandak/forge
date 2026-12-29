import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { withMeshLock } from "../../src/assembly/mesh-identity.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import {
  devices,
  forge,
  key,
  node,
  pem,
  refusesConnections,
  save,
  type Device,
} from "./mesh-devices.ts";

setDefaultTimeout(60_000);
const posix = process.platform !== "win32";
let fleet: ReturnType<typeof devices>;
let desk: Device;
beforeEach(() => {
  fleet = devices();
  desk = fleet.device("desk");
});
afterEach(() => fleet.remove());
const settings = () => readFileSync(join(desk.root, "mesh-node.json"), "utf8");
async function ready() {
  await key(desk, "desk", "hub");
  const laptop = await key(fleet.device("laptop"), "laptop", "worker");
  save(desk, { nodeId: "laptop", role: "worker", publicKeyPem: pem(laptop) });
}
function gone(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow();
}

test("mesh key needs a name first and writes nothing without one", async () => {
  expect(await desk.run("mesh", "key")).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  expect(existsSync(join(desk.root, "mesh"))).toBe(false);
  expect(existsSync(join(desk.root, "mesh-node.json"))).toBe(false);
});
test("mesh key makes one key, keeps it and turns nothing on", async () => {
  const first = await desk.run(
    "mesh",
    "key",
    "--name",
    "desk",
    "--role",
    "hub",
  );
  const { key } = first.result as { key: string };
  const publicKey = Buffer.from(key, "base64")
    .subarray(-32)
    .toString("base64url");
  expect(first.result).toEqual({
    publicKey,
    mintCommand: `forge serve device mint --data-dir /srv/forge-serve --project my-project --device desk --session main --ttl-ms 604800000 --public-key ${publicKey}`,
    files: false,
    name: "desk",
    role: "hub",
    key: expect.stringMatching(
      /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/,
    ) as string,
    trustCommand: `forge mesh trust desk --role hub --key ${key}`,
  });
  expect((await desk.run("mesh", "key")).result).toEqual(first.result);
  expect(JSON.parse(settings())).toMatchObject({ enabled: false, peers: [] });
  expect(JSON.stringify(first)).not.toContain("PRIVATE");
});
test("mesh key refuses to rename a named device", async () => {
  await desk.run("mesh", "key", "--name", "desk");
  const before = settings();
  for (const change of [
    ["--name", "other"],
    ["--role", "hub"],
  ])
    expect(await desk.run("mesh", "key", ...change)).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
  expect(settings()).toBe(before);
});
test("overlapping first calls with different names give the device one name", async () => {
  const names = ["one", "two", "three"];
  const running = names.map((name) => desk.run("mesh", "key", "--name", name));
  await withMeshLock(desk.root, () => Bun.sleepSync(2500));
  const replies = await Promise.all(running);
  const won = names.filter((_, at) => replies[at]!.ok);
  expect(won).toHaveLength(1);
  expect(JSON.parse(settings())).toMatchObject({ nodeId: won[0] });
  for (const answer of replies.filter(({ ok }) => !ok))
    expect(answer).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
});
test("the default command list does not grow, and mesh help still works", async () => {
  const list = await desk.run("--help", "--json");
  expect(JSON.stringify(list)).not.toContain("mesh.");
  const help = await desk.run("mesh", "--help", "--json");
  const { operations } = help.result as { operations: { op: string }[] };
  expect(operations.map(({ op }) => op)).toContain("mesh.listen");
  expect(existsSync(desk.root) ? readdirSync(desk.root) : []).not.toContain(
    "mesh",
  );
});
test("a device that trusts nobody cannot listen", async () => {
  await key(desk, "desk", "hub");
  expect(await desk.run("mesh", "listen")).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
});
test("an agent session cannot start listening", async () => {
  await ready();
  desk.env.CLAUDECODE = "1";
  expect(await desk.run("mesh", "listen")).toMatchObject({
    ok: false,
    error: { code: "HUMAN_REQUIRED" },
  });
});
test("a port in use is named and nothing keeps running", async () => {
  const port = await pickFreePort();
  await ready();
  const listener = await desk.listen("--port", String(port));
  expect(
    await desk.run("mesh", "listen", "--port", String(port)),
  ).toMatchObject({
    error: { message: expect.stringContaining(`Port ${port}`) as string },
  });
  await listener.stop("SIGTERM");
});
test.if(posix).each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "%s closes the listener cleanly",
  async (signal) => {
    await ready();
    const listener = await desk.listen();
    const waiting = connect(listener.port, "127.0.0.1");
    waiting.on("error", () => undefined);
    await once(waiting, "connect");
    expect(await listener.stop(signal)).toMatchObject({ code: 0 });
    waiting.destroy();
    await refusesConnections(listener.port);
    gone(listener.pid);
  },
);
test.if(posix)(
  "closing the terminal stops the listener and frees its port",
  async () => {
    await ready();
    let output = "";
    const shown = Promise.withResolvers<number>();
    const child = Bun.spawn([node, forge, "mesh", "listen"], {
      cwd: fleet.folder,
      env: desk.env,
      terminal: {
        cols: 400,
        data(_, data) {
          output += Buffer.from(data).toString();
          const port = /port (\d+)/.exec(output)?.[1];
          if (port) shown.resolve(Number(port));
        },
      },
    });
    const port = await shown.promise;
    child.terminal?.close();
    await child.exited;
    await refusesConnections(port);
    gone(child.pid);
  },
);
