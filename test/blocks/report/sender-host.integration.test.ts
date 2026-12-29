import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MARKERS } from "../../../src/assembly/identity.ts";
import type { HttpPost } from "../../../src/ports/http-post.ts";
import { runReportSender } from "../../../src/assembly/report-sender.ts";
import { createReportSharingSendable } from "../../../src/assembly/report-send-request.ts";
import type { LocalState as DeviceState } from "../../../src/assembly/state.ts";
import { SHARING_NAMESPACE } from "../../../src/assembly/report-sharing.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { tracker } from "./debug-fixtures.ts";
import {
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { fingerprint, ok, summary } from "./probes.ts";
import {
  SENDER_NOW,
  readSenderState,
  seedSenderDevice,
} from "./sender/sender-packed.fixture.ts";
import type { SeedVariant } from "./sender/sender-packed.fixture.ts";
import type * as Assembly from "../../../src/assembly/index.ts";

setDefaultTimeout(30_000);
type SenderHook = NonNullable<Assembly.AssemblyOptions["reportSender"]>;
type Fixture = ReturnType<typeof reportFixture>;
type PostInput = Parameters<HttpPost["post"]>[0];
const actor = { kind: "human", id: "sender-host-fixture" } as const;
function seed(f: Fixture, variant: SeedVariant) {
  f.configure({
    work: { source: { builtin: "forge/work" } },
    memory: { source: { builtin: "forge/memory" } },
  });
  return seedSenderDevice(f.device, variant);
}
function makeFake(extra: Partial<SenderHook> = {}) {
  const fake = {
    launches: 0,
    time: 0,
    handler: undefined as
      ((d: string) => boolean | Promise<boolean>) | undefined,
  };
  const options: SenderHook = {
    supported: true,
    platform: "linux",
    monotonic: () => fake.time,
    launch: (d: string) => {
      fake.launches++;
      return fake.handler ? fake.handler(d) : true;
    },
    ...extra,
  };
  return { fake, options };
}
async function withClock(run: () => Promise<void>, start = SENDER_NOW) {
  const spy = spyOn(Date, "now").mockReturnValue(start);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
}
async function toggleOff(device: string) {
  await withDeviceReportState(device, async (state) => {
    const owner = (await state.open(true))!;
    const policy = owner.get(SHARING_NAMESPACE, "policy");
    const value = { ...(policy?.value as object), enabled: false };
    owner.putMany(
      SHARING_NAMESPACE,
      [{ key: "policy", expectRevision: policy?.revision ?? 0, value }],
      actor,
    );
  });
}
function ackPost(calls: PostInput[]): HttpPost {
  return {
    post: (input) => {
      calls.push(input);
      return Promise.resolve({
        kind: "acknowledged",
        day: input.day,
        digest: input.digest,
      });
    },
  };
}
const simulateChild = (device: string, post: HttpPost, now = SENDER_NOW) =>
  runReportSender(device, { now, env: {}, post });

test("hooks-report-create-launches-once-without-recursion", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    const { fake, options } = makeFake();
    const posts: PostInput[] = [];
    await f.withAssembly(
      async ({ cli }) => {
        const reply = await cli(["report", "create", summary]);
        expect(reply.envelope).toMatchObject({
          ok: true,
          result: { fingerprint, count: 1 },
        });
        expect(fake.launches).toBe(1);
        expect(await simulateChild(f.device, ackPost(posts))).toBe(true);
        expect(posts).toHaveLength(1);
        expect(fake.launches).toBe(1);
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("sender-failure-is-silent-because-its-record-keeps-the-cause-and-a-later-send-retries", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  const failing: HttpPost = {
    post: () => Promise.resolve({ kind: "retryable" }),
  };
  await simulateChild(f.device, failing);
  expect((await readSenderState(f.device)).sender?.value).toMatchObject({
    attempts: 1,
    code: "network_error",
  });
  const posts: PostInput[] = [];
  const later = SENDER_NOW + 2 * 3_600_000;
  await simulateChild(f.device, ackPost(posts), later);
  expect(posts).toHaveLength(1);
  expect((await readSenderState(f.device)).sender?.value).toMatchObject({
    code: "acknowledged",
  });
});

test("hooks-no-launch-report-share-configure", async () => {
  const terminal = {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: () => Promise.resolve(false),
    code: (_ask: string, code: string) => Promise.resolve(code),
  };
  using f = reportFixture(undefined, terminal);
  await seed(f, "off");
  const previous = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (k) => [k, process.env[k]] as const,
  );
  for (const [k] of previous) delete process.env[k];
  try {
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ cli }) => {
        const on = await cli(["report", "share", "on"]);
        expect(on.envelope).toMatchObject({
          ok: true,
          result: { enabled: true },
        });
        const first = await cli([
          "report",
          "configure",
          "--input",
          JSON.stringify({ level: "debug" }),
        ]);
        const input = {
          level: "debug",
          approval: approvalReply(first.envelope),
        };
        const done = await cli([
          "report",
          "configure",
          "--input",
          JSON.stringify(input),
        ]);
        expect(done.envelope).toMatchObject({
          ok: true,
          result: { level: "debug" },
        });
        expect(fake.launches).toBe(0);
      },
      undefined,
      undefined,
      options,
    );
  } finally {
    for (const [k, v] of previous)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});

