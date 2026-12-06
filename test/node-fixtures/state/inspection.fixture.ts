import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ForgeFailure } from "../../../src/contract/failure.ts";

type Connect = Awaited<
  ReturnType<
    typeof import("../../../src/adapters/store-sqlite/index.ts").loadBinding
  >
>;
type Api = Pick<typeof import("../../../src/assembly/state.ts"), "LocalState"> &
  Pick<
    typeof import("../../../src/assembly/levels.ts"),
    "verifyProjectOwner"
  > & {
    connect: Connect;
    privateDirectory(path: string): void | Promise<void>;
  };

const ownId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const foreignId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const actor = { kind: "human", id: "fixture" } as const;
const digest = (path: string) => hash("sha256", readFileSync(path));
const ns = "io.example/demo";
const payloads = Array.from({ length: 64 }, (_, i) =>
  String(i).padStart(2000, "0"),
);
const rollbackJournalMagic = Buffer.from("d9d505f920a163d7", "hex");

export type Recovery = "journal" | "wal";

export async function withRecoveryStore(
  api: Api,
  recovery: Recovery,
  own: boolean,
  use: (target: string, checkout: string) => Promise<void>,
  nested = false,
) {
  const checkout = mkdtempSync(join(tmpdir(), "forge-inspection-test-"));
  const source = join(checkout, "source.db");
  const target = join(
    checkout,
    nested ? "nested/.forge" : ".forge",
    "state.sqlite",
  );
  try {
    mkdirSync(join(checkout, ".forge"));
    if (nested) mkdirSync(dirname(target), { recursive: true });
    await api.privateDirectory(dirname(target));
    writeFileSync(
      join(checkout, ".forge/project.json"),
      JSON.stringify({ schema: 1, id: ownId }),
    );
    const seed = new api.LocalState(source);
    try {
      const owner = await seed.open(true);
      assert.ok(owner);
      owner.put(
        "forge/core-project",
        "identity",
        { id: "0123456789abcdef", projectId: own ? ownId : foreignId },
        actor,
        { expectRevision: 0 },
      );
      owner.putMany(
        ns,
        payloads.map((value, i) => ({
          key: String(i),
          value,
          expectRevision: 0,
        })),
        actor,
      );
    } finally {
      await seed.close();
    }
    const writer = api.connect(source, false);
    try {
      if (recovery === "wal") {
        writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
        writer.exec(
          "UPDATE state_records SET body=json_set(body, '$.value', 'committed') WHERE namespace='io.example/demo' AND key='0'",
        );
      } else {
        const before = digest(source);
        writer.exec(
          "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=1; PRAGMA cache_spill=1; BEGIN;",
        );
        const update = writer.prepare(
          "UPDATE state_records SET body=json_set(body, '$.value', printf('%08000d', rowid)) WHERE namespace=? AND key=?",
        );
        try {
          for (const i of payloads.keys()) update.run(ns, String(i));
        } finally {
          update.finalize?.();
        }
        assert.notEqual(
          digest(source),
          before,
          "Uncommitted updates must spill into the database",
        );
        assert.deepEqual(
          readFileSync(`${source}-journal`).subarray(
            0,
            rollbackJournalMagic.length,
          ),
          rollbackJournalMagic,
          "The rollback journal must have a hot header before copying",
        );
      }
      assert.ok(readFileSync(`${source}-${recovery}`).length > 0);
      copyFileSync(source, target);
      copyFileSync(`${source}-${recovery}`, `${target}-${recovery}`);
      if (recovery === "journal") writer.exec("ROLLBACK");
    } finally {
      writer.close();
    }
    await use(target, checkout);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

export async function assertUnchanged(
  target: string,
  recovery: Recovery,
  refuse: () => Promise<void>,
) {
  const sidecar = `${target}-${recovery}`;
  const before = [digest(target), digest(sidecar)];
  assert.equal(existsSync(`${target}-shm`), false);
  await refuse();
  assert.equal(digest(target), before[0], "refusal changed database bytes");
  assert.equal(digest(sidecar), before[1], "refusal changed sidecar bytes");
  assert.equal(existsSync(`${target}-shm`), false);
}

export async function inspectRecoveryStore(
  api: Api,
  recovery: Recovery,
  own: boolean,
) {
  await withRecoveryStore(api, recovery, own, async (target, checkout) => {
    const state = new api.LocalState(
      target,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (owner) => api.verifyProjectOwner(owner, checkout),
    );
    try {
      if (!own) {
        await assertUnchanged(target, recovery, () =>
          assert.rejects(
            state.open(true),
            (error: unknown) =>
              (error as ForgeFailure).error?.code === "PROJECT_ID_CONFLICT",
          ),
        );
        return;
      }
      const owner = await state.open(true);
      assert.ok(owner);
      const expected =
        recovery === "wal" ? ["committed", ...payloads.slice(1)] : payloads;
      assert.deepEqual(
        owner
          .list(ns)
          .map(({ value }) => value)
          .sort(),
        [...expected].sort(),
      );
      owner.put(ns, "write", { ok: true }, actor, {
        expectRevision: 0,
      });
    } finally {
      await state.close();
    }
    assert.equal(existsSync(`${target}-${recovery}`), false);
    const reader = api.connect(target, true);
    const statement = reader.prepare("PRAGMA journal_mode");
    try {
      assert.deepEqual(
        { ...(statement.get() as object) },
        { journal_mode: "delete" },
      );
    } finally {
      statement.finalize?.();
      reader.close();
    }
  });
}
