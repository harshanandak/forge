import { AsyncLocalStorage } from "node:async_hooks";
import { Server, ServerResponse } from "node:http";
import { registerHooks } from "node:module";

const mark = (step) =>
  process.stderr.write(
    `BOARD_TIMING ${Math.round(performance.now())} ${step}\n`,
  );

const requestTag = (request) => {
  const id = request?.headers["x-board-trace"];
  return typeof id === "string" && /^[1-9]\d{0,14}$/.test(id)
    ? ` request ${id}`
    : "";
};

const trace = new AsyncLocalStorage();
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    const tag = requestTag(args[0]);
    mark(`server received ${args[0].method}${tag}`);
    args[0].socket.once("close", () => mark("server socket closed"));
    let ordinal = 0;
    const context = { tag, next: () => ++ordinal, phase: "other" };
    return trace.run(tag ? context : undefined, () =>
      Reflect.apply(emit, this, [event, ...args]),
    );
  }
  return Reflect.apply(emit, this, [event, ...args]);
};

const writeHead = ServerResponse.prototype.writeHead;
ServerResponse.prototype.writeHead = function (status, ...args) {
  mark(`response headers ${status}${requestTag(this.req)}`);
  return Reflect.apply(writeHead, this, [status, ...args]);
};

globalThis.boardTiming = mark;
globalThis.boardTrace = trace;
const snippets = {
  "/core/state/index.js": `
    for (const [method, phase] of Object.entries({
      scanReadableValues: "registry-scan",
      listRange: "registry-read",
      get: "registry-read",
      put: "registration",
    })) {
      const original = StateOwner.prototype[method];
      StateOwner.prototype[method] = function (...args) {
        const context = globalThis.boardTrace.getStore();
        const run = () => Reflect.apply(original, this, args);
        if (!context || args[0] !== "forge/core-projects") return run();
        return globalThis.boardTrace.run({ ...context, phase }, run);
      };
    }`,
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
    const timed = (step, run, tag = "") => {
      globalThis.boardTiming(step + " start" + tag);
      let outcome = " end";
      try { return run(); }
      catch (error) {
        if (tag) outcome = " failed";
        throw error;
      }
      finally { globalThis.boardTiming(step + outcome + tag); }
    };
    const devices = new WeakMap();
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
          ? timed(label + " commit", () => execute(sql), devices.get(db))
          : execute(sql);
        };
        if (device) {
          devices.set(db, "");
          const close = db.close.bind(db);
          db.close = () => timed("device close", close);
        }
        return db;
      };
    };
    const originalTransaction = transactionWithGeneration;
    transactionWithGeneration = (db, ...args) => {
      const run = () => originalTransaction(db, ...args);
      if (!devices.has(db)) return run();
      const context = globalThis.boardTrace.getStore();
      const tag = context
        ? " tx " + context.next() + " phase " + context.phase + context.tag
        : "";
      devices.set(db, tag);
      try { return timed("device transaction", run, tag); }
      finally { devices.set(db, ""); }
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
      try {
        const result = await originalDevice(...args);
        if (!args[1] && result?.ok && globalThis.interruptBoardStoreOpen) {
          const interrupt = globalThis.interruptBoardStoreOpen;
          delete globalThis.interruptBoardStoreOpen;
          await interrupt();
        }
        return result;
      }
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