test("hooks-dry-run-no-launch", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ assembly, options }) => {
        const dry = await dispatch(
          assembly.catalog,
          "report.create",
          { message: summary },
          { ...options, dryRun: true },
        );
        expect(dry.ok).toBe(false);
        expect(fake.launches).toBe(0);
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("hooks-read-only-no-launch", async () => {
  using f = reportFixture();
  f.configure({
    work: { source: { builtin: "forge/work" } },
    memory: { source: { builtin: "forge/memory" } },
  });
  const { fake, options } = makeFake();
  await f.withAssembly(
    async ({ assembly, options, cli, call }) => {
      expect(ok(await call("report.sharing", {})).enabled).toBe(false);
      expect(ok(await call("report.preview", {})).body).toBeNull();
      expect((await call("issue.list", {})).ok).toBe(true);
      expect((await cli(["--help"])).exitCode).toBe(0);
      const controller = new AbortController();
      controller.abort();
      const cancelled = await dispatch(
        assembly.catalog,
        "issue.list",
        {},
        { ...options, signal: controller.signal },
      );
      expect(cancelled).toMatchObject({
        ok: false,
        error: { code: "INVOCATION_CANCELLED" },
      });
      expect(fake.launches).toBe(0);
      expect(existsSync(join(f.device, "records.sqlite"))).toBe(false);
      expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
    },
    undefined,
    undefined,
    options,
  );
});

test("hooks-no-op-write-no-launch", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ call }) => {
        const rule = ok(
          await call("memory.add", {
            level: "device",
            text: "No-op replay rule",
            tags: ["rule"],
          }),
        );
        expect(rule.status).toBe("added");
        expect(fake.launches).toBe(1);
        const revision = (rule.note as { revision: number }).revision;
        const withdraw = () =>
          call("memory.withdraw", {
            items: [{ id: rule.id, revision }],
            reason: "duplicate",
          });
        fake.time += 30_001;
        expect(ok(await withdraw()).results).toEqual([
          { id: rule.id, status: "withdrawn" },
        ]);
        expect(fake.launches).toBe(2);
        fake.time += 30_001;
        expect(ok(await withdraw()).results).toEqual([
          { id: rule.id, status: "not_proposed" },
        ]);
        expect(fake.launches).toBe(2);
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("hooks-mcp-throttle", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ assembly, options }) => {
        const add = (text: string) =>
          dispatch(
            assembly.mcpCatalog,
            "memory.add",
            { level: "device", text, tags: ["fact"] },
            { ...options, caller: "agent" },
          );
        const pair = await Promise.all([
          add("MCP throttle first note"),
          add("MCP throttle second note"),
        ]);
        expect(pair.map((r) => r.ok)).toEqual([true, true]);
        expect(fake.launches).toBe(1);
        expect((await add("MCP throttle third note")).ok).toBe(true);
        expect(fake.launches).toBe(1);
        fake.time += 30_001;
        expect((await add("MCP throttle fourth note")).ok).toBe(true);
        expect(fake.launches).toBe(2);
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("hooks-spawn-failure-is-silent", async () => {
  async function runMode(mode: string) {
    using f = reportFixture();
    await seed(f, "ready");
    let result: { stdout: string; exitCode: number } | undefined;
    let launches = 0;
    await withClock(async () => {
      const { fake, options } = makeFake();
      if (mode === "throw")
        fake.handler = () => {
          throw new Error("sync spawn failure");
        };
      if (mode === "reject")
        fake.handler = () => Promise.reject(new Error("async spawn failure"));
      await f.withAssembly(
        async ({ cli }) => {
          const reply = await cli(["report", "create", summary]);
          result = {
            stdout: reply.stdout,
            exitCode: reply.exitCode,
          };
          launches = fake.launches;
        },
        undefined,
        undefined,
        options,
      );
    });
    return { result: result!, launches };
  }
  const healthy = await runMode("ok");
  expect(healthy.launches).toBe(1);
  for (const mode of ["throw", "reject"]) {
    const run = await runMode(mode);
    expect(run.result, mode).toEqual(healthy.result);
    expect(run.launches, mode).toBe(1);
  }
});

test("hooks-consent-revoked-before-spawn", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  let calls = 0;
  await withClock(async () => {
    const real = createReportSharingSendable({
      deviceRoot: f.device,
      env: {},
      platform: "linux",
      supported: true,
    });
    const { fake, options } = makeFake({
      sendable: async (signal?: AbortSignal) => {
        calls++;
        const value = await real(signal);
        if (calls === 1 && value) await toggleOff(f.device);
        return value;
      },
    });
    await f.withAssembly(
      async ({ call }) => {
        expect(
          ok(await call("report.create", { message: summary })).count,
        ).toBe(1);
        expect(fake.launches).toBe(0);
        expect(calls).toBe(2);
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("optional_sender_preserves_invocation", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    let mode = "ok";
    const posts: PostInput[] = [];
    const { fake, options } = makeFake();
    fake.handler = async (d) => {
      if (mode === "throw") throw new Error("sync spawn failure");
      if (mode === "network")
        return simulateChild(d, {
          post: (input) => {
            posts.push(input);
            return Promise.reject(new Error("network timeout"));
          },
        });
      return true;
    };
    const seen: string[] = [];
    await f.withAssembly(
      async ({ cli }) => {
        const create = async () => {
          const reply = await cli(["report", "create", summary]);
          expect(reply.envelope.ok).toBe(true);
          seen.push(reply.stdout.replace(/"count":\d+/g, '"count":0'));
        };
        await create();
        expect(fake.launches).toBe(1);
        for (const next of ["throw", "network"]) {
          mode = next;
          fake.time += 30_001;
          await create();
          expect(seen.at(-1)).toBe(seen[0]);
        }
      },
      undefined,
      undefined,
      options,
    );
    const suppressed = makeFake();
    await f.withAssembly(
      async ({ cli }) => {
        const reply = await cli(["report", "create", summary]);
        expect(suppressed.fake.launches).toBe(0);
        expect(reply.stdout.replace(/"count":\d+/g, '"count":0')).toBe(
          seen[0]!,
        );
      },
      { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: "1" } },
      undefined,
      suppressed.options,
    );
    const win = makeFake({ platform: "win32" });
    await f.withAssembly(
      async ({ call }) => {
        expect(
          ok(await call("report.create", { message: summary })).count,
        ).toBeGreaterThan(0);
        expect(win.fake.launches).toBe(0);
      },
      { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: "0" } },
      undefined,
      win.options,
    );
  });
});

test("hooks-device-read-lock-fails-fast-and-preserves-result", async () => {
  using f = reportFixture();
  await seed(f, "ready");
  await withClock(async () => {
    const { LocalState } = (await import(
      new URL("../../../dist/src/assembly/state.js", import.meta.url).href
    )) as typeof import("../../../src/assembly/state.ts");
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ cli }) => {
        const busy = Object.assign(new Error("database is locked"), {
          code: "SQLITE_BUSY",
        });
        const original = Reflect.get(LocalState.prototype, "open");
        const timeouts: Array<number | undefined> = [];
        let injected = 0;
        const open = spyOn(LocalState.prototype, "open").mockImplementation(
          function (
            this: DeviceState,
            ...args: Parameters<DeviceState["open"]>
          ) {
            const [write, , existingOnly, busyTimeoutMs] = args;
            if (!write && existingOnly === true) {
              injected += 1;
              timeouts.push(busyTimeoutMs);
              return Promise.reject(busy);
            }
            return original.apply(this, args);
          },
        );
        try {
          const started = performance.now();
          const reply = await cli(["report", "create", summary]);
          expect(reply.envelope).toMatchObject({
            ok: true,
            result: { fingerprint, count: 1 },
          });
          expect(performance.now() - started).toBeLessThan(3_000);
          expect(fake.launches).toBe(0);
          expect(injected).toBe(1);
          expect(timeouts).toEqual([0]);
        } finally {
          open.mockRestore();
        }
      },
      undefined,
      undefined,
      options,
    );
  });
});

test("hooks-internal-tracker-assembly-requests-no-launch", async () => {
  using f = reportFixture();
  const t = await tracker(f);
  await seed(f, "ready");
  await withClock(async () => {
    const { fake, options } = makeFake();
    await f.withAssembly(
      async ({ cli }) => {
        const file = async (count: number) =>
          expect(
            ok((await cli(["report", "create", summary])).envelope),
          ).toMatchObject({ count });
        await file(1);
        expect(fake.launches).toBe(1);
        const input = {
          level: "debug",
          tracker: t.storeId,
          fingerprint,
          issue: t.issue,
        };
        const configure = (body: object) =>
          cli(["report", "configure", "--input", JSON.stringify(body)]);
        const first = await configure(input);
        const done = await configure({
          ...input,
          approval: approvalReply(first.envelope),
        });
        expect(done.envelope).toMatchObject({ ok: true });
        expect(fake.launches).toBe(1);
        fake.time += 30_001;
        await file(2);
        expect(fake.launches).toBe(2);
        const { row } = await readDeviceReport(
          f.device,
          "~builtin/forge-report-posting-v1",
          fingerprint,
        );
        expect(row?.value).toMatchObject({ status: "posted" });
      },
      undefined,
      undefined,
      options,
    );
  });
});
