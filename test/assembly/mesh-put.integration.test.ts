import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import {
  destination,
  diskProtection,
} from "../../src/adapters/fs/durable-io.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { answerPut, putFile } from "../../src/assembly/mesh-put.ts";
import {
  devices,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "./mesh-devices.ts";

for (const fault of ["unsupported", "race", "abort", "off"]) {
  test(
    "mesh put protects the destination during " + fault,
    async () => {
      const fleet = devices();
      const { root } = fleet.device("desk");
      const publicKey = generateKeyPairSync("ed25519").publicKey;
      const peer = { nodeId: "laptop", role: "worker" as const, publicKey };
      const config = {
        v: 1,
        enabled: true,
        nodeId: "desk",
        role: "hub",
        files: true,
        peers: [
          {
            nodeId: peer.nodeId,
            role: peer.role,
            publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
          },
        ],
      };
      const controller = new AbortController();
      const local = join(fleet.folder, "source");
      const folder = join(fleet.folder, "out");
      const remote = join(folder, "target");
      const receiver = answerPut(
        root,
        (path, replace, protect, retry, warn) => {
          const output = destination(
            path,
            replace,
            protect,
            retry,
            warn,
            fault === "unsupported"
              ? () => {
                  throw Object.assign(new Error(), { code: "ENOTSUP" });
                }
              : undefined,
          );
          return {
            ...output,
            finish(check) {
              if (fault === "off")
                writeMeshNodeConfig(root, { ...config, files: false });
              return output.finish(check);
            },
          };
        },
      );
      let sent = 0;
      const connect: DeviceConnection = async (_name, signal, use) =>
        use({
          async exchange(request) {
            sent += request.length - request.indexOf(10) - 1;
            const reply = await receiver.handle(request, peer, signal);
            if (
              sent &&
              fault === "race" &&
              sent === request.length - request.indexOf(10) - 1
            )
              writeFileSync(remote, "keep");
            if (sent && fault === "abort") controller.abort();
            return reply;
          },
        });
      try {
        writeMeshNodeConfig(root, config);
        mkdirSync(folder);
        writeFileSync(local, "send");
        const replace = fault === "off" || fault === "abort";
        if (replace) writeFileSync(remote, "keep");
        const pending = putFile(connect, controller.signal, {
          name: "desk",
          local,
          remote,
          replace,
        });
        if (fault === "unsupported") {
          await expect(pending).rejects.toThrow(diskProtection);
          expect(sent).toBe(0);
          expect(readdirSync(folder)).toEqual([]);
        } else {
          await expect(pending).rejects.toThrow(
            fault === "off"
              ? "turned off"
              : fault === "race"
                ? "--replace"
                : "abort",
          );
          expect(sent).toBe(4);
          expect(readFileSync(remote, "utf8")).toBe("keep");
          expect(readdirSync(folder)).toEqual(["target"]);
        }
      } finally {
        receiver.close();
        fleet.remove();
      }
    },
    10000,
  );
}
