import { lockDirectory } from "../../src/adapters/fs/clone-files.ts";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { powerShellArgs } from "../powershell.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import {
  readMeshTools,
  writeMeshTools,
} from "../../src/assembly/mesh-config.ts";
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
    tools: { enabled: false },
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
  expect(await desk.run("mesh", "listen", "--on", "lan")).toMatchObject({
    ok: false,
    error: { code: "HUMAN_REQUIRED" },
  });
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

const tools = ["mesh", "tools"];
test("invalid server names point to the nested command", async () => {
  expect(
    await desk.run(...tools, "add", "bad!", "--program", node),
  ).toMatchObject({
    error: { message: "Invalid arguments. See forge mesh tools add --help." },
  });
});
test("off warns when a live lock holder prevents disabling saved tools", async () => {
  await key(desk, "desk", "hub");
  writeMeshTools(desk.root, { name: "desk", program: node, args: [] }, true);
  const file = join(desk.root, "mesh-tools.json");
  const before = readFileSync(file);
  const held = lockDirectory(join(desk.root, "mesh", "lock"));
  try {
    expect(await desk.run(...tools, "off")).toMatchObject({
      ok: false,
      error: {
        message: expect.stringMatching(
          /access may still be on.*retry forge mesh tools off.*lock is held/i,
        ) as string,
      },
    });
    expect(readFileSync(file)).toEqual(before);
  } finally {
    held.release();
  }
});
test("off distinguishes missing, damaged and irremovable settings", async () => {
  const file = join(desk.root, "mesh-tools.json");
  expect(await desk.run(...tools, "off")).toMatchObject({
    ok: true,
    result: { enabled: false },
    warnings: [],
  });
  expect(existsSync(file)).toBe(false);
  await Bun.write(file, "{");
  for (const args of [add, [...tools, "on"]])
    expect(await desk.run(...args)).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("mesh-tools.json") as string,
      },
    });
  expect(await desk.run(...tools, "off")).toMatchObject({
    ok: true,
    result: { enabled: false },
    warnings: [{ message: expect.stringMatching(/removed.*add/i) as string }],
  });
  expect(existsSync(file)).toBe(false);
  mkdirSync(file);
  expect(await desk.run(...tools, "off")).toMatchObject({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      message: expect.stringMatching(/access may still be on/i) as string,
    },
  });
});
test.if(process.platform === "linux" || process.platform === "win32")(
  "off handles an inaccessible enabled file",
  async () => {
    const file = join(desk.root, "mesh-tools.json");
    writeMeshTools(desk.root, { name: "desk", program: node, args: [] }, true);
    if (posix) {
      chmodSync(file, 0);
      expect(readMeshTools(desk.root)).toBeUndefined();
      expect(await desk.run(...tools, "off")).toMatchObject({
        ok: true,
        result: { enabled: false },
      });
      expect(existsSync(file)).toBe(false);
      return;
    }
    const child = spawn(
      "powershell.exe",
      powerShellArgs(
        "$f=[IO.File]::Open($env:SETTINGS,'Open','Read','None'); try { if ($f) { [Console]::WriteLine('ready'); [Console]::ReadLine() } } finally { $f.Dispose() }",
      ),
      { windowsHide: true, env: { ...process.env, SETTINGS: file } },
    );
    const exited = once(child, "exit");
    let disabled: boolean;
    try {
      await Promise.race([once(child.stdout, "data"), exited]);
      expect(child.exitCode).toBeNull();
      const outcome = await desk.run(...tools, "off");
      disabled = outcome.ok === true;
      if (disabled) expect(outcome.result).toMatchObject({ enabled: false });
      else
        expect(outcome).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: expect.stringMatching(/access may still be on/i) as string,
          },
        });
    } finally {
      child.stdin.end("\n");
      await exited;
    }
    if (disabled) {
      if (existsSync(file))
        expect(readMeshTools(desk.root)?.enabled).toBe(false);
      return;
    }
    expect(readMeshTools(desk.root)?.enabled).toBe(true);
    expect(await desk.run(...tools, "off")).toMatchObject({
      ok: true,
      result: { enabled: false },
    });
    expect(readMeshTools(desk.root)?.enabled).toBe(false);
  },
);
const add = [
  ...tools,
  "add",
  "desk",
  "--program",
  node,
  "--arg=--json",
  "--arg",
  "a\u001bb",
];
test("mesh tools rejects missing servers, bad programs and secret arguments", async () => {
  for (const args of [
    ["on"],
    ["add", "desk", "--program", "relative"],
    ["add", "desk", "--program", join(fleet.folder, "missing")],
    ["add", "desk", "--program", fleet.folder],
  ])
    expect(await desk.run(...tools, ...args)).toMatchObject({
      error: { code: "INPUT_INVALID" },
    });
  expect(
    await desk.run(...add, "--arg", 'password="examplepassword123"'),
  ).toMatchObject({
    error: { message: expect.stringMatching(/secrets/i) as string },
  });
});
test.if(posix)(
  "mesh tools requires attended approval, keeps literal arguments and lets agents revoke",
  async () => {
    desk.env.CODEX_THREAD_ID = "agent";
    expect(await desk.typed(add)).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    delete desk.env.CODEX_THREAD_ID;
    let prompt = "";
    expect(
      await desk.typed(add, "confirm", (text) => (prompt = text)),
    ).toMatchObject({ result: { enabled: false } });
    expect(prompt).toContain("desktop-commander");
    expect(await desk.run(...add)).toMatchObject({
      error: { message: expect.stringContaining("--replace") as string },
    });
    desk.env.CODEX_THREAD_ID = "agent";
    expect(await desk.typed([...tools, "on"])).toMatchObject({
      error: { code: "APPROVAL_REQUIRED" },
    });
    delete desk.env.CODEX_THREAD_ID;
    const enable = () =>
      desk.typed([...tools, "on"], "confirm", (text) => (prompt = text));
    expect(await enable()).toMatchObject({ result: { enabled: true } });
    expect(prompt).toContain("a\\u001bb");
    expect(prompt).toContain("Forge is not a sandbox");
    const file = join(desk.root, "mesh-tools.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      args: ["--json", "a\u001bb"],
    });
    expect(
      (await desk.run("mesh", "key", "--name", "desk")).result,
    ).toMatchObject({
      tools: {
        enabled: true,
        name: "desk",
        since: expect.any(String) as string,
      },
    });
    desk.env.CODEX_THREAD_ID = "agent";
    expect(await desk.run(...tools, "off")).toMatchObject({
      result: { enabled: false },
    });
    delete desk.env.CODEX_THREAD_ID;
    expect((await enable()).ok).toBe(true);
    expect(await desk.typed([...add, "--replace"])).toMatchObject({
      result: { enabled: false },
    });
    await Bun.write(file, "{");
    expect((await desk.run("mesh", "key")).result).toMatchObject({
      tools: { enabled: false },
    });
  },
);
