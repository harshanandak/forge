import { createInterface } from "node:readline";
import { defaultCloudFetch } from "../../src/adapters/http/index.ts";
import { createNodeSyncSocketFactory } from "../../src/adapters/http/sync-socket.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";

const at = Date.now();
let drop: (() => void) | undefined;
let resume: (() => void) | undefined;
let resuming = false;
const factory = createNodeSyncSocketFactory({
  createSocket(url, bearer) {
    const options = { headers: { authorization: "Bearer " + bearer } };
    const socket = new WebSocket(url, options as unknown as string[]);
    drop = () => socket.close();
    return socket;
  },
});
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "drop") drop?.();
  if (line === "resume") {
    resuming = true;
    try {
      resume?.();
    } finally {
      resuming = false;
    }
  }
});
const result = await runCloudReplyRefresherProcess(process.env, {
  now: () => at,
  syncTimers: {
    set(callback, delayMs) {
      const timer = setTimeout(callback, resuming ? 0 : delayMs);
      return { cancel: () => clearTimeout(timer) };
    },
  },
  fetch(url, init) {
    console.log("fetch");
    return defaultCloudFetch(url, init);
  },
  socketFactory: {
    open(input) {
      return factory.open({
        ...input,
        events: {
          open: () => input.events.open(),
          frame(data) {
            if (typeof data === "string" && data.startsWith("{")) {
              const frame = JSON.parse(data) as {
                type: string;
                reply?: string;
                head: number;
                issues?: string[];
              };
              console.log(
                frame.type,
                frame.reply ?? "push",
                frame.head,
                frame.issues?.join(",") ?? "-",
              );
            }
            input.events.frame(data);
          },
          close(event) {
            console.log("close", event.code);
            if (event.code === 1005 || event.code === 1000)
              resume = () => input.events.close(event);
            else input.events.close(event);
          },
        },
      });
    },
  },
});
console.log("end", result);
