import { expect, spyOn, test } from "bun:test";
import {
  processInput,
  runBunProcessTree,
} from "../../../src/adapters/process/bun-process-tree.ts";
import { endProcessGroup } from "../../../src/adapters/process/process-tree.ts";

const timing = { cleanupTimeoutMs: 400, pollIntervalMs: 10 };

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test("a group left with only zombies after SIGKILL counts as stopped, without waiting", async () => {
  const sent: (NodeJS.Signals | 0)[] = [];
  // A clock that moves only when the stop sequence sleeps, so the sequence is the same under any load.
  let now = 0;
  const clock = {
    now: () => now,
    sleep: (ms: number) => Promise.resolve((now += ms)),
  };
  // Zombies keep answering a signal-zero probe of their group until something reaps them.
  const stopped = await endProcessGroup(
    4242,
    timing,
    (pid, signal) => {
      expect(pid).toBe(-4242);
      sent.push(signal);
    },
    undefined,
    clock,
  );
  expect(stopped).toBe(true);
  // SIGTERM, a probe every poll interval through the grace (half the budget), then SIGKILL re-sent
  // so a child forked while the first one landed is caught too. Nothing probes after SIGKILL.
  const grace = timing.cleanupTimeoutMs / 2;
  expect(sent).toEqual([
    "SIGTERM",
    ...Array<0>(grace / timing.pollIntervalMs).fill(0),
    "SIGKILL",
    "SIGKILL",
    "SIGKILL",
    "SIGKILL",
  ]);
  // Only the grace and the re-send spacing are spent, well inside the budget.
  expect(now).toBe(grace + 3 * 25);
}, 5_000);

test("a group that exits after SIGTERM is never sent SIGKILL", async () => {
  const sent: (NodeJS.Signals | 0)[] = [];
  const stopped = await endProcessGroup(7, timing, (_pid, signal) => {
    sent.push(signal);
    if (signal === 0) throw errno("ESRCH");
  });
  expect(stopped).toBe(true);
  expect(sent).toEqual(["SIGTERM", 0]);
}, 5_000);

test("a SIGKILL the OS refuses is reported as not stopped", async () => {
  const stopped = await endProcessGroup(7, timing, (_pid, signal) => {
    if (signal === "SIGKILL") throw errno("EPERM");
  });
  expect(stopped).toBe(false);
}, 5_000);

test("SIGKILL re-sends stop as soon as the group is gone", async () => {
  const sent: (NodeJS.Signals | 0)[] = [];
  let kills = 0;
  const stopped = await endProcessGroup(7, timing, (_pid, signal) => {
    sent.push(signal);
    if (signal === "SIGKILL" && ++kills === 2) throw errno("ESRCH");
  });
  expect(stopped).toBe(true);
  expect(sent.filter((signal) => signal === "SIGKILL")).toHaveLength(2);
}, 5_000);

test("a SIGKILL re-send the OS keeps refusing is reported as not stopped", async () => {
  let kills = 0;
  let now = 0;
  const stopped = await endProcessGroup(
    7,
    timing,
    (_pid, signal) => {
      if (signal === "SIGKILL" && ++kills >= 3) throw errno("EPERM");
    },
    undefined,
    {
      now: () => now,
      sleep: (ms) => Promise.resolve((now += ms)),
    },
  );
  expect(kills).toBeGreaterThanOrEqual(3);
  expect(stopped).toBe(false);
}, 5_000);

test("a group left with only unreaped zombies on macOS counts as stopped once the leader is reaped", async () => {
  // macOS skips zombies when signalling a group and answers EPERM when no live member is left,
  // until the leader is reaped and the group disappears (CI run 39481463635).
  let reap = (): void => undefined;
  const reaped = new Promise<void>((resolve) => (reap = resolve));
  let isReaped = false;
  void reaped.then(() => (isReaped = true));
  const sent: (NodeJS.Signals | 0)[] = [];
  const stopped = await endProcessGroup(
    7,
    timing,
    (_pid, signal) => {
      sent.push(signal);
      if (signal === "SIGTERM") {
        setTimeout(reap, 30);
        return;
      }
      throw errno(isReaped ? "ESRCH" : "EPERM");
    },
    reaped,
  );
  expect(stopped).toBe(true);
  expect(sent.at(-1)).toBe("SIGKILL");
}, 5_000);

test("failed termination cancels a Bun pipe after its capture observer throws", async () => {
  let closed = false;
  const stdout = new ReadableStream({
    start: (stream) => stream.enqueue(Uint8Array.of(42)),
    cancel: () => {
      closed = true;
    },
  });
  const child = {
    stdout,
    stderr: new ReadableStream({ start: (s) => s.close() }),
    pid: 4242,
    exitCode: null,
    signalCode: null,
    exited: new Promise(() => {}),
    unref: () => undefined,
  };
  const spawn = spyOn(Bun, "spawn").mockReturnValue(
    child as unknown as ReturnType<typeof Bun.spawn>,
  );
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw errno("EIO");
  });
  try {
    await expect(
      runBunProcessTree(
        { file: "git", args: [], windowsVerbatimArguments: false },
        {
          cwd: ".",
          env: {},
          timeoutMs: 100,
          maxOutputBytes: 10,
          observer: {
            push: () => {
              throw Error("observer fault");
            },
          },
        },
        {
          cleanupTimeoutMs: 1,
          drainTimeoutMs: 0,
          pollIntervalMs: 1,
          maxConcurrent: 1,
        },
        performance.now(),
      ),
    ).rejects.toMatchObject({
      code: "TREE_KILL_FAILED",
      cause: { message: "observer fault" },
    });
    expect(closed).toBe(true);
  } finally {
    kill.mockRestore();
    spawn.mockRestore();
  }
}, 5000);

test("an immediate kill refusal is confirmed only after the reaped group disappears", async () => {
  const probes: (NodeJS.Signals | 0)[] = [];
  let reaped = false;
  const stopped = await endProcessGroup(
    4242,
    timing,
    (_pid, signal) => {
      probes.push(signal);
      throw errno(reaped ? "ESRCH" : "EPERM");
    },
    Promise.resolve().then(() => {
      reaped = true;
    }),
    { now: () => 0, sleep: () => Promise.reject(Error("unexpected retry")) },
    () => "refused",
  );
  expect(stopped).toBe(true);
  expect(probes).toEqual([0]);
}, 5000);

test("partial input stops further writes before another request can follow", async () => {
  const writes: string[] = [];
  const input = processInput({
    write(text: string) {
      writes.push(text);
      return text.length;
    },
    flush() {
      return 0;
    },
    end() {
      return 0;
    },
  });
  const write = (text: string) =>
    new Promise<Error | null | undefined>((resolve) =>
      input.write(text, resolve),
    );
  const first = write("é\n");
  const next = write("next\n");
  expect((await first)?.message).toContain("partial");
  expect(await next).toBeInstanceOf(Error);
  expect(writes).toEqual(["é\n"]);
}, 5000);
