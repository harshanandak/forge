import { localContext } from "#built-assembly";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { cpSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch } from "../../src/surface/dispatch.ts";
import { exitCode } from "../../src/surface/result.ts";
import { done } from "../blocks/memory/lib.ts";
import {
  fx,
  human,
  LocalState,
  rig,
  STORE,
  using,
} from "./existing-store.fixture.ts";

const TOKEN = fx.entry(Date.UTC(2026, 10, 11)).token;
const failed = (result: Awaited<ReturnType<typeof dispatch>>, code: string) => {
  expect(result).toMatchObject({ ok: false, error: { code } });
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  return exitCode(result);
};

test("writable promotion refuses a replacement project store before changing its durability or bytes", async () => {
  await using({ bind: false, creds: false, sentinel: false }, async (r) => {
    const other = await rig({
      bind: false,
      creds: false,
      sentinel: false,
    });
    writeFileSync(
      join(other.s.root, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id: fx.OTHER_PROJECT_ID }),
    );
    let assembly = r.assembly;
    let hook: ReturnType<typeof spyOn<LocalState, "acquire">> | undefined;
    try {
      const { id } = done(
        await assembly.catalog.invoke(
          r.request("issue.create", { title: "seed", kind: "task" }),
        ),
      ) as { id: string };
      done(
        await other.assembly.catalog.invoke(
          other.request("issue.create", { title: "other", kind: "task" }),
        ),
      );
      await other.assembly.close();
      const database = new Database(STORE(other.s));
      try {
        database.exec("PRAGMA journal_mode=WAL");
      } finally {
        database.close();
      }
      const replacement = readFileSync(STORE(other.s));
      await assembly.close();
      assembly = await r.open();
      const options = {
        caller: "human" as const,
        context: localContext(assembly, human),
      };
      done(await assembly.catalog.invoke(r.request("issue.show", { id })));
      const acquire = Reflect.get(LocalState.prototype, "acquire");
      let swapped = false;
      hook = spyOn(LocalState.prototype, "acquire").mockImplementation(
        async function (this: LocalState, write, signal) {
          if (write && !swapped) {
            swapped = true;
            cpSync(STORE(other.s), STORE(r.s));
          }
          return acquire.call(this, write, signal);
        },
      );
      const result = await dispatch(
        assembly.catalog,
        "issue.comment",
        { id, body: "refuse" },
        options,
      );
      expect(readFileSync(STORE(r.s))).toEqual(replacement);
      failed(result, "PROJECT_ID_CONFLICT");
    } finally {
      hook?.mockRestore();
      await assembly.close();
      await other.assembly.close();
      other.s.close();
    }
  });
}, 30_000);

test("an existing store truncated after the size check is refused and remains empty", async () => {
  await using({}, async (r) => {
    done(await r.call("issue.create", { title: "seed", kind: "task" }));
    await r.assembly.close();
    const path = STORE(r.s);
    const state = new LocalState(path);
    const exec = Reflect.get(Database.prototype, "exec");
    const hook = spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql,
    ) {
      if (sql === "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")
        truncateSync(path, 0);
      return exec.call(this, sql);
    });
    try {
      const result = await state.open(true).catch((error: unknown) => error);
      expect(readFileSync(path)).toEqual(Buffer.alloc(0));
      expect(result).toBeInstanceOf(Error);
    } finally {
      hook.mockRestore();
      await state.close();
    }
  });
}, 30_000);
