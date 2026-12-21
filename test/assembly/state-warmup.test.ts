import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { LocalState, warmFileSecurity } from "../../src/assembly/state.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import type { StorePort } from "../../src/ports/store.ts";

setDefaultTimeout(30_000);

test("warming file security succeeds and can run twice", () => {
  expect(warmFileSecurity()).toBe(true);
  expect(warmFileSecurity()).toBe(true);
});

test("a warmed write still opens the project store on first use", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-warm-write-"));
  const path = join(root, ".forge", "state.sqlite");
  const state = new LocalState(path);
  try {
    expect(warmFileSecurity()).toBe(true);
    const owner = await state.open(true);
    expect(owner).toBeDefined();
  } finally {
    await state.close();
  }
});

test("a retained read handle is reused, reopened after a foreign commit, and released on close", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-warm-read-retain-"));
  const path = join(root, ".forge", "state.sqlite");
  let readOpens = 0;
  let readCloses = 0;
  const store: StorePort = {
    open: async (options) => {
      const result = await sqliteStore.open(options);
      if (!result.ok || !options.readOnly) return result;
      readOpens += 1;
      return {
        ok: true,
        handle: {
          ...result.handle,
          close: async () => {
            readCloses += 1;
            await result.handle.close();
          },
        },
      };
    },
  };
  const state = new LocalState(path, store);
  (state as LocalState & { retainReads?: () => void }).retainReads?.();
  const actor = { kind: "human" as const, id: "test" };
  const read = async () => {
    const lease = await state.acquire(false);
    try {
      return lease.value?.get("forge/test", "retained")?.value;
    } finally {
      await lease.close();
    }
  };
  try {
    const initial = await state.acquire(true);
    try {
      initial.value!.put("forge/test", "retained", "before", actor, {
        expectRevision: 0,
      });
    } finally {
      await initial.close();
    }
    expect(await read()).toBe("before");
    expect(readOpens).toBe(1);
    expect(readCloses).toBe(0);
    expect(await read()).toBe("before");
    expect(readOpens).toBe(1);
    expect(readCloses).toBe(0);
    const foreignState = new LocalState(path);
    try {
      const dirDiag = (label: string) => {
        try {
          console.log(
            `DIAG ${label} forge-dir=${windowsPrivateFiles().read(join(root, ".forge"))}`,
          );
        } catch (e) {
          console.log(`DIAG ${label} forge-dir read-threw ${String(e)}`);
        }
      };
      dirDiag("before-foreign");
      const foreign = await foreignState.acquire(true).catch((e: unknown) => {
        dirDiag("after-foreign-failed");
        throw e;
      });
      try {
        foreign.value!.put("forge/test", "retained", "after", actor, {
          expectRevision: 1,
        });
      } finally {
        await foreign.close();
      }
    } finally {
      await foreignState.close();
    }
    expect(await read()).toBe("after");
    expect(readOpens).toBe(2);
    expect(readCloses).toBe(1);
    expect(await read()).toBe("after");
    expect(readOpens).toBe(2);
    await state.close();
    expect(readCloses).toBe(2);
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
