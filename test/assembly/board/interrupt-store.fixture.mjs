import { once } from "node:events";
import { Server } from "node:http";

let socket;
const emit = Server.prototype.emit;
Server.prototype.emit = function (name, ...args) {
  if (name === "request" && args[0].method === "POST")
    socket ??= args[0].socket;
  return Reflect.apply(emit, this, [name, ...args]);
};

Object.defineProperty(globalThis, "interruptBoardStoreOpen", {
  configurable: true,
  async value() {
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
  },
});
