import { createHash } from "node:crypto";
import { listenBoardHttp } from "../../../dist/src/adapters/board-http/index.js";

const pending = [];
process.on("message", () => {
  for (const resolve of pending.splice(0)) resolve();
  setImmediate(() => process.send?.("released"));
});

const url = await listenBoardHttp(
  0,
  (request) => {
    if (request.path === "/wait") {
      process.send?.("waiting");
      request.signal.addEventListener(
        "abort",
        () => process.send?.("aborted"),
        { once: true },
      );
      return new Promise((resolve) =>
        pending.push(() =>
          resolve({
            status: 200,
            body: {
              toJSON() {
                process.send?.("serialized");
                return {};
              },
            },
          }),
        ),
      );
    }
    process.send?.("dispatched");
    return {
      status: 200,
      body: {
        target: request.target,
        origin: request.origin,
        headers: request.headers && Object.fromEntries(request.headers),
        digest:
          request.body &&
          createHash("sha256").update(request.body).digest("hex"),
      },
    };
  },
  process.argv[2] === "allowlist" ? { hosts: ["board.test"] } : undefined,
);
process.send?.(url);
