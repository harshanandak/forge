import { createHash } from "node:crypto";
import { listenBoardHttp } from "../../../dist/src/adapters/board-http/index.js";

const url = await listenBoardHttp(
  0,
  (request) => {
    if (request.path === "/wait") {
      process.send?.("waiting");
      const reply = { status: 200, body: {} };
      if (!request.signal) return reply;
      return new Promise((resolve) => {
        request.signal.addEventListener(
          "abort",
          () => {
            process.send?.("aborted");
            resolve(reply);
          },
          { once: true },
        );
      });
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
