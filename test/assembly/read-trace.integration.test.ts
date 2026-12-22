import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { localContext } from "#built-assembly";
import { done } from "../blocks/memory/lib.ts";
import { request as buildRequest } from "../contract/lib/fixtures.ts";
import { human, STORE, using } from "./existing-store.fixture.ts";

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

test("a diverging replay retries uncached and returns the fresh result", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "diverge", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
    const grant = done(
      await r.assembly.catalog.invoke(
        buildRequest(
          "issue.claim",
          { id },
          localContext(r.assembly, human, "s1"),
        ),
      ),
    ) as { generation: number };
    done(
      await r.assembly.catalog.invoke(
        buildRequest(
          "issue.invite",
          { id, session: "s1" },
          {
            ...localContext(r.assembly, human, "s1"),
            leaseGeneration: grant.generation,
          },
        ),
      ),
    );
    const before = { ...readTraceDiagnostics };
    const diverged = await r.call("issue.show", { id });
    const change = delta(before);
    expect(diverged.ok).toBe(true);
    const result = done(diverged) as { mode?: string };
    expect(result.mode).toBe("collaborative");
    expect(change.fills).toBe(1);
    expect(change.drops).toBe(1);
    expect(change.hits).toBe(0);
    const replayed = done(await r.call("issue.show", { id }));
    expect(JSON.stringify(result)).toBe(JSON.stringify(replayed));
  });
}, 30_000);

test("an aborted show leaves the store writable and later shows fresh", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "abort", kind: "task" }),
    ) as { id: string };
    done(await r.call("issue.show", { id }));
    done(await r.call("issue.show", { id }));
    const controller = new AbortController();
    controller.abort();
    expect(
      (
        await r.assembly.catalog.invoke(
          r.request("issue.show", { id }),
          controller.signal,
        )
      ).ok,
    ).toBe(false);
    done(await r.call("issue.create", { title: "after", kind: "task" }));
    const shown = done(await r.call("issue.show", { id })) as {
      title: string;
    };
    expect(shown.title).toBe("abort");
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
