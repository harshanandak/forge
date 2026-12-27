import { Server, ServerResponse } from "node:http";
import { registerHooks } from "node:module";

const mark = (step) =>
  process.stderr.write(
    `BOARD_TIMING ${Math.round(performance.now())} ${step}\n`,
  );

const requestTag = (request) => {
  const id = request?.headers["x-board-trace"];
  return id === undefined ? "" : ` request ${id}`;
};

const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    mark(`server received ${args[0].method}${requestTag(args[0])}`);
    args[0].socket.once("close", () => mark("server socket closed"));
  }
  return Reflect.apply(emit, this, [event, ...args]);
};

const writeHead = ServerResponse.prototype.writeHead;
ServerResponse.prototype.writeHead = function (status, ...args) {
  mark(`response headers ${status}${requestTag(this.req)}`);
  return Reflect.apply(writeHead, this, [status, ...args]);
};

globalThis.boardTiming = mark;
const snippets = {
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
    const timed = (step, run) => {
      globalThis.boardTiming(step + " start");
      try { return run(); }
      finally { globalThis.boardTiming(step + " end"); }
    };
    const devices = new WeakSet();
    const originalBinding = loadBinding;
    loadBinding = async () => {
      const connect = await originalBinding();
      return (path, readOnly) => {
        const db = connect(path, readOnly);
        if (readOnly) return db;
        const device = path.endsWith("records.sqlite");
        const label = device ? "device" : "project";
        const execute = db.exec.bind(db);
        db.exec = (sql) => {
          if (path.endsWith("authority.lock") && sql === "BEGIN IMMEDIATE") {
            const start = Date.now();
            const phase = "project authority BEGIN ";
            globalThis.boardTiming(phase + "start " + start);
            try {
              const result = execute(sql);
              globalThis.boardTiming(phase + "acquired after " + (Date.now() - start) + " ms");
              return result;
            } catch (error) {
              const busy = error?.errcode === 5 || error?.errno === 5 || error?.code === "SQLITE_BUSY";
              globalThis.boardTiming(phase + (busy ? "busy" : "failed") + " after " + (Date.now() - start) + " ms");
              throw error;
            }
          }
          return sql === "COMMIT"
          ? timed(label + " commit", () => execute(sql))
          : execute(sql);
        };
        if (device) {
          devices.add(db);
          const close = db.close.bind(db);
          db.close = () => timed("device close", close);
        }
        return db;
      };
    };
    const originalTransaction = transactionWithGeneration;
    transactionWithGeneration = (db, ...args) => {
      const run = () => originalTransaction(db, ...args);
      return devices.has(db) ? timed("device transaction", run) : run();
    };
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
