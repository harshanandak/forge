import { Server, ServerResponse } from "node:http";
import { registerHooks } from "node:module";

const mark = (step) =>
  process.stderr.write(
    `BOARD_TIMING ${Math.round(performance.now())} ${step}\n`,
  );

const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    mark(`server received ${args[0].method}`);
    args[0].socket.once("close", () => mark("server socket closed"));
  }
  return Reflect.apply(emit, this, [event, ...args]);
};

const writeHead = ServerResponse.prototype.writeHead;
ServerResponse.prototype.writeHead = function (status, ...args) {
  mark(`response headers ${status}`);
  return Reflect.apply(writeHead, this, [status, ...args]);
};

globalThis.boardTiming = mark;
let lastTick = performance.now();
setInterval(() => {
  const now = performance.now();
  if (now - lastTick > 100)
    mark(`event loop gap ${Math.round(now - lastTick)}ms`);
  lastTick = now;
}, 25).unref();
const snippets = {
  "/core/state/index.js": `
    for (const name of ["initialize", "put", "putMany", "delete", "putManyRemoving", "get", "listRange"]) {
      const original = StateOwner.prototype[name];
      if (typeof original !== "function") continue;
      StateOwner.prototype[name] = function (...args) {
        globalThis.boardTiming("owner " + name + " start");
        try { return Reflect.apply(original, this, args); }
        finally { globalThis.boardTiming("owner " + name + " end"); }
      };
    }`,
  "/assembly/state.js": `
    for (const name of ["open", "acquire", "close", "unpin"]) {
      const original = LocalState.prototype[name];
      LocalState.prototype[name] = function (...args) {
        const kind = typeof args[0] === "boolean" ? (args[0] ? " write" : " read") : "";
        const label = "LocalState " + name + kind;
        globalThis.boardTiming(label + " start");
        const done = () => globalThis.boardTiming(label + " end");
        let result;
        try { result = Reflect.apply(original, this, args); }
        catch (error) { done(); throw error; }
        return Promise.resolve(result).finally(done);
      };
    }`,
  "/assembly/board/store.js": `
    const originalCreateChannel = createChannel;
    createChannel = (...args) => {
      globalThis.boardTiming("createChannel start");
      try { return originalCreateChannel(...args); }
      finally { globalThis.boardTiming("createChannel end"); }
    };`,
  "/store-sqlite/authority-lock.js": `
    const originalAuthority = openAuthorityLock;
    openAuthorityLock = async (...args) => {
      globalThis.boardTiming("authority open start");
      const [root, hooks] = args;
      const lock = await originalAuthority(root, {
        ...hooks,
        step(step) {
          globalThis.boardTiming("authority " + step);
          hooks?.step?.(step);
        },
      });
      globalThis.boardTiming("authority open end");
      const enter = lock.enter.bind(lock);
      lock.enter = (...input) => {
        try { return enter(...input); }
        finally { globalThis.boardTiming("authority enter end"); }
      };
      return lock;
    };`,
  "/store-sqlite/index.js": `
    const originalStore = createSqliteStore;
    createSqliteStore = (...args) => {
      const store = originalStore(...args);
      return {
        async open(options) {
          const device = options.path.endsWith("records.sqlite");
          const label = (device ? "device" : "project") +
            (options.readOnly ? " read" : " write");
          globalThis.boardTiming(label + " SQLite open start");
          try { return await store.open(options); }
          finally { globalThis.boardTiming(label + " SQLite open end"); }
        },
      };
    };
    const originalDevice = openDeviceRecordStore;
    openDeviceRecordStore = async (...args) => {
      globalThis.boardTiming("device records open start");
      try { return await originalDevice(...args); }
      finally { globalThis.boardTiming("device records open end"); }
    };`,
  "/state-families.js": `globalThis.boardTiming("state families evaluated");`,
};

registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const entry = Object.entries(snippets).find(([suffix]) =>
      url.endsWith(suffix),
    );
    if (!entry) return loaded;
    return { ...loaded, source: `${loaded.source}\n${entry[1]}` };
  },
});
