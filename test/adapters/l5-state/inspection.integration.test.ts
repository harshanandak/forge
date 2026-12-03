import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createAssembly, localContext } from "#built-assembly";
import { loadBinding } from "../../../src/adapters/store-sqlite/index.ts";
import { verifyProjectOwner } from "../../../src/assembly/levels.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { gitExecutable } from "../../../tools/git-executable.ts";
import { request } from "../../contract/lib/fixtures.ts";
import {
  assertUnchanged,
  inspectRecoveryStore,
  withRecoveryStore,
} from "../../node-fixtures/state/inspection.fixture.ts";

const api = { LocalState, verifyProjectOwner, connect: await loadBinding() };

for (const [label, recovery, own] of [
  [
    "a foreign store with a hot rollback journal is refused with database and journal bytes unchanged",
    "journal",
    false,
  ],
  [
    "a foreign WAL store with committed frames is refused with database and WAL bytes unchanged and no SHM created",
    "wal",
    false,
  ],
  [
    "an own store with a hot journal is admitted and recovered",
    "journal",
    true,
  ],
  ["an own WAL store is admitted and converted", "wal", true],
] as const)
  test(label, () => inspectRecoveryStore(api, recovery, own), 30_000);

test("fresh nested assembly refuses a foreign WAL store using the checkout manifest", async () => {
  await withRecoveryStore(
    api,
    "wal",
    false,
    async (path, checkout) => {
      execFileSync(gitExecutable(), ["-C", checkout, "init", "-q"], {
        windowsHide: true,
      });
      const root = join(checkout, "nested");
      const deviceRoot = join(checkout, "device");
      mkdirSync(deviceRoot);
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: { work: { source: { builtin: "forge/work" } } },
        }),
      );
      const assembly = await createAssembly({ root, deviceRoot });
      try {
        await assertUnchanged(path, "wal", async () => {
          const result = await assembly.catalog.invoke(
            request(
              "issue.create",
              {
                title: "foreign store",
                kind: "task",
              },
              localContext(assembly, { kind: "human", id: "fixture" }),
            ),
          );
          expect(result).toMatchObject({
            ok: false,
            error: { code: "PROJECT_ID_CONFLICT" },
          });
        });
      } finally {
        await assembly.close();
      }
    },
    true,
  );
}, 30_000);
