import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { devices } from "./mesh-devices.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { pairingFiles } from "../../src/assembly/mesh-pair.ts";
import { privateLanIPv4 } from "../../src/assembly/mesh-lan.ts";
import { pickFreePort } from "../../src/assembly/remote-connect.ts";

for (const mode of ["saved", "busy", "denied", "warning"]) {
  test(
    "LAN listen handles " + mode + " port",
    async () => {
      const fleet = devices();
      const { root, env } = fleet.device("desk");
      const address = Object.values(networkInterfaces())
        .flat()
        .find((e) => e && !e.internal && privateLanIPv4(e.address))?.address;
      expect(address).toBeDefined();
      const server = createServer();
      try {
        await meshIdentity(root).acquire();
        const peer = await meshIdentity(join(fleet.folder, "peer")).acquire();
        writeMeshNodeConfig(root, {
          v: 1,
          nodeId: "desk",
          enabled: true,
          role: "hub",
          transports: { lan: { enabled: true } },
          peers: [
            {
              nodeId: "peer",
              role: "worker",
              publicKeyPem: peer.publicKeyPem(),
            },
          ],
        });
        let port: number;
        if (mode === "busy") {
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          port = (server.address() as AddressInfo).port;
        } else port = await pickFreePort();
        if (mode === "warning") mkdirSync(join(root, "mesh", "listener-port"));
        else pairingFiles(root).write("listener-port", String(port));
        const input = {
          on: ["lan"],
          address,
          ...(mode === "warning" || mode === "denied" ? { port } : {}),
        };
        const result = spawnSync(
          "node",
          [
            "--input-type=module",
            "-e",
            `
 import {foreground} from "./src/assembly/mesh-commands.ts";
 import {Server} from "node:net";
 if(${mode === "denied"}) Server.prototype.listen=function(){
 queueMicrotask(()=>this.emit("error",Object.assign(Error("denied"),{code:"EACCES",syscall:"listen"})));
 return this;
 };
 const stop=new AbortController();
 const write=process.stderr.write.bind(process.stderr);
 process.stderr.write=(s)=>{if(s.startsWith("Listening on ")) setImmediate(()=>stop.abort());return write(s)};
 await foreground.get("mesh.listen")({op:"mesh.listen",context:{actor:"me",device:"desk"},input:${JSON.stringify(input)}},{declaration:{context:"device"},inputSchema:{type:"object"}},{deviceRoot:process.env.FORGE_DEVICE_ROOT},stop.signal);
 `,
          ],
          { env, encoding: "utf8", timeout: 15000 },
        );
        if (mode === "busy" || mode === "denied") {
          expect(result.stderr).toContain(
            "Port " +
              port +
              " on 127.0.0.1 is already in use or blocked. Choose another --port.",
          );
          expect(result.status).not.toBe(0);
        } else {
          expect(result.stderr).toContain(" port " + port + " for:");
          expect(result.status).toBe(0);
          if (mode === "warning")
            expect(
              result.stderr.match(/Could not save the listener port/g),
            ).toHaveLength(1);
        }
      } finally {
        server.close();
        fleet.remove();
      }
    },
    30000,
  );
}
