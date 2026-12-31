import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { cleanupAttribution } from "../../tools/cleanup-attribution.ts";

const fixture = join(
  import.meta.dirname,
  "../../node-fixtures/state/store-generation-writer.mjs",
);
const namespace = "forge/test";
const actor = { kind: "agent" as const, id: "parent" };
const rounds = 12;

type Child = {
  readonly process: ChildProcess;
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  output(): string;
};

function writer(
  runtime: string,
  directory: string,
  label: string,
  temp?: string,
): Child {
  const child = spawn(runtime, [fixture, directory, label], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
    ...(temp
      ? { env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp } }
      : {}),
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ready = new Promise<void>((resolve, reject) => {
    child.once("message", (message: unknown) => {
      if (message === "ready") resolve();
      else reject(new Error(`unexpected writer message ${String(message)}`));
    });
    child.once("error", reject);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0 && signal === null) resolve();
      else
        reject(
          new Error(
            `writer ${label} exited code=${String(code)} signal=${String(signal)}\n${output}`,
          ),
        );
    });
  });
  return { process: child, ready, done, output: () => output };
}

for (const runtime of [process.execPath, Bun.which("node")!]) {
  for (const split of [false, true])
    test(`integration: ${split ? "different temporary folders retain ordinary SQLite busy waiting without turn sharing" : "shared temporary folder"}: concurrent processes cannot lose or duplicate a generation (${runtime})`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "forge-generation-race-"));
      const path = join(directory, "state.sqlite");
      const opened = await createSqliteStore(directory).open({
        path,
        readOnly: false,
      });
      if (!opened.ok) throw new Error(opened.unavailable.reason);
      const errors: unknown[] = [];
      try {
        const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
        owner.initialize();
        owner.put(namespace, "seed", true, actor, { expectRevision: 0 });
        const before = owner.readSnapshot(() => undefined);
        const first = writer(runtime, directory, "first");
        const second = writer(
          runtime,
          directory,
          "second",
          split ? directory : undefined,
        );
        try {
          await Promise.all([first.ready, second.ready]);
          first.process.send("start");
          second.process.send("start");
          await Promise.all([first.done, second.done]);
        } catch (error) {
          first.process.kill();
          second.process.kill();
          throw new Error(
            `first:\n${first.output()}\nsecond:\n${second.output()}`,
            { cause: error },
          );
        }
        const after = owner.readSnapshot(() => undefined);
        expect(after.identity).toBe(before.identity);
        expect(after.generation).toBe(before.generation + BigInt(rounds * 2));
        expect(owner.list(namespace, "child-")).toHaveLength(rounds * 2);
      } catch (error) {
        errors.push(error);
      }
      try {
        await opened.handle.close();
        cleanupAttribution(directory, () =>
          rmSync(directory, { recursive: true, force: true }),
        );
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, "test and cleanup failed");
    }, 30_000);
}

for (const runtime of [process.execPath, Bun.which("node")!]) {
  test(`integration: a waiting writer gets a turn between slow saves (${runtime})`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "forge-turn-"));
    const path = join(directory, "state.sqlite");
    const opened = await createSqliteStore(directory).open({
      path,
      readOnly: false,
      busyTimeoutMs: 800,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    try {
      const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
      owner.initialize();
      const slow = writer(runtime, directory, "slow");
      try {
        await slow.ready;
        let ended = false;
        const end = () => (ended = true);
        void slow.done.then(end, end);
        slow.process.send("start");
        while (!ended && !existsSync(join(directory, "locked")))
          await Bun.sleep(5);
        try {
          expect(() =>
            owner.withoutBusyWait(() =>
              owner.put(namespace, "waiting", true, actor, {
                expectRevision: 0,
              }),
            ),
          ).toThrow(/^database is locked$/);
        } finally {
          writeFileSync(join(directory, "release"), "");
        }
        owner.put(namespace, "waiting", true, actor, { expectRevision: 0 });
        expect(owner.list(namespace, "child-").length).toBeLessThan(rounds);
      } finally {
        await slow.done;
      }
      expect(owner.list(namespace, "child-")).toHaveLength(rounds);
    } finally {
      await opened.handle.close();
      cleanupAttribution(directory, () =>
        rmSync(directory, { recursive: true, force: true }),
      );
    }
  }, 30_000);

  for (const fault of [
    "statement",
    "close",
    "readSnapshot",
    "exportImage",
    "withoutBusyWait",
  ]) {
    test(`failed wait reset protects ${fault} (${runtime})`, async () => {
      const child = Bun.spawn(
        [
          runtime,
          join(
            import.meta.dirname,
            "../../node-fixtures/state/store-timeout.mjs",
          ),
          fault,
        ],
        { stdout: "ignore", stderr: "pipe", windowsHide: true },
      );
      const errors = await new Response(child.stderr).text();
      expect(await child.exited, errors).toBe(0);
    }, 10_000);
  }

  test(`file writes keep the current busy timeout (${runtime})`, async () => {
    const child = Bun.spawn(
      [
        runtime,
        join(
          import.meta.dirname,
          "../../node-fixtures/state/store-timeout.mjs",
        ),
      ],
      { stdout: "ignore", stderr: "pipe", windowsHide: true },
    );
    const errors = await new Response(child.stderr).text();
    expect(await child.exited, errors).toBe(0);
  }, 10_000);
}

test("Node writer preserves SQLite outcomes across marker and timeout faults", async () => {
  const child = Bun.spawn(
    [
      Bun.which("node")!,
      join(import.meta.dirname, "../../node-fixtures/state/store-timeout.mjs"),
      "faults",
    ],
    { stdout: "ignore", stderr: "pipe", windowsHide: true },
  );
  const errors = await new Response(child.stderr).text();
  expect(await child.exited, errors).toBe(0);
}, 10_000);
