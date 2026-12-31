import { pickFreePort } from "../../src/assembly/remote-connect.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateLanIPv4 } from "../../src/assembly/mesh-lan.ts";
import { readMeshNodeConfig } from "../../src/assembly/mesh-config.ts";

test("LAN pairing requires yes before a claim and saves reciprocal private routes", async () => {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find((e) => e && !e.internal && privateLanIPv4(e.address))?.address;
  if (!ip) throw Error("No private IPv4 for LAN pairing");
  const service = await pickFreePort();
  const dir = mkdtempSync(join(tmpdir(), "forge-pair-"));
  const stop = new AbortController();
  function side(name: string) {
    const root = join(dir, name);
    const child = spawn(
      "node",
      [
        "--input-type=module",
        "-e",
        `
 import {pair} from "./src/assembly/mesh-pair.ts";
 process.stdin.setRawMode=()=>process.stdin;
 await pair(process.argv[1],process.argv[2]==="pc",process.argv[2]==="pc"?Number(process.argv[4]):undefined,AbortSignal.timeout(40000),process.argv[2]==="pc"?"lan":undefined,process.argv[3]);
 `,
        root,
        name,
        ip!,
        String(service),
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
    const pc = side("pc");
    const line = await pc.wait(/forge-join\/3\.[\w-]+(?=\r?\n)/);
    const declined = side("declined");
    await declined.wait(/Paste the invite line/);
    declined.send(line);
    await declined.wait(/\[y\/N\]/);
    declined.send("no");
    expect(await declined.done).not.toBe(0);
    expect(readMeshNodeConfig(declined.root).peers).toHaveLength(0);
    const laptop = side("laptop");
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
        port: device === pc ? 4820 : service,
      });
    }
    expect(laptop.output().includes(line)).toBe(false);
  } finally {
    stop.abort();
    rmSync(dir, { recursive: true, force: true });
  }
}, 50000);
