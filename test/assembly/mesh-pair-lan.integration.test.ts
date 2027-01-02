import { answerDevices } from "../../src/assembly/mesh-commands.ts";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateLanIPv4 } from "../../src/assembly/mesh-lan.ts";
import { readMeshNodeConfig } from "../../src/assembly/mesh-config.ts";

test(
  "LAN pairing requires yes before a claim and saves reciprocal private routes",
  () => exercise(),
  50000,
);
for (const name of ["fresh", "named"]) {
  test(
    `lost acceptance repairs one peer for a ${name} joiner`,
    () => exercise(name),
    50000,
  );
}
test(
  "a valid but wrong code keeps identity without trust",
  () => exercise(undefined, "wrong"),
  50000,
);
for (const fault of ["loopback", "malformed"]) {
  test(
    "LAN invite refuses " + fault + " without saving identity",
    () => exercise(undefined, fault),
    50000,
  );
}
async function exercise(name?: string, fault?: string) {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find((e) => e && !e.internal && privateLanIPv4(e.address))?.address;
  if (!ip) throw Error("No private IPv4 for LAN pairing");
  let service = fault === "loopback" ? 0 : await pickFreePort();
  const dir = mkdtempSync(join(tmpdir(), "forge-pair-"));
  const stop = new AbortController();
  function side(name: string, port?: number, drop = false) {
    const root = join(dir, name);
    const child = spawn(
      "node",
      [
        "--input-type=module",
        "-e",
        `
 import {pair} from "./src/assembly/mesh-pair.ts";
 import { TLSSocket } from "node:tls";
 if (${drop}) {
   const write = TLSSocket.prototype.write;
   TLSSocket.prototype.write = function(chunk, ...rest) {
     if (Buffer.isBuffer(chunk) && chunk.subarray(4).toString().startsWith('{"status":"done"')) {
       rest.at(-1)();
       this.once("end", () => this.destroy());
       return true;
     }
     return write.call(this, chunk, ...rest);
   };
 }
 process.stdin.setRawMode=()=>process.stdin;
 await pair(process.argv[1],process.argv[2]==="pc",process.argv[2]==="pc"?Number(process.argv[4]):Number(process.argv[5])||undefined,AbortSignal.timeout(40000),process.argv[2]==="pc"?"lan":undefined,process.argv[3]);
 `,
        root,
        name,
        ip!,
        String(service),
        String(port),
      ],
      { signal: stop.signal },
    );
    let output = "";
    child.stderr.on("data", (chunk: Buffer) => {
      output += String(chunk);
    });
    const done = new Promise((resolve) => child.once("exit", resolve));
    child.on("error", () => undefined);
    async function wait(pattern: RegExp) {
      for (let i = 0; i < 500; i++) {
        const found = pattern.exec(output);
        if (found) return found[0];
        if (child.exitCode !== null) break;
        await Bun.sleep(20);
      }
      throw Error("Missing pairing prompt " + pattern.source);
    }
    return {
      root,
      done,
      wait,
      output: () => output,
      send: (s: string) => child.stdin.write(s + "\r"),
    };
  }
  try {
    const pristine = (root: string) => {
      expect(readMeshNodeConfig(root)).toMatchObject({
        role: "off",
        peers: [],
      });
      expect(readMeshNodeConfig(root).nodeId).toBeUndefined();
      expect(meshIdentity(root).read()).toBeUndefined();
    };
    async function attempt(name: string, drop = false) {
      const server = side("pc", undefined, drop);
      const invite = await server.wait(/forge-join\/3\.[\w-]+(?=\r?\n)/);
      const client = side(name, await pickFreePort());
      await client.wait(/Paste the invite line/);
      client.send(invite);
      await client.wait(/\[y\/N\]/);
      client.send("yes");
      const digits = (await client.wait(/inviting device: [A-Z2-9]{8}/)).slice(
        -8,
      );
      await server.wait(/Type the code/);
      server.send(digits);
      expect(await server.done).toBe(0);
      if (drop) client.send("\x03");
      expect((await client.done) === 0).toBe(!drop);
      return client.root;
    }
    if (name) {
      const pc = { root: join(dir, "pc") };
      if (name === "named")
        writeMeshNodeConfig(join(dir, name), {
          v: 1,
          nodeId: name,
          role: "off",
        });
      const root = await attempt(name, true);
      const [peer] = readMeshNodeConfig(pc.root).peers;
      expect(peer).toBeDefined();
      if (name === "named") expect(peer!.nodeId).toBe(name);
      expect(readMeshNodeConfig(root)).toMatchObject({
        nodeId: peer!.nodeId,
        role: "off",
        enabled: false,
        peers: [],
        transports: { lan: { enabled: false } },
      });
      expect(meshIdentity(root).read()?.publicKeyPem().trim()).toBe(
        peer!.publicKeyPem.trim(),
      );
      await attempt(name);
      const peers = readMeshNodeConfig(pc.root).peers;
      expect(peers).toHaveLength(1);
      expect(peers[0]?.nodeId).toBe(peer!.nodeId);
      expect(peers[0]?.publicKeyPem).toBe(peer!.publicKeyPem);
      expect(readMeshNodeConfig(root).peers).toHaveLength(1);
      return;
    }
    if (fault === "loopback") {
      const occupied = createServer().listen(0, "127.0.0.1");
      await once(occupied, "listening");
      try {
        service = (occupied.address() as AddressInfo).port;
        const pc = side("pc");
        await pc.wait(/already in use.*--port|forge-join\/3/);
        expect(pc.output().includes("already in use")).toBe(true);
        expect(await pc.done).not.toBe(0);
        pristine(pc.root);
      } finally {
        occupied.close();
      }
      return;
    }
    if (fault === "malformed" || fault === "wrong") {
      const pc = side("pc");
      const invite = await pc.wait(/forge-join\/3\.[\w-]+(?=\r?\n)/);
      const client = side("client", await pickFreePort());
      await client.wait(/Paste the invite line/);
      client.send(invite);
      await client.wait(/\[y\/N\]/);
      client.send("yes");
      await pc.wait(/Type the code/);
      if (fault === "wrong") {
        const code = (await client.wait(/inviting device: [A-Z2-9]{8}/)).slice(
          -8,
        );
        pc.send((code.startsWith("A") ? "B" : "A") + code.slice(1));
        expect(await pc.done).not.toBe(0);
        for (const { root } of [pc, client]) {
          expect(meshIdentity(root).read()).toBeDefined();
          expect(readMeshNodeConfig(root).peers).toEqual([]);
        }
        return;
      }
      pc.send("00000000");
      expect(await pc.done).not.toBe(0);
      pristine(pc.root);
      return;
    }
    const interrupted = side("pc");
    await interrupted.wait(/forge-join\/3\./);
    interrupted.send("\x03");
    expect(await interrupted.done).not.toBe(0);
    const pc = side("pc");
    const line = await pc.wait(/forge-join\/3\.[\w-]+(?=\r?\n)/);
    pristine(interrupted.root);
    const busy = side("busy", service);
    await busy.wait(/Paste the invite line/);
    busy.send(line);
    await busy.wait(/already in use.*--port/);
    expect(await busy.done).not.toBe(0);
    pristine(busy.root);
    const invalid = join(dir, "invalid");
    writeMeshNodeConfig(invalid, { v: 1, nodeId: "bad name", role: "hub" });
    const bad = side("invalid");
    await bad.wait(/1.*128.*letters/);
    expect(await bad.done).not.toBe(0);
    expect(readMeshNodeConfig(invalid).nodeId).toBe("bad name");
    expect(meshIdentity(invalid).read()).toBeUndefined();
    const declined = side("declined");
    await declined.wait(/Paste the invite line/);
    declined.send(line);
    await declined.wait(/\[y\/N\]/);
    declined.send("no");
    expect(await declined.done).not.toBe(0);
    expect(readMeshNodeConfig(declined.root).peers).toHaveLength(0);
    pristine(declined.root);
    const custom = await pickFreePort();
    const laptop = side("declined", custom);
    await laptop.wait(/Paste the invite line/);
    laptop.send(line);
    await laptop.wait(/\[y\/N\]/);
    expect(pc.output().includes("requests access")).toBe(false);
    laptop.send("yes");
    const code = (await laptop.wait(/inviting device: [A-Z2-9]{8}/)).slice(-8);
    await pc.wait(/Type the code/);
    pc.send(code);
    for (const device of [pc, laptop]) {
      expect(await device.done).toBe(0);
      expect(device.output().includes("listen --on lan --address " + ip)).toBe(
        true,
      );
      expect(readMeshNodeConfig(device.root).peers[0]?.lan).toEqual({
        host: ip,
        port: device === pc ? custom : service,
      });
    }
    expect(laptop.output().includes(line)).toBe(false);
    const listening = createServer().listen(custom, "127.0.0.1");
    await once(listening, "listening");
    try {
      const blocked = side("declined");
      await blocked.wait(/Paste the invite line/);
      blocked.send(line);
      await blocked.wait(/already in use.*--port|This computer:/);
      expect(blocked.output().includes("already in use")).toBe(true);
      expect(await blocked.done).not.toBe(0);
    } finally {
      listening.close();
    }
    const listener = await answerDevices(laptop.root, custom, stop.signal, () =>
      Promise.resolve([ip]),
    );
    try {
      const again = side("declined");
      await again.wait(/Paste the invite line/);
      again.send(line);
      await again.wait(new RegExp("This computer: .*:" + custom));
      await again.wait(/\[y\/N\]/);
      again.send("yes");
      await again.wait(/may already trust.*new invite/);
      expect(await again.done).not.toBe(0);
    } finally {
      await listener.close();
    }
    const cancel = side("pc");
    const original = readMeshNodeConfig(pc.root);
    await cancel.wait(/forge-join\/3\./);
    cancel.send("\x03");
    expect(await cancel.done).not.toBe(0);
    expect(readMeshNodeConfig(cancel.root)).toEqual(original);
  } finally {
    stop.abort();
    rmSync(dir, { recursive: true, force: true });
  }
}
