import { once } from "node:events";
import { Server } from "node:http";
import { register } from "node:module";
import { MessageChannel } from "node:worker_threads";

let socket;
const emit = Server.prototype.emit;
Server.prototype.emit = function (name, ...args) {
  if (name === "request" && args[0].method === "POST")
    socket ??= args[0].socket;
  return Reflect.apply(emit, this, [name, ...args]);
};

const { port1, port2 } = new MessageChannel();
port1.once("message", async () => {
  const closed = once(socket, "close");
  socket.destroy();
  await closed;
  port1.postMessage("closed");
  port1.close();
});
port1.unref();

const hooks = `
let port;
export function initialize(data) { port = data; }
export async function load(url, context, next) {
  if (url.endsWith("/state-families.js")) {
    const closed = new Promise(resolve => port.once("message", resolve));
    port.postMessage("loading");
    await closed;
    port.close();
  }
  return next(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`, {
  data: port2,
  transferList: [port2],
});
