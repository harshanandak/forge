import { writeSync } from "node:fs";
import { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";

const exec = DatabaseSync.prototype.exec;
const meta = new WeakMap();
const labels = new Map();
const routes = new Map();
const now = () => performance.now();

const infoOf = (db) => {
  let info = meta.get(db);
  if (!info) {
    const file = String(db.prepare("PRAGMA database_list").get().file);
    info = {
      label: file.split(/[\\/]/).slice(-2).join("/") || ":memory:",
      total: db.prepare("SELECT total_changes() AS t"),
      base: 0,
      start: 0,
    };
    meta.set(db, info);
  }
  return info;
};

const bucket = (label) => {
  let row = labels.get(label);
  if (!row) {
    row = {
      begins: 0,
      beginMs: 0,
      durable: 0,
      durableMs: 0,
      durableTxnMs: 0,
      empty: 0,
      emptyMs: 0,
      emptyTxnMs: 0,
      rollback: 0,
      rollbackMs: 0,
      rollbackTxnMs: 0,
    };
    labels.set(label, row);
  }
  return row;
};

DatabaseSync.prototype.exec = function (sql) {
  if (sql === "BEGIN IMMEDIATE" || sql === "BEGIN EXCLUSIVE") {
    const info = infoOf(this);
    const row = bucket(info.label);
    const t0 = now();
    const result = Reflect.apply(exec, this, [sql]);
    const t1 = now();
    row.begins++;
    row.beginMs += t1 - t0;
    info.start = t0;
    info.base = Number(info.total.get().t);
    return result;
  }
  if (sql === "COMMIT" || sql === "ROLLBACK") {
    const info = infoOf(this);
    const row = bucket(info.label);
    const wrote = sql === "COMMIT" && Number(info.total.get().t) !== info.base;
    const t0 = now();
    const result = Reflect.apply(exec, this, [sql]);
    const t1 = now();
    if (sql === "ROLLBACK") {
      row.rollback++;
      row.rollbackMs += t1 - t0;
      row.rollbackTxnMs += t1 - info.start;
    } else if (wrote) {
      row.durable++;
      row.durableMs += t1 - t0;
      row.durableTxnMs += t1 - info.start;
    } else {
      row.empty++;
      row.emptyMs += t1 - t0;
      row.emptyTxnMs += t1 - info.start;
    }
    return result;
  }
  return Reflect.apply(exec, this, [sql]);
};

const round = (value) => Math.round(value * 10) / 10;
let requests = 0;
let requestMs = 0;
let firstAt = 0;
let firstMs = 0;

const emit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    const request = args[0];
    const response = args[1];
    const t0 = now();
    if (requests === 0) firstAt = t0;
    response.once("finish", () => {
      const ms = now() - t0;
      if (requests === 0) firstMs = ms;
      requests++;
      requestMs += ms;
      const key = `${request.method} ${String(request.url)
        .split("?")[0]
        .replace(/\/[^/]*\d[^/]*/g, "/:id")
        .slice(0, 40)}`;
      const route = routes.get(key) ?? { n: 0, ms: 0 };
      route.n++;
      route.ms += ms;
      routes.set(key, route);
      const out = {};
      for (const [label, row] of labels)
        out[label] = Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, round(value)]),
        );
      writeSync(
        2,
        `BOARD_DIAG ${JSON.stringify({
          requests,
          requestMs: round(requestMs),
          firstRequestAtMs: round(firstAt),
          firstRequestMs: round(firstMs),
          routes: Object.fromEntries(
            [...routes]
              .sort((a, b) => b[1].ms - a[1].ms)
              .slice(0, 8)
              .map(([name, value]) => [
                name,
                { n: value.n, ms: round(value.ms) },
              ]),
          ),
          labels: out,
        })}\n`,
      );
    });
  }
  return Reflect.apply(emit, this, [event, ...args]);
};
