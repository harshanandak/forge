import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { done } from "../blocks/memory/lib.ts";
import { STORE, using } from "./existing-store.fixture.ts";

const { readTraceDiagnostics } = (await import(
  new URL("../../dist/src/assembly/read-trace.js", import.meta.url).href
)) as typeof import("../../src/assembly/read-trace.ts");

const delta = (before: typeof readTraceDiagnostics) => ({
  attached: readTraceDiagnostics.attached - before.attached,
  records: readTraceDiagnostics.records - before.records,
  fills: readTraceDiagnostics.fills - before.fills,
  hits: readTraceDiagnostics.hits - before.hits,
  drops: readTraceDiagnostics.drops - before.drops,
});

test("a repeated warm issue.show replays the trace and stays byte-identical", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "trace", kind: "task" }),
    ) as { id: string };
    const before = { ...readTraceDiagnostics };
    const first = await r.call("issue.show", { id });
    const second = await r.call("issue.show", { id });
    const third = await r.call("issue.show", { id });
    expect(first.ok).toBe(true);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(third)).toBe(JSON.stringify(first));
    const moved = delta(before);
    expect(moved.attached).toBeGreaterThanOrEqual(3);
    expect(moved.records).toBeGreaterThanOrEqual(1);
    expect(moved.fills).toBeGreaterThanOrEqual(1);
    expect(moved.hits).toBeGreaterThanOrEqual(1);
  });
}, 30_000);

test("a write between shows drops the trace and serves fresh state", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "before", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.create", { title: "sibling", kind: "task" }));
    const before = { ...readTraceDiagnostics };
    const shown = done(await r.call("issue.show", { id })) as {
      title: string;
    };
    expect(shown.title).toBe("before");
    expect(readTraceDiagnostics.drops).toBe(before.drops + 1);
  });
}, 30_000);

test("the store file deletes after a warm hit", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "delete", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.show", { id }));
    rmSync(STORE(r.s));
  });
}, 30_000);
