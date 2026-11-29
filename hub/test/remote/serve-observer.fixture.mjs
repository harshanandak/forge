import http from "node:http";
import { registerHooks, syncBuiltinESMExports } from "node:module";

const core = new URL("../../dist/core/index.js", import.meta.url).href;
const factory = JSON.stringify(core);
const source = `
  export * from ${factory};
  import { createHubCore as create } from ${factory};
  import { appendFileSync } from "node:fs";
  export function createHubCore(...args) {
    const core = create(...args);
    for (const name of ["hookSession", "hookMode", "hookStop", "hello", "inbox", "wait", "ask", "reply", "report", "send"]) {
      const run = core[name].bind(core);
      core[name] = (...input) => {
        appendFileSync(process.env.FORGE_HUB_TEST_LEDGER, name + "\\n");
        const result = run(...input);
        if (name === "wait" && input[1].timeoutMs === 20_000) {
          let finished = false;
          const mark = () => { finished = true; };
          void result.then(mark, mark);
          queueMicrotask(() => { if (!finished) console.log("wait parked"); });
        }
        return result;
      };
    }
    return core;
  }
`;
const wrapper = "data:text/javascript," + encodeURIComponent(source);
const chat = new URL("../../dist/chat/index.js", import.meta.url).href;
const fake = new URL("../fakes/fake-chat.ts", import.meta.url).href;
const chatWrapper =
  "data:text/javascript," +
  encodeURIComponent(`
  import { FakeChatPort } from ${JSON.stringify(fake)};
  export const createSlackChatPort = ({ config }) => new FakeChatPort(config.slack.teamId);
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url === chat) return { ...result, url: chatWrapper };
    return result.url === core && context.parentURL !== wrapper
      ? { ...result, url: wrapper }
      : result;
  },
});

const createServer = http.createServer;
http.createServer = (options, listener) => {
  const server = createServer(options, listener);
  const listen = server.listen.bind(server);
  server.listen = (_port, host) => listen(0, host);
  server.once("listening", () => console.log(server.address().port));
  return server;
};
syncBuiltinESMExports();

process.stdin.once("end", () => process.emit("SIGTERM"));
process.stdin.resume();
process.stdin.unref?.();
