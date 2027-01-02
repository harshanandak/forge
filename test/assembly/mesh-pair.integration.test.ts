import { once } from "node:events";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { privateLanIPv4 } from "../../src/assembly/mesh-lan.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  devices,
  forge,
  node,
  refusesConnections,
  type Device,
} from "./mesh-devices.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";

setDefaultTimeout(120000);
let fleet: ReturnType<typeof devices>;
let a: Device, b: Device;
const cleanup = new Set<() => void>();
beforeEach(() => {
  fleet = devices();
  a = fleet.device("a");
  b = fleet.device("b");
});
afterEach(() => {
  for (const stop of cleanup) stop();
  cleanup.clear();
  fleet.remove();
});
const attended = test.skipIf(process.platform === "win32");
function start(device: Device, ...args: string[]) {
  let output = "";
  const argv = [node, forge, ...args, "--json"];
  const child = Bun.spawn(argv, {
    cwd: fleet.folder,
    env: device.env,
    terminal: {
      cols: 4000,
      data(_, data) {
        output += Buffer.from(data).toString();
      },
    },
  });
  cleanup.add(() => {
    if (child.exitCode === null) child.kill();
    child.terminal?.close();
  });
  async function wait(pattern: RegExp) {
    for (let i = 0; i < 1500; i++) {
      const found = pattern.exec(output);
      if (found) return found[0];
      if (child.exitCode !== null && i > 30) break;
      await Bun.sleep(20);
    }
    throw new Error("Missing terminal response for " + pattern.source);
  }
  return {
    wait,
    argv,
    send: (text: string) => child.terminal?.write(text),
    done: child.exited,
    output: () => output,
  };
}
async function open() {
  const server = start(a, "mesh", "invite");
  const line = await server.wait(/forge-join\/2\.[\w-]+(?=\r?\n)/);
  const { port, secret } = JSON.parse(
    Buffer.from(line.split(".")[1]!, "base64url").toString(),
  ) as { port: number; secret: string };
  return { server, line, port, secret };
}
async function pending() {
  const invitation = await open();
  const client = start(b, "join", "--port", String(invitation.port));
  await client.wait(/Paste the invite line/);
  client.send(invitation.line + "\r");
  const code = (await client.wait(/inviting device: [A-Z2-9]{8}/)).slice(-8);
  await invitation.server.wait(/SHA-256 [a-f0-9]{64}\s+Type the code/);
  return { ...invitation, client, code };
}
function files(dir: string): string {
  return readdirSync(dir)
    .map((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory()
        ? files(path)
        : readFileSync(path, "utf8");
    })
    .join("");
}
attended(
  "one paste and one code pair two homes for status in both directions",
  async () => {
    const { server, client, line, secret, code, port } = await pending();
    const other = start(fleet.device("other"), "join");
    await other.wait(/Paste the invite line/);
    other.send(line + "\r");
    expect(await other.done).not.toBe(0);
    server.send(code + "\r");
    for (const side of [server, client]) {
      await side.wait(/Both devices trust each other/);
      expect(await side.done).toBe(0);
    }
    await refusesConnections(port);
    const logs =
      [server, client, other]
        .map((side) => side.output() + side.argv.join(" "))
        .join("")
        .replace(line, "") + files(fleet.folder);
    for (const value of [line, secret])
      expect(logs.includes(value)).toBe(false);
    for (const [local, remote, terminal] of [
      [a, b, client],
      [b, a, server],
    ] as const) {
      const config = readMeshNodeConfig(local.root);
      const peer = config.peers[0]!;
      expect(peer.lan).toEqual({
        host: "127.0.0.1",
        port: Number(/listen --port (\d+)/.exec(terminal.output())![1]),
      });
      expect((await local.run("mesh", "key")).ok).toBe(true);
      const listener = await remote.listen();
      try {
        writeMeshNodeConfig(local.root, {
          ...config,
          peers: [{ ...peer, lan: { ...peer.lan!, port: listener.port } }],
        });
        expect((await local.run("mesh", "status", peer.nodeId)).ok).toBe(true);
      } finally {
        await listener.stop();
        writeMeshNodeConfig(local.root, config);
      }
    }
    const saved = readMeshNodeConfig(a.root);
    const original = {
      ...saved.peers[0]!,
      role: "hub" as const,
      tailscale: { machine: "laptop", port: 4422 },
    };
    saved.enabled = false;
    saved.transports.lan.enabled = false;
    writeMeshNodeConfig(a.root, { ...saved, files: true, peers: [original] });
    writeMeshNodeConfig(b.root, {
      ...readMeshNodeConfig(b.root),
      enabled: false,
      role: "off",
      peers: [],
    });
    const mismatched = await open();
    const mismatchClient = start(b, "join", "--port", String(mismatched.port));
    await mismatchClient.wait(/Paste the invite line/);
    mismatchClient.send(mismatched.line + "\r");
    for (const side of [mismatched.server, mismatchClient])
      expect(await side.done).not.toBe(0);
    await refusesConnections(mismatched.port);
    expect(mismatched.server.output()).toContain(
      `${original.nodeId} is already saved as hub, not worker. Run forge mesh untrust ${original.nodeId}, then pair again.`,
    );
    expect(mismatched.server.output()).not.toContain("Type the code");
    expect(readMeshNodeConfig(a.root)).toEqual({
      ...saved,
      files: true,
      peers: [original],
    });
    expect(readMeshNodeConfig(b.root).peers).toEqual([]);
    writeMeshNodeConfig(b.root, {
      ...readMeshNodeConfig(b.root),
      enabled: false,
      role: "hub",
      peers: [],
    });
    const repair = await pending();
    expect(repair.server.output()).toContain(
      `${original.nodeId} (hub) requests access`,
    );
    repair.server.send(repair.code + "\r");
    for (const side of [repair.server, repair.client])
      expect(await side.done).toBe(0);
    await refusesConnections(repair.port);
    const repaired = readMeshNodeConfig(a.root);
    expect(repaired.enabled).toBe(false);
    expect(repaired.transports.lan.enabled).toBe(false);
    expect(repaired.files).toBe(true);
    expect(repair.server.output()).toContain(
      "Kept device access and local-network search off.",
    );
    const listenPort = Number(
      /listen --port (\d+)/.exec(repair.client.output())![1],
    );
    expect(repaired.peers).toEqual([
      { ...original, lan: { host: "127.0.0.1", port: listenPort } },
    ]);
  },
);
for (const input of ["wrong\r", "\x03", "\x04"]) {
  attended("no trust on " + JSON.stringify(input), async () => {
    const { server, client, port } = await pending();
    server.send(input);
    expect(await server.done).not.toBe(0);
    await refusesConnections(port);
    client.send("\x03");
    await client.done;
    for (const device of [a, b])
      expect(readMeshNodeConfig(device.root).peers).toEqual([]);
  });
}
attended(
  "only one invitation and Ctrl+C closes both waiting terminals",
  async () => {
    const { server, port } = await open();
    const second = start(a, "mesh", "invite");
    await second.wait(/another invite/);
    expect(await second.done).not.toBe(0);
    const client = start(b, "join");
    await client.wait(/Paste the invite line/);
    for (const side of [server, client]) {
      side.send("\x03");
      expect(await side.done).not.toBe(0);
    }
    await refusesConnections(port);
  },
);
test("join accepts both address forms with JSON help", async () => {
  for (const args of [
    ["--address", "192.168.1.20"],
    ["--address=192.168.1.20"],
  ]) {
    const result = await a.run("join", ...args, "--help", "--json");
    expect(result.ok).toBe(true);
  }
});
test("pipes and pasted arguments are refused before creating the home", async () => {
  for (const args of [
    ["join"],
    ["mesh", "invite"],
    ["join", "private-value"],
    ["join", "--address", "private-value"],
    ["join", "--address", "192.168.1.20", "private-value"],
    ["join", "--address=192.168.1.20", "private-value"],
    ["--json", "join", "private-value"],
    ["--text", "join", "private-value"],
    ["--input", "-", "join"],
    ["--input=-", "join"],
    ["--json", "mesh", "join", "private-value"],
  ]) {
    const child = Bun.spawn([node, forge, ...args], {
      cwd: fleet.folder,
      env: a.env,
      stdin:
        args.includes("-") || args.includes("--input=-")
          ? new Response("private-value")
          : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const text =
      (await new Response(child.stdout).text()) +
      (await new Response(child.stderr).text());
    expect(await child.exited).not.toBe(0);
    expect(text).not.toContain("private-value");
    if (
      args.includes("private-value") ||
      args.includes("-") ||
      args.includes("--input=-")
    )
      expect(text).toContain("paste");
    expect(existsSync(a.root)).toBe(false);
  }
});
attended("an agent with a terminal cannot pair", async () => {
  a.env.FORGE_HARNESS = "agent";
  for (const args of [["join"], ["mesh", "invite"]]) {
    expect(await start(a, ...args).done).not.toBe(0);
    expect(existsSync(a.root)).toBe(false);
  }
});

attended("an expired invitation closes without adding trust", async () => {
  const clock = `const now=Date.now, schedule=setTimeout;
 let offset=0;
 Date.now=()=>now()+offset;
 globalThis.setTimeout=(run,ms,...args)=>ms===300000?
 schedule(()=>{offset=300001;run(...args)},500):schedule(run,ms,...args);`;
  a.env.NODE_OPTIONS =
    "--import=data:text/javascript," + encodeURIComponent(clock);
  const { server, port } = await open();
  expect(await server.done).not.toBe(0);
  await refusesConnections(port);
  expect(readMeshNodeConfig(a.root).peers).toEqual([]);
});

function privateAddress() {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find((e) => e && !e.internal && privateLanIPv4(e.address))?.address;
  if (!ip) throw Error("No private IPv4 for LAN pairing");
  return ip;
}

attended(
  "LAN pairing prints a working listener command for status",
  async () => {
    const ip = privateAddress();
    const port = await pickFreePort();
    const pc = start(
      a,
      "mesh",
      "invite",
      "--on",
      "lan",
      "--address",
      ip,
      "--port",
      String(port),
    );
    const line = await pc.wait(/forge-join\/3\.[\w-]+(?=\r?\n)/);
    const laptop = start(b, "join", "--address", ip);
    await laptop.wait(/Paste the invite line/);
    laptop.send(line + "\r");
    await laptop.wait(/\[y\/N\]/);
    laptop.send("yes\r");
    const code = (await laptop.wait(/inviting device: [A-Z2-9]{8}/)).slice(-8);
    await pc.wait(/Type the code/);
    pc.send(code + "\r");
    const command = await pc.wait(
      /mesh listen --on lan --address [\d.]+ --port \d+(?=\r?\n)/,
    );
    for (const side of [pc, laptop]) expect(await side.done).toBe(0);
    expect(laptop.output().includes(line)).toBe(false);
    expect(readMeshNodeConfig(a.root).peers[0]?.lan).toEqual({
      host: ip,
      port: 4820,
    });
    const peer = readMeshNodeConfig(b.root).peers[0]!;
    expect(peer.lan).toEqual({ host: ip, port });
    expect(command).toBe(
      "mesh listen --on lan --address " + ip + " --port " + port,
    );
    const listener = start(a, ...command.split(" "));
    await listener.wait(/Listening on .* port \d+ for:/);
    expect(await b.run("mesh", "status", peer.nodeId, "--json")).toMatchObject({
      ok: true,
      result: { name: peer.nodeId, up: true },
    });
    listener.send("\x03");
    await listener.done;
  },
);

attended("a busy LAN invitation port leaves trust unchanged", async () => {
  const ip = privateAddress();
  const occupied = createServer();
  occupied.listen(0, ip);
  await once(occupied, "listening");
  try {
    const address = occupied.address();
    if (!address || typeof address === "string")
      throw Error("Missing LAN port");
    expect(
      (await a.run("mesh", "key", "--name", "pc", "--role", "worker")).ok,
    ).toBe(true);
    const before = readMeshNodeConfig(a.root);
    const pc = start(
      a,
      "mesh",
      "invite",
      "--on",
      "lan",
      "--address",
      ip,
      "--port",
      String(address.port),
    );
    await pc.wait(
      /Port already in use\. Stop your forge mesh listen or choose another --port\./,
    );
    expect(await pc.done).not.toBe(0);
    expect(readMeshNodeConfig(a.root)).toEqual(before);
  } finally {
    occupied.close();
  }
});
