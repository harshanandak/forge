import { expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createAssembly, localCall } from "#built-assembly";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { dispatch } from "../../src/surface/dispatch.ts";

const sqlite = (await import(
  new URL("../../dist/src/adapters/store-sqlite/index.js", import.meta.url).href
)) as typeof import("../../src/adapters/store-sqlite/index.ts");
const files = (await import(
  new URL("../../dist/src/adapters/store-sqlite/file-ops.js", import.meta.url)
    .href
)) as typeof import("../../src/adapters/store-sqlite/file-ops.ts");

test("device trust inspection admits the committed store and guards the next approval write", async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-trust-inspect-")),
  );
  const deviceRoot = join(root, "device");
  const path = join(deviceRoot, "trust.sqlite");
  const lockPath = `${path}.lock`;
  try {
    const seed = new LocalState(path);
    try {
      await seed.open(true);
    } finally {
      await seed.close();
    }
    const assembly = await createAssembly({
      root,
      deviceRoot,
      project: false,
      providers: { env: {} },
      terminal: {
        tty: () => ({ stdin: false, stderr: false }),
        confirm: () => Promise.resolve(false),
      },
    });
    try {
      await assembly.prepareTrust();
      expect(existsSync(lockPath)).toBe(false);

      const connect = await sqlite.loadBinding();
      const writer = connect(path, false);
      try {
        writer.exec("BEGIN IMMEDIATE; PRAGMA application_id=2360");
        expect(existsSync(path + "-journal")).toBe(true);
        let committed = false;
        const commit = () => {
          if (committed) return;
          writer.exec("COMMIT");
          committed = true;
        };
        const { makePrivateTempDirectory } = files;
        const copy = spyOn(
          files,
          "makePrivateTempDirectory",
        ).mockImplementation((prefix, fs) => {
          const directory = makePrivateTempDirectory(prefix, fs);
          if (basename(prefix) === ".forge-inspect-") commit();
          return directory;
        });
        const { createSqliteStore } = sqlite;
        let sections = 0;
        const open = spyOn(sqlite, "createSqliteStore").mockImplementation(
          (...args) => {
            const store = createSqliteStore(...args);
            return {
              open(options) {
                const guard = options.guard;
                if (options.path !== path || !guard) return store.open(options);
                return store.open({
                  ...options,
                  guard() {
                    commit();
                    const exit = guard();
                    try {
                      if (sections++ < 2) {
                        const peer = connect(lockPath, false);
                        try {
                          peer.exec("PRAGMA busy_timeout=0");
                          expect(() => peer.exec("BEGIN IMMEDIATE")).toThrow(
                            /locked|busy/i,
                          );
                        } finally {
                          peer.close();
                        }
                      }
                      return exit;
                    } catch (error) {
                      exit();
                      throw error;
                    }
                  },
                });
              },
            };
          },
        );
        try {
          const result = await dispatch(
            assembly.catalog,
            "owner.policy",
            { unattended: [] },
            localCall(assembly),
          );
          expect(committed).toBe(true);
          expect(result).toMatchObject({
            ok: false,
            error: { code: "APPROVAL_REQUIRED" },
          });
          const approval = result.result as { request?: { id?: unknown } };
          expect(approval?.request?.id).toBeString();
          expect(sections).toBeGreaterThanOrEqual(2);
          expect(existsSync(path + "-journal")).toBe(false);
        } finally {
          open.mockRestore();
          copy.mockRestore();
        }
      } finally {
        writer.close();
      }
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("block.check reads the committed trust verdict through the existing lock without writing", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-trust-read-")));
  const deviceRoot = join(root, "device");
  const path = join(deviceRoot, "trust.sqlite");
  const lockPath = `${path}.lock`;
  try {
    cpSync(
      new URL("../../examples/hello-block", import.meta.url),
      join(root, "hello"),
      {
        recursive: true,
      },
    );
    const seed = new LocalState(path);
    try {
      await seed.open(true);
    } finally {
      await seed.close();
    }
    const connect = await sqlite.loadBinding();
    let releaseWriter: (() => void) | undefined;
    let attempted = false;
    const load = spyOn(sqlite, "loadBinding").mockImplementation(() =>
      Promise.resolve((file, readOnly) => {
        if (file === lockPath && readOnly && releaseWriter && !attempted) {
          const probe = connect(lockPath, true);
          try {
            probe.exec("PRAGMA busy_timeout=0");
            expect(() => probe.exec("BEGIN; PRAGMA schema_version")).toThrow(
              /locked|busy/i,
            );
          } finally {
            probe.close();
          }
          attempted = true;
          releaseWriter();
        }
        return connect(file, readOnly);
      }),
    );
    try {
      const assembly = await createAssembly({
        root,
        deviceRoot,
        project: false,
        providers: { env: {} },
      });
      try {
        const check = () =>
          dispatch(
            assembly.catalog,
            "block.check",
            { path: "./hello" },
            localCall(assembly),
          );
        const before = await check();
        expect(before).toMatchObject({ ok: true, result: { admitted: false } });
        expect(existsSync(lockPath)).toBe(false);
        const { digest } = before.result as { digest: string };

        const state = new LocalState(path);
        try {
          (await state.open(true))!.put(
            "forge/core-trust",
            digest,
            { admitted: false, effects: [] },
            { kind: "human", id: "fixture" },
            { expectRevision: 0 },
          );
        } finally {
          await state.close();
        }
        const authority = await openAuthorityLock(deviceRoot, {
          scope: "device-trust",
        });
        const writer = connect(path, false);
        const exit = authority.enter(() => {});
        try {
          writer.exec("BEGIN IMMEDIATE");
          writer
            .prepare(
              "UPDATE state_records SET body=json_set(body, '$.value.admitted', json('true')) WHERE namespace=? AND key=?",
            )
            .run("forge/core-trust", digest);
          releaseWriter = () => {
            writer.exec("COMMIT");
            exit();
          };
          expect(await check()).toMatchObject({
            ok: true,
            result: { admitted: true },
          });
          expect(attempted).toBe(true);
          expect(readdirSync(deviceRoot).sort()).toEqual([
            "trust.sqlite",
            "trust.sqlite.lock",
          ]);
          expect(statSync(lockPath).size).toBe(0);
        } finally {
          writer.close();
          exit();
          authority.close();
        }
      } finally {
        await assembly.close();
      }
    } finally {
      load.mockRestore();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
