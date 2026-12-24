import { expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as files from "../../src/adapters/store-sqlite/file-ops.ts";
import { LocalState } from "../../src/assembly/state.ts";
import type { StorePort } from "../../src/ports/store.ts";

test("failed store open releases the recovery reservation for a retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-reinit-open-"));
  const path = join(root, "state.sqlite");
  const store: StorePort = {
    open: () =>
      Promise.resolve({
        ok: false,
        unavailable: {
          kind: "unavailable",
          reason: "injected open failure",
          remedy: "retry",
        },
      }),
  };
  const state = new LocalState(path, store);
  try {
    await rejects(
      state.create(async (staged) => {
        expect(existsSync(path)).toBe(false);
        await staged.acquire(true);
      }),
      /injected open failure/,
    );
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(await state.create(() => Promise.resolve("retry succeeded"))).toBe(
      "retry succeeded",
    );
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("failed recovery never removes a competing public store", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-reinit-replaced-"));
  const path = join(root, "state.sqlite");
  const state = new LocalState(path);
  try {
    await rejects(
      state.create(() => {
        expect(existsSync(path)).toBe(false);
        writeFileSync(path, "someone else's store");
        return Promise.reject(new Error("injected recovery failure"));
      }),
      /injected recovery failure/,
    );
    expect(readFileSync(path, "utf8")).toBe("someone else's store");
    expect(readdirSync(root)).toEqual(["state.sqlite"]);
    await rejects(
      state.create(() => Promise.resolve()),
      /already exists/,
    );
    expect(readFileSync(path, "utf8")).toBe("someone else's store");
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("successful recovery publishes a fully initialized store without replacing a competing creator", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-reinit-publish-"));
  const path = join(root, "state.sqlite");
  const state = new LocalState(path);
  const actor = { kind: "human" as const, id: "test" };
  try {
    await state.create(async (staged) => {
      expect(existsSync(path)).toBe(false);
      const lease = await staged.acquire(true);
      try {
        lease.value!.put("forge/test", "ready", true, actor, {
          expectRevision: 0,
        });
        expect(existsSync(path)).toBe(false);
      } finally {
        await lease.close();
      }
    });
    const lease = await state.acquire(false);
    try {
      expect(lease.value?.get("forge/test", "ready")?.value).toBe(true);
    } finally {
      await lease.close();
    }
    expect(readdirSync(root)).toEqual(["state.sqlite"]);
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("exclusive publication preserves a store created while recovery was initializing", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-reinit-collision-"));
  const path = join(root, "state.sqlite");
  const state = new LocalState(path);
  try {
    await rejects(
      state.create(() => {
        expect(existsSync(path)).toBe(false);
        writeFileSync(path, "competing store");
        return Promise.resolve();
      }),
      /already exists/,
    );
    expect(readFileSync(path, "utf8")).toBe("competing store");
    expect(readdirSync(root)).toEqual(["state.sqlite"]);
  } finally {
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

async function withRemovalFault(
  fault: (target: string, path: string) => void,
  run: (state: LocalState, path: string, root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "forge-reinit-cleanup-"));
  const path = join(root, "state.sqlite");
  const state = new LocalState(path);
  const remove = files.removeDurable;
  const removal = spyOn(files, "removeDurable").mockImplementation(
    (target, options, fs, primary) => {
      try {
        fault(target, path);
      } catch (error) {
        if (primary instanceof Error) return;
        throw error;
      }
      remove(target, options, fs, primary);
    },
  );
  try {
    await run(state, path, root);
  } finally {
    removal.mockRestore();
    await state.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const refused = (message: string, code = "EPERM") =>
  Object.assign(new Error(message), { code });

test("a refused staged unlink takes back the published store so a retry succeeds", async () => {
  let faults = 1;
  await withRemovalFault(
    () => {
      if (faults-- > 0) throw refused("injected staged unlink failure");
    },
    async (state, path, root) => {
      await rejects(
        state.create(() => Promise.resolve()),
        /injected staged unlink failure/,
      );
      expect(readdirSync(root)).toEqual([]);
      expect(await state.create(() => Promise.resolve("retried"))).toBe(
        "retried",
      );
      expect(statSync(path).nlink).toBe(1);
      expect(readdirSync(root)).toEqual(["state.sqlite"]);
    },
  );
}, 30_000);

test("a refused folder removal after publication still returns the result", async () => {
  await withRemovalFault(
    (target) => {
      if (!target.endsWith("state.sqlite"))
        throw refused("injected folder removal failure");
    },
    async (state, path) => {
      expect(await state.create(() => Promise.resolve("created"))).toBe(
        "created",
      );
      expect(statSync(path).nlink).toBe(1);
    },
  );
}, 30_000);

test("a refused cleanup never hides the initialization error", async () => {
  await withRemovalFault(
    () => {
      throw refused("injected cleanup failure");
    },
    async (state, path) => {
      await rejects(
        state.create(() => Promise.reject(new Error("injected init failure"))),
        /injected init failure/,
      );
      expect(existsSync(path)).toBe(false);
    },
  );
}, 30_000);

test("a refused cleanup never touches a competing store", async () => {
  const targets: string[] = [];
  await withRemovalFault(
    (target) => {
      targets.push(target);
      throw refused("injected cleanup failure");
    },
    async (state, path) => {
      await rejects(
        state.create(() => {
          writeFileSync(path, "competing store");
          return Promise.resolve();
        }),
        /already exists/,
      );
      expect(readFileSync(path, "utf8")).toBe("competing store");
      expect(targets).not.toContain(path);
    },
  );
}, 30_000);

test("rollback leaves a different file that replaced the published store", async () => {
  const targets: string[] = [];
  await withRemovalFault(
    (target, path) => {
      targets.push(target);
      if (targets.length > 1) return;
      rmSync(path);
      writeFileSync(path, "replacement store");
      throw refused("injected staged unlink failure");
    },
    async (state, path) => {
      await rejects(
        state.create(() => Promise.resolve()),
        /injected staged unlink failure/,
      );
      expect(readFileSync(path, "utf8")).toBe("replacement store");
      expect(targets).not.toContain(path);
    },
  );
}, 30_000);

test("a refused rollback names both failures without paths and leaves both links in place", async () => {
  await withRemovalFault(
    (target, path) => {
      throw target === path
        ? refused(`injected rollback failure at ${target}`, "EBUSY")
        : refused(`injected unlink failure at ${target}`);
    },
    async (state, path, root) => {
      const error: unknown = await state
        .create(() => Promise.resolve())
        .catch((failure: unknown) => failure);
      const message = String(error);
      expect(message).toMatch(/\(EPERM\).*\(EBUSY\)/);
      expect(message).toContain("state.sqlite.reinit-");
      expect(message).not.toContain(root);
      expect(statSync(path).nlink).toBe(2);
      expect(readdirSync(root)).toHaveLength(2);
    },
  );
}, 30_000);

test("state acquire refuses expiry during queue admission before opening storage", async () => {
  let opens = 0;
  const state = new LocalState(import.meta.filename, {
    open() {
      opens++;
      throw Error("unexpected store open");
    },
  });
  let now = 0;
  const acquire: (
    write: boolean,
    signal: AbortSignal | undefined,
    check: () => void,
  ) => ReturnType<LocalState["acquire"]> = state.acquire.bind(state);
  const pending = acquire(false, undefined, () => {
    if (now >= 10) throw Error("deadline expired");
  });
  now = 10;
  try {
    await expect(pending).rejects.toThrow("deadline expired");
  } finally {
    expect(opens).toBe(0);
    await state.close();
  }
}, 5000);
