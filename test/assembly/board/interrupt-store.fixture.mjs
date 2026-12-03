import { once } from "node:events";
import { Server } from "node:http";
import { registerHooks } from "node:module";

let socket;
const emit = Server.prototype.emit;
Server.prototype.emit = function (name, ...args) {
  if (name === "request" && args[0].method === "POST")
    socket ??= args[0].socket;
  return Reflect.apply(emit, this, [name, ...args]);
};

Object.defineProperty(globalThis, "interruptBoardStoreOpen", {
  async value() {
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
  },
});

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/state-families.js")) return loaded;
    return {
      ...loaded,
      source: `await globalThis.interruptBoardStoreOpen();\n${loaded.source}`,
    };
  },
});
