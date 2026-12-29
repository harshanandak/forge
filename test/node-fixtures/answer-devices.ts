import { readdirSync, readlinkSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { answerDevices } from "../../src/assembly/mesh-commands.ts";

const [deviceRoot = ""] = process.argv.slice(2);
const openFiles = () =>
  process.platform === "linux"
    ? readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`).startsWith(deviceRoot);
        } catch {
          return false;
        }
      }).length
    : null;
const taken = createServer().listen(0, "127.0.0.1");
await once(taken, "listening");
const { port: busy } = taken.address() as { port: number };
const { signal } = new AbortController();
const code = await answerDevices(deviceRoot, busy, signal).then(
  () => "started",
  (error: NodeJS.ErrnoException) => error.code,
);
taken.close();
const stop = new AbortController();
const listener = await answerDevices(deviceRoot, 0, stop.signal);
process.stdout.write(`${JSON.stringify({ code, port: listener.port })}\n`);
await once(process.stdin, "data");
stop.abort();
await listener.closed;
const again = await answerDevices(deviceRoot, 0, signal);
await again.close();
process.stdout.write(`${JSON.stringify({ open: openFiles() })}\n`);
process.stdin.destroy();
