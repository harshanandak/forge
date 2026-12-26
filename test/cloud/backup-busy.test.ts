import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { fixture } from "./dump-capacity.fixture.ts";
import { actor, issueValue, owner } from "./local-import.fixture.ts";
import { durableStore } from "../../cloud/src/store.ts";
import type { Page } from "../../cloud/src/dump.ts";
import {
  acquireServeSharedLock,
  backupServeData,
} from "../../src/assembly/serve/backup.ts";
import { mkdirSync, writeFileSync } from "node:fs";

test.skipIf(!process.env.BUSY_ROOT)(
  "measure busy project backups",
  async () => {
    const root = process.env.BUSY_ROOT!;
    const env = { DUMP_MAX_ROWS: "30000", DUMP_MAX_BYTES: "67108864" };
    for (const count of [500, 5000, 12000]) {
      const f = await fixture(undefined, true, false, env);
      const db = durableStore(f.storage);
      const state = owner(db);
      db.transaction(() => {
        for (let i = 1; i <= count; i++) {
          const id = "work-" + i;
          if (i % 2 === 1)
            state.put(
              "forge/work",
              "allocation:comment:" + id + ":",
              { prefix: "comment:" + id + ":", number: 1 },
              actor,
              { expectRevision: 0 },
            );
          state.put(
            "forge/work",
            "issue:" + id,
            issueValue(id, "Synthetic " + i),
            actor,
            { expectRevision: 0 },
          );
          if (i % 2 === 1)
            state.put(
              "forge/work",
              "comment:" + id + ":1",
              { id, body: "Synthetic comment " + i },
              actor,
              { expectRevision: 0 },
            );
        }
        state.put(
          "forge/work",
          "allocation:issue:work-",
          { prefix: "issue:work-", number: count },
          actor,
          { expectRevision: 0 },
        );
      });
      const dataDir = root + "/" + count;
      mkdirSync(dataDir, { mode: 0o700 });
      writeFileSync(dataDir + "/serve-meta.sqlite", new Uint8Array(), {
        mode: 0o600,
      });
      writeFileSync(dataDir + "/a.sqlite", f.db.serialize(), { mode: 0o600 });
      const live = new Database(dataDir + "/a.sqlite");
      const lock = await acquireServeSharedLock(dataDir);
      for (const interval of [100, 1000, 10000]) {
        const tick = () =>
          live.run(
            "UPDATE state_records SET body=body WHERE key='issue:work-1'",
          );
        tick();
        const timer = setInterval(tick, interval);
        const start = performance.now();
        try {
          await backupServeData({
            dataDir,
            outDir: dataDir + "-" + interval,
            openDatabase: () => {
              throw Error("unexpected open");
            },
          });
          assert.fail();
        } catch (e) {
          clearInterval(timer);
          console.log(
            "serve",
            count,
            interval,
            performance.now() - start,
            String(e),
          );
          assert.match(String(e), /stop it before backup/);
        }
      }
      live.close();
      lock.release();
      const records =
        "SELECT * FROM state_records WHERE key NOT LIKE 'lane-control:%' ORDER BY namespace,key";
      let revision = 1;
      for (const interval of [100, 1000, 10000, 0]) {
        let writes = 0;
        const write = () => {
          state.put(
            "forge/work",
            "comment:work-1:1",
            { id: "work-1", body: "Edit " + revision },
            actor,
            { expectRevision: revision++ },
          );
          writes++;
        };
        if (interval) write();
        const start = performance.now();
        if (interval) {
          const whole = await f.send("dump");
          console.log(
            "whole",
            count,
            interval,
            Math.round(performance.now() - start),
            whole.ok
              ? Buffer.byteLength(JSON.stringify(whole.value))
              : whole.error.message,
          );
          if (whole.ok) {
            const dest = await fixture(undefined, false, false, env);
            const restored = await dest.send("restore", whole.value);
            assert.ok(restored.ok, JSON.stringify(restored.error));
            assert.deepEqual(
              dest.db.query(records).all(),
              f.db.query(records).all(),
            );
          }
          write();
        }
        const began = performance.now();
        let pages: Page[] = [];
        let restarts = 0;
        let cursor: string | null = "start";
        let error = "";
        while (cursor) {
          if (interval && performance.now() - began >= (writes - 1) * interval)
            write();
          const r = await f.send("dump?cursor=" + encodeURIComponent(cursor));
          if (!r.ok) {
            error = r.error.code + " " + r.error.message;
            if (r.error.code !== "DUMP_CHANGED" || restarts === 2) break;
            restarts++;
            cursor = "start";
            pages = [];
            continue;
          }
          pages.push(r.value);
          cursor = r.value.next;
        }
        console.log(
          "cloud",
          count,
          interval,
          Math.round(performance.now() - began),
          writes,
          restarts,
          cursor ? error : pages.length,
          cursor
            ? 0
            : pages.reduce(
                (s, p) => s + Buffer.byteLength(JSON.stringify(p)),
                0,
              ),
        );
        if (cursor) continue;
        const target = await fixture(undefined, false, false, env);
        for (const page of pages) {
          const result = await target.send("restore", page);
          assert.ok(result.ok, JSON.stringify(result.error));
        }
        assert.deepEqual(
          target.db.query(records).all(),
          f.db.query(records).all(),
        );
        console.log("matched", count, interval);
      }
    }
  },
  270000,
);

import { guardFixture, probe } from "./v3-project.fixture.ts";
import { exportV3Stream } from "../../cloud/src/v3-export.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";

test.skipIf(!process.env.BUSY_ROOT)(
  "v3 export with one write after checkpoint",
  async () => {
    const f = guardFixture({
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
    });
    assert.equal((await f.send(probe, {})).status, 200);
    const create = async (requestId: string) =>
      assert.equal(
        (
          await f.send(
            probe + "/command",
            {
              op: "issue.create",
              requestId,
              input: { title: "Synthetic" },
              context: { actor },
            },
            {
              "X-Forge-Owner": "laptop",
              "X-Forge-Owner-Expires": String(Date.now() + 7200000),
            },
          )
        ).status,
        200,
      );
    await create("first");
    for (let i = 0; i < 8; i++) {
      const reply = await f.send(probe + "/checkpoint", {});
      assert.equal(reply.status, 200);
      if (!(reply.body as { value: { more: boolean } }).value.more) break;
    }
    const attempt = () =>
      exportV3Stream(
        writableStore(f.storage),
        f.seal(),
        String(f.context.id),
        Project.admitLeaseRequest,
      );
    attempt();
    await create("second");
    assert.throws(attempt, /commits follow the covered head/);
    f.db.close();
  },
  30000,
);
