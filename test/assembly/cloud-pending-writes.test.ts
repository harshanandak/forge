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
