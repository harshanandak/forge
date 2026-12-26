import { localContext } from "#built-assembly";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  cpSync,
  linkSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  makePrivateTempDirectory,
  securedFileOps,
} from "../../src/adapters/store-sqlite/file-ops.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { exitCode } from "../../src/surface/result.ts";
import { open } from "../blocks/report/fixtures.ts";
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

for (const fault of [
  "interrupted publication",
  "unreadable unrelated registration",
]) {
  test(`project writes survive ${fault}`, async () => {
    await using({}, async ({ assembly, call, s }) => {
      done(await call("issue.create", { title: "Seed" }));
      await assembly.close();
      const path = join(s.deviceRoot, "records.sqlite");
      if (fault === "interrupted publication") {
        linkSync(
          path,
          join(
            makePrivateTempDirectory(
              path + ".reinit-",
              process.platform === "win32"
                ? securedFileOps(
                    privateFileGuard(windowsPrivateFiles(), {
                      requireOwner: "device",
                    }),
                  )
                : undefined,
            ),
            "state.sqlite",
          ),
        );
      } else {
        await using({}, async (other) => {
          const sibling = await open(other.s.root, s.deviceRoot, s.home, {});
          try {
            done(await sibling.call("issue.create", { title: "Other" }));
          } finally {
            await sibling.assembly.close();
          }
          const db = new Database(path);
          try {
            expect(
              db.run(
                "UPDATE state_records SET body='!' || substr(body,2) WHERE namespace='forge/core-projects' AND json_extract(body,'$.value.root')=?",
                [realpathSync.native(other.s.root)],
              ).changes,
            ).toBe(1);
          } finally {
            db.close();
          }
        });
      }
      const next = await open(s.root, s.deviceRoot, s.home, {});
      try {
        done(await next.call("issue.create", { title: "Healthy" }));
        expect(statSync(path).nlink).toBe(1);
      } finally {
        await next.assembly.close();
      }
    });
  }, 30_000);
}

test("a different store id under the same manifest leaves the database, WAL and SHM byte-identical", async () => {
  await using({}, async ({ call, s, assembly }) => {
    done(await call("issue.create", { title: "Registered" }));
    await using({}, async (other) => {
      done(await other.call("issue.create", { title: "Replacement" }));
      const source = STORE(other.s);
      const target = STORE(s);
      const files = ["", "-wal", "-shm"];
      const db = new Database(source);
      try {
        db.exec(
          "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=0",
        );
        for (const suffix of files) cpSync(source + suffix, target + suffix);
      } finally {
        db.close();
      }
      const snapshot = () =>
        files.map((suffix) => readFileSync(target + suffix));
      const before = snapshot();
      expect(await call("issue.create", { title: "Refuse" })).toMatchObject({
        ok: false,
        error: {
          code: "PROJECT_ID_CONFLICT",
          retry: "reconcile_first",
          repair:
            "Restore the registered store from backup. For an intentional replacement, move the project to an unregistered folder and run forge issue list there.",
        },
      });
      expect(snapshot()).toEqual(before);
      await assembly.close();
      const moved = join(s.dir, "moved");
      renameSync(s.root, moved);
      const next = await open(moved, s.deviceRoot, s.home, {});
      try {
        expect(
          JSON.stringify(done((await next.cli(["issue", "list"])).envelope)),
        ).toContain("Replacement");
        done(await next.call("issue.create", { title: "Continued" }));
      } finally {
        await next.assembly.close();
      }
    });
  });
}, 30_000);
