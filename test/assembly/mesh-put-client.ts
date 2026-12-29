import { connectTrusted } from "../../src/assembly/mesh-commands.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { putFile } from "../../src/assembly/mesh-put.ts";
import { writePrivateTextAtomic } from "../../src/adapters/fs/durable-io.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";

const [root, desk, local, remote, fault] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
let pieces = 0;
const connect: DeviceConnection = (device, signal, use) =>
  connectTrusted(root)(device, signal, (channel) =>
    use({
      async exchange(request, cancel) {
        if (++pieces === 2 && fault === "corrupt")
          request[request.length - 1] = 99;
        const reply = await channel.exchange(request, cancel);
        if (pieces === 2) {
          if (fault === "interrupt") process.exit(0);
          if (fault === "drop") throw new Error("lost acknowledgement");
          if (fault === "grow")
            writePrivateTextAtomic(local, "x".repeat(280000));
          if (fault === "change") writePrivateTextAtomic(local, "changed");
          if (fault === "off")
            writeMeshNodeConfig(desk, {
              ...readMeshNodeConfig(desk),
              files: false,
            });
          if (fault === "untrust")
            writeMeshNodeConfig(desk, {
              ...readMeshNodeConfig(desk),
              peers: [],
            });
        }
        return reply;
      },
    }),
  );
try {
  await putFile(
    connect,
    AbortSignal.timeout(15000),
    { name: "desk", local, remote, replace: true },
    async () => {},
  );
  console.log("sent");
} catch (error) {
  if (pieces < 2) throw error;
  console.log(error instanceof Error ? error.message : "failed");
}
