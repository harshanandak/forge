import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("overlapping Board requests distinguish registry reads, failed registration and unfinished commits", () => {
  const preload = new URL("./store-timing.fixture.mjs", import.meta.url);
  const source = `
    import { Server, ServerResponse } from "node:http";
    import { EventEmitter } from "node:events";
    const load = (path, code) => import("data:text/javascript," + encodeURIComponent(code) + "#" + path);
    const { loadBinding, transactionWithGeneration } = await load("/store-sqlite/index.js", \`
      export function loadBinding() {
        return () => ({
          exec() {
            if (!this.fail) return;
            globalThis.boardTiming("timeout snapshot");
            throw new Error("private failure");
          },
          close() {},
        });
      }
      export function transactionWithGeneration(db) { db.exec("COMMIT"); }
      function createSqliteStore() {}
      function openDeviceRecordStore() {}
    \`);
    const { StateOwner } = await load("/core/state/index.js", \`
      export class StateOwner {
        constructor(run) { this.run = run; }
        scanReadableValues() { this.run(); }
        get() { this.run(); }
        listRange() { this.run(); }
        put() { this.run(); }
      }
    \`);
    const db = (await loadBinding())("/private/records.sqlite", false);
    const owner = new StateOwner(() => transactionWithGeneration(db));
    const server = new Server();
    const registry = "forge/core-projects";
    const send = (id, run) => {
      server.once("request", run);
      server.emit("request", { method: "POST", headers: { "x-board-trace": id }, socket: new EventEmitter() });
    };
    send("1", async () => {
      await Promise.resolve();
      owner.get(registry, "private key");
      db.fail = true;
      try { owner.put(registry, "private key"); }
      catch (error) { if (error.message !== "private failure") throw error; }
      db.fail = false;
      owner.get("private namespace");
    });
    send("11", (req) => {
      owner.scanReadableValues(registry);
      new ServerResponse(req).writeHead(201);
    });
    await Promise.resolve();
    send("private trace", () => owner.get(registry));
  `;
  const child = spawnSync(
    "node",
    ["--import", preload.href, "--input-type=module", "--eval", source],
    { encoding: "utf8", windowsHide: true },
  );
  expect(child.status, child.stderr).toBe(0);
  const lines = child.stderr.trim().split(/\r?\n/);
  for (const line of lines)
    expect(line).toMatch(/^BOARD_TIMING \d+ [a-zA-Z0-9 -]+$/);
  const markers = lines.map((line) => line.replace(/^BOARD_TIMING \d+ /, ""));
  const transaction = (tag = "") => [
    `device transaction start${tag}`,
    `device commit start${tag}`,
    `device commit end${tag}`,
    `device transaction end${tag}`,
  ];
  expect(markers).toEqual([
    "server received POST request 1",
    "server received POST request 11",
    ...transaction(" tx 1 phase registry-scan request 11"),
    "response headers 201 request 11",
    ...transaction(" tx 1 phase registry-read request 1"),
    "device transaction start tx 2 phase registration request 1",
    "device commit start tx 2 phase registration request 1",
    "timeout snapshot",
    "device commit failed tx 2 phase registration request 1",
    "device transaction failed tx 2 phase registration request 1",
    ...transaction(" tx 3 phase other request 1"),
    "server received POST",
    ...transaction(),
  ]);
}, 10_000);
