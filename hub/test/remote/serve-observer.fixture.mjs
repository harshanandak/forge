import assert from "node:assert/strict";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";

const createServer = http.createServer;
http.createServer = (options, listener) => {
  const server = createServer(options, listener);
  const listen = server.listen.bind(server);
  server.listen = (_port, host) => listen(0, host);
  server.once("listening", () => {
    const address = server.address();
    assert(address && typeof address !== "string");
    process.stdout.write(String(address.port) + "\n");
  });
  return server;
};
syncBuiltinESMExports();

process.stdin.once("end", () => process.emit("SIGTERM"));
process.stdin.resume();
process.stdin.unref?.();
