import { expect, test } from "bun:test";
import { openCloudFiles } from "../../src/assembly/cloud-profile.ts";
import { pendingWrite } from "../../src/assembly/cloud-pending-writes.ts";
import type { Warning } from "../../src/generated/types.ts";
import { entry, sandbox } from "./cloud-fixture.ts";

test("private pending writes survive reopening before send and ignore a late confirmation", async () => {
  const s = sandbox();
  try {
    const now = Date.now();
    const login = entry(now);
    const warnings: Warning[] = [];
    const open = (
      id: string,
      actor = "first",
      time = now,
      credential = login,
    ) =>
      pendingWrite(
        openCloudFiles(s.home),
        { text: "private note" },
        actor,
        credential,
        id,
        time,
        warnings,
      );
    const first = await open("one");
    expect(first?.requestId).toBe("one");
    const files = openCloudFiles(s.home);
    const stored = files.read("pending-writes.json")!;
    expect(stored.includes(login.token)).toBe(false);
    expect(stored).not.toContain("private note");
    const held = files.lock();
    const second = open("two");
    held.release();
    expect((await second)?.requestId).toBe("one");
    await first!.clear();
    expect((await open("three"))?.requestId).toBe("three");
    await first!.clear();
    expect((await open("four"))?.requestId).toBe("three");
    for (const retry of [
      () => open("five", "other"),
      () => open("six", "first", Date.parse(login.expiresAt)),
      () => open("seven", "first", now, { ...login, id: "other" }),
    ]) {
      await expect(retry()).rejects.toMatchObject({
        error: { retry: "reconcile_first" },
      });
      expect((await open("again"))?.recovered).toBe(false);
    }
    expect(warnings).toHaveLength(0);
  } finally {
    s.close();
  }
}, 5000);

test("a full journal replaces only the oldest expired write", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const path = "pending-writes.json";
    const now = Date.now();
    const warnings: Warning[] = [];
    const add = () =>
      pendingWrite(files, "new", "actor", entry(now), "new", now, warnings);
    const rows = Array.from({ length: 128 }, (_, i) => ({
      key: String(i),
      created: now - i,
      expires: now + 1,
    }));
    files.write(path, JSON.stringify(rows));
    expect(await add()).toBeUndefined();
    expect(warnings[0]?.code).toBe("WRITE_RECOVERY_OFF");
    rows[1]!.expires = rows[3]!.expires = now;
    files.write(path, JSON.stringify(rows));
    expect((await add())?.requestId).toBe("new");
    expect(JSON.parse(files.read(path)!)).toEqual([
      ...rows.filter((_, i) => i !== 3),
      expect.objectContaining({ requestId: "new" }),
    ]);
  } finally {
    s.close();
  }
}, 5000);

test("cleanup stops at the deadline and preserves the retry id", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const now = Date.now();
    const login = entry(now);
    const warnings: Warning[] = [];
    const controller = new AbortController();
    const add = (id: string, signal?: AbortSignal) =>
      pendingWrite(files, "note", "actor", login, id, now, warnings, signal);
    const first = await add("one", controller.signal);
    const held = files.lock();
    try {
      const clearing = first!.clear();
      controller.abort();
      await clearing;
    } finally {
      held.release();
    }
    expect(warnings[0]?.code).toBe("WRITE_RECOVERY_OFF");
    expect((await add("two"))?.requestId).toBe("one");
  } finally {
    s.close();
  }
}, 2000);

test("an exhausted device lock disables recovery without refusing the write", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const now = Date.now();
    const warnings: Warning[] = [];
    const held = files.lock();
    try {
      const result = await pendingWrite(
        files,
        "note",
        "actor",
        entry(now),
        "one",
        now,
        warnings,
      );
      expect(result).toBeUndefined();
      expect(warnings[0]?.code).toBe("WRITE_RECOVERY_OFF");
    } finally {
      held.release();
    }
  } finally {
    s.close();
  }
}, 10000);
