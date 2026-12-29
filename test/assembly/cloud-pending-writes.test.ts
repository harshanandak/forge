import { expect, test } from "bun:test";
import { confirmWrite, delivery } from "../../src/assembly/write-delivery.ts";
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
      retainUnknown: false,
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

for (const mode of ["mixed", "protected", "legacy"]) {
  test(`full journal preserves unknown issue writes under ${mode} pressure`, async () => {
    const s = sandbox();
    try {
      const files = openCloudFiles(s.home);
      const path = "pending-writes.json";
      const now = Date.now();
      const login = entry(now);
      const warnings: Warning[] = [];
      const add = (key: string, time: number, retain = true) =>
        pendingWrite(
          files,
          key,
          "actor",
          login,
          key,
          time,
          warnings,
          undefined,
          retain,
        );
      let sends = 0;
      const comment = async (time: number) => {
        await add("comment", time);
        sends++;
      };
      await comment(now);
      await add("note", now + 1, mode !== "mixed");
      const rows = JSON.parse(files.read(path)!) as Record<string, unknown>[];
      for (let i = 2; i < 128; i++)
        rows.push({ ...rows[0], key: String(i), requestId: String(i) });
      if (mode === "legacy")
        for (const row of rows) delete row["retainUnknown"];
      files.write(path, JSON.stringify(rows));
      const later = Date.parse(login.expiresAt);
      const next = await add("distinct", later);
      await expect(comment(later)).rejects.toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
      expect(sends).toBe(1);
      if (mode === "mixed") {
        expect(next?.requestId).toBe("distinct");
        expect(files.read(path)).not.toContain('"note"');
      } else {
        expect(next).toBeUndefined();
        expect(warnings[0]?.code).toBe("WRITE_RECOVERY_OFF");
        expect(files.read(path)).toBe(JSON.stringify(rows));
      }
    } finally {
      s.close();
    }
  }, 5000);
}

test("delivered write cleanup survives abort after the reply", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const now = Date.now();
    const warnings: Warning[] = [];
    const controller = new AbortController();
    const pending = await pendingWrite(
      files,
      "comment",
      "actor",
      entry(now),
      "one",
      now,
      warnings,
      controller.signal,
      true,
    );
    const waiting: (() => Promise<void>)[] = [];
    await delivery.run(waiting, () =>
      confirmWrite(pending!.clear.bind(pending)),
    );
    controller.abort();
    await waiting[0]!();
    expect(files.read("pending-writes.json")).toBe("[]");
    expect(warnings).toHaveLength(0);
  } finally {
    s.close();
  }
}, 5000);
