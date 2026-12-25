import {
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import native from "koffi";
import { discardTerminalInput } from "../../src/adapters/process/terminal.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  localCall,
  readAttendedCode,
  typedConfirmation,
} from "../../src/assembly/index.ts";
import {
  ATTENDED_CODE_LIFETIME_MS,
  codeConfirmation,
} from "../../src/assembly/approval.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { approvalRows, done, openHarness } from "../blocks/memory/lib.ts";
import { reportFixture } from "../blocks/report/fixtures.ts";

setDefaultTimeout(30_000);

const realDiscardTerminalInput = discardTerminalInput;
let discardOverride:
  ((canDiscard: () => boolean) => Promise<boolean>) | undefined;
await mock.module(
  resolve(import.meta.dirname, "../../src/adapters/process/terminal.ts"),
  () => ({
    discardTerminalInput: (canDiscard: () => boolean) =>
      discardOverride
        ? discardOverride(canDiscard)
        : realDiscardTerminalInput(canDiscard),
  }),
);

const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
let input: PassThrough;
let restoreOutput: () => void;
let written: Buffer[];
let afterPrompt: (() => void) | undefined;
beforeEach(() => {
  input = new PassThrough();
  written = [];
  afterPrompt = undefined;
  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: input,
  });
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(Buffer.from(chunk));
    afterPrompt?.();
    return true;
  });
  restoreOutput = () => spy.mockRestore();
});

test("attended code discards the correct answer typed before the prompt", async () => {
  const confirmed = await codeConfirmation("Enable sharing?", (ask, code) => {
    input.write(`${code}\n`);
    afterPrompt = () => input.end("wrong\n");
    return readAttendedCode(ask, code);
  });
  expect(confirmed).toBe("refused");
  expect(Buffer.concat(written).toString().includes("Enable sharing?")).toBe(
    true,
  );
});

test.each(["eof", "close", "partial"])(
  "attended code refuses %s",
  async (mode) => {
    const confirmed = await codeConfirmation("Enable sharing?", (ask, code) => {
      afterPrompt = () => {
        if (mode === "close") input.destroy();
        else input.end(mode === "partial" ? code : undefined);
      };
      return readAttendedCode(ask, code);
    });
    expect(confirmed).toBe("refused");
  },
);
test("an accepted attended code cannot be replayed into the next prompt", async () => {
  let previous = "";
  const first = await codeConfirmation("Enable sharing?", (ask, code) => {
    previous = code;
    afterPrompt = () => input.write(`${code}\n`);
    return readAttendedCode(ask, code);
  });
  expect(first).toBe("confirmed");
  afterPrompt = () => input.end(`${previous}\n`);
  expect(await codeConfirmation("Enable sharing?", readAttendedCode)).toBe(
    "refused",
  );
}, 30_000);

test.each(["success", "wrong", "eof", "close", "abort", "throw"])(
  "attended prompt disposes its unrefed timer on %s",
  async (exit) => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const schedule = spyOn(globalThis, "setTimeout");
    const cancel = spyOn(globalThis, "clearTimeout");
    const controller = new AbortController();
    afterPrompt = () => {
      switch (exit) {
        case "success":
          input.end("fixture\n");
          break;
        case "wrong":
          input.end("wrong\n");
          break;
        case "eof":
          input.end();
          break;
        case "close":
          input.destroy();
          break;
        case "abort":
          queueMicrotask(() => controller.abort());
          break;
        case "throw":
          throw new Error("terminal write failed");
      }
    };
    try {
      const result = readAttendedCode(
        "Enable sharing?",
        "fixture",
        undefined,
        controller.signal,
      );
      const index = schedule.mock.calls.findIndex(([, ms]) => ms === 60_000);
      const timer = schedule.mock.results[index]?.value as
        ReturnType<typeof setTimeout> | undefined;
      const referenced = timer?.hasRef();
      if (exit === "throw")
        await expect(result).rejects.toThrow("terminal write failed");
      else await result;
      expect(index).toBeGreaterThanOrEqual(0);
      expect(referenced).toBe(false);
      expect(cancel).toHaveBeenCalledWith(timer);
      for (const event of ["data", "end", "close", "error"])
        expect(input.listenerCount(event)).toBe(0);
    } finally {
      schedule.mockRestore();
      cancel.mockRestore();
      clock.mockRestore();
    }
  },
);

test("challenge expiry closes the prompt and removes terminal listeners", async () => {
  const timeout = spyOn(globalThis, "setTimeout");
  const clock = spyOn(performance, "now").mockReturnValue(0);
  afterPrompt = () =>
    queueMicrotask(() => {
      clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
      timeout.mock.calls[0]?.[0]();
    });
  try {
    expect(await codeConfirmation("Enable sharing?", readAttendedCode)).toBe(
      "expired",
    );
    expect(timeout.mock.calls[0]?.[1]).toBe(60_000);
    for (const event of ["data", "end", "close", "error"])
      expect(input.listenerCount(event)).toBe(0);
  } finally {
    timeout.mockRestore();
    clock.mockRestore();
  }
});

test.each(["caller cancellation", "expiry"])(
  "a queued attended code settles on %s without releasing the active prompt",
  async (reason) => {
    const first = readAttendedCode("First prompt", "first");
    const controller = new AbortController();
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const schedule = spyOn(globalThis, "setTimeout");
    const second = readAttendedCode(
      "Second prompt",
      "second",
      undefined,
      controller.signal,
    );
    const [expire, delay] = schedule.mock.calls[0] ?? [];
    schedule.mockRestore();
    const enqueue = spyOn(Array.prototype, "push");
    const third = readAttendedCode(
      "Third prompt",
      "third",
      2 * ATTENDED_CODE_LIFETIME_MS,
    );
    const queue = enqueue.mock.contexts.find(
      (context): context is Array<() => void> =>
        Array.isArray(context) &&
        context.length === 2 &&
        context.every((entry) => typeof entry === "function"),
    );
    enqueue.mockRestore();
    try {
      expect(queue).toHaveLength(2);
      if (reason === "expiry") {
        expect(delay).toBe(60_000);
        clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
        expire?.();
      } else {
        controller.abort();
      }
      const remainingQueued = queue?.length;

      const pending = Symbol("still queued");
      expect(await Promise.race([second, nextTurn(pending)])).toBeUndefined();

      expect(input.listenerCount("data")).toBe(1);
      expect(written.map(String)).toEqual([
        'First prompt\nOwner confirmation: type "first" and press Enter: ',
      ]);

      input.write("first\n");
      expect(await first).toBe("first");
      expect(written.map(String)).toEqual([
        'First prompt\nOwner confirmation: type "first" and press Enter: ',
        'Third prompt\nOwner confirmation: type "third" and press Enter: ',
      ]);
      input.write("third\n");
      expect(await third).toBe("third");
      expect(remainingQueued).toBe(1);
    } finally {
      clock.mockRestore();
      input.destroy();
      await Promise.race([
        Promise.allSettled([first, second, third]),
        nextTurn(),
      ]);
    }
  },
);

afterEach(() => {
  restoreOutput();
  input.destroy();
  Object.defineProperty(process, "stdin", original);
});

const confirmationPhrase = () =>
  written
    .at(-1)!
    .toString()
    .split('Owner confirmation: type "')[1]!
    .split('" to proceed: ')[0]!;

test("a line that arrives in pieces is compared whole", async () => {
  const answer = typedConfirmation("block.admit");
  const phrase = confirmationPhrase();
  input.write(`  ${phrase.slice(0, 10)}`);
  input.write(`${phrase.slice(10)}\t\r\n`);
  expect(await answer).toBe(true);
}, 30_000);

test("stderr prints visible escapes and the confirmation still matches the raw operation", async () => {
  const op = 'block.admit"\\\u202e';
  const answer = typedConfirmation(op, "A heading\nA line\r\u001b\u{e0001}");
  const code = confirmationPhrase().match(/[a-f0-9]{16}$/u)?.[0];
  expect(code).toBeDefined();
  input.write(`confirm ${op} ${code}\n`);
  expect(await answer).toBe(true);
  expect(Buffer.concat(written).toString()).toBe(
    `A heading\nA line\\u000d\\u001b\\udb40\\udc01\nOwner confirmation: type "confirm block.admit\\"\\\\\\u202e ${code}" to proceed: `,
  );
}, 30_000);

test("closed input, a partial line at end of input and other text all refuse", async () => {
  const partial = typedConfirmation("block.admit");
  input.write("confirm block.adm");
  input.end();
  expect(await partial).toBe(false);
  expect(await typedConfirmation("block.admit")).toBe(false);
  const wrong = new PassThrough();
  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: wrong,
  });
  const other = typedConfirmation("block.admit");
  wrong.write("yes\n");
  expect(await other).toBe(false);
  const wrongOp = typedConfirmation("block.admit");
  wrong.write("confirm config.grant\n");
  expect(await wrongOp).toBe(false);
  wrong.destroy();
  expect(await typedConfirmation("block.admit")).toBe(false);
}, 30_000);

test("one typed answer approves one prompt, never two", async () => {
  const first = typedConfirmation("block.admit");
  const second = typedConfirmation("block.admit");
  input.write(`${confirmationPhrase()}\n`);
  expect(await first).toBe(true);
  let settled = false;
  void second.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  input.write("no\n");
  expect(await second).toBe(false);
}, 30_000);

const listenerCounts = () =>
  ["data", "end", "close", "error"].map((event) => input.listenerCount(event));

function attended(onRead?: () => void) {
  Object.defineProperty(input, "isTTY", {
    get() {
      onRead?.();
      return true;
    },
  });
  const stderr = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", {
    configurable: true,
    value: true,
  });
  return () => {
    if (stderr) Object.defineProperty(process.stderr, "isTTY", stderr);
    else Reflect.deleteProperty(process.stderr, "isTTY");
  };
}

test.each([
  ["owner.policy", "queued"],
  ["owner.policy", "active"],
  ["memory.forget", "active"],
] as const)(
  "%s cancels once while %s using the default terminal",
  async (op, position) => {
    const markers = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
      (key) => [key, process.env[key]] as const,
    );
    for (const [key] of markers) delete process.env[key];
    const h = await openHarness(op === "memory.forget" ? ["memory"] : []);
    try {
      const note =
        op === "memory.forget"
          ? (done(
              await h.call("memory.add", { level: "device", text: "keep" }),
            ) as { id: string })
          : undefined;
      const noteInput = note && { id: note.id };
      const approvals = noteInput ? await approvalRows(h) : [];
      const baseline = listenerCounts();
      const blocker =
        position === "queued" ? typedConfirmation("block.admit") : undefined;
      const options = localCall(h.assembly);
      const reached = Promise.withResolvers<void>();
      const restore = attended(
        position === "queued" ? reached.resolve : undefined,
      );
      if (position === "active") afterPrompt = reached.resolve;
      const controller = new AbortController();
      const settled = jest.fn();
      const request = dispatch(
        h.assembly.catalog,
        op,
        noteInput ?? { unattended: [] },
        {
          ...options,
          signal: controller.signal,
        },
      );
      void request.then(settled);
      try {
        expect(await Promise.race([reached.promise, request])).toBeUndefined();
        controller.abort();
        expect(
          await Promise.race([request, nextTurn("pending")]),
        ).toMatchObject({
          error: { code: "INVOCATION_CANCELLED" },
        });
        if (blocker) {
          input.emit("data", "no\n");
          await blocker;
        }
        input.emit("data", `${confirmationPhrase()}\n`);
        await nextTurn();
        expect(settled).toHaveBeenCalledTimes(1);
        expect(listenerCounts()).toEqual(baseline);
        expect(written).toHaveLength(1);
        expect(confirmationPhrase()).toContain(
          position === "queued" ? "block.admit" : op,
        );
        if (noteInput) {
          expect(await approvalRows(h)).toEqual(approvals);
          expect(done(await h.call("memory.show", noteInput))).toMatchObject({
            status: "found",
          });
        }
      } finally {
        input.destroy();
        await Promise.allSettled([request, blocker]);
        restore();
      }
    } finally {
      await h.close();
      for (const [key, value] of markers)
        if (value !== undefined) process.env[key] = value;
    }
  },
);

test("the next queued confirmation refuses the cancelled request's late line", async () => {
  const controller = new AbortController();
  const first = typedConfirmation("owner.policy", undefined, controller.signal);
  const second = typedConfirmation("owner.policy");
  const reply = confirmationPhrase();
  const split = reply.indexOf(" ");
  input.emit("data", reply.slice(0, split));
  controller.abort();
  expect(await first).toBe(false);
  expect(written).toHaveLength(2);
  input.end(`${reply}\n`);
  expect(await second).toBe(false);
});

test("the reader receives the issued deadline and refuses a non-ASCII code", async () => {
  const now = 123;
  const clock = spyOn(performance, "now").mockReturnValue(now);
  try {
    expect(
      await codeConfirmation("Enable sharing?", (_ask, _code, deadline) => {
        expect(deadline).toBe(now + ATTENDED_CODE_LIFETIME_MS);
        return Promise.resolve("Å000-0000");
      }),
    ).toBe("refused");
  } finally {
    clock.mockRestore();
  }
});

function fakeNativeFlush(flush: () => number) {
  return spyOn(native, "load").mockReturnValue({
    func: (signature: string) =>
      signature.includes("GetStdHandle") ? () => -10 : flush,
  } as unknown as ReturnType<typeof native.load>);
}

test.each(["linux", "win32"] as const)(
  "the %s native flush rechecks permission after resolving the function",
  async (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", {
      ...original,
      value: platform,
    });
    const flush = jest.fn(() => (platform === "win32" ? 1 : 0));
    const load = fakeNativeFlush(flush);
    try {
      expect(
        await discardTerminalInput(() => load.mock.calls.length === 0),
      ).toBe(false);
      expect(load).toHaveBeenCalledTimes(1);
      expect(flush).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
      Object.defineProperty(process, "platform", original);
    }
  },
);

test("a challenge that expires during native flush leaves buffered input alone", async () => {
  Object.assign(input, { isTTY: true });
  input.write("buffered input");
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const flush = jest.fn(() => {
    clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
    return process.platform === "win32" ? 1 : 0;
  });
  const load = fakeNativeFlush(flush);
  afterPrompt = () => input.end("wrong\n");
  try {
    expect(
      await readAttendedCode(
        "Enable sharing?",
        "fixture",
        ATTENDED_CODE_LIFETIME_MS,
      ),
    ).toBeUndefined();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(input.readableLength).toBe("buffered input".length);
    expect(written).toEqual([]);
  } finally {
    load.mockRestore();
    clock.mockRestore();
  }
});

test("a typed prompt write failure detaches its listeners exactly once", async () => {
  const baseline = listenerCounts();
  const pause = spyOn(input, "pause");
  const fault = new Error("terminal write failed");
  afterPrompt = () => {
    throw fault;
  };
  await expect(typedConfirmation("owner.policy")).rejects.toThrow(fault);
  expect(listenerCounts()).toEqual(baseline);
  input.emit("data", "confirm owner.policy\n");
  input.emit("end");
  expect(pause).toHaveBeenCalledTimes(1);
});

async function withoutAgentEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of saved) delete process.env[key];
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test.each(["yes", "reject"] as const)(
  "a hanging host confirm settles on abort and ignores late %s",
  async (late) => {
    await withoutAgentEnv(async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      let live = false;
      const started = Promise.withResolvers<void>();
      const deferred = Promise.withResolvers<boolean>();
      let seenSignal: AbortSignal | undefined;
      const h = await openHarness(
        ["memory"],
        {},
        {
          terminal: {
            tty: () => ({ stdin: live, stderr: true }),
            confirm: (_op: string, _ask: string, signal?: AbortSignal) => {
              seenSignal = signal;
              started.resolve();
              return deferred.promise;
            },
          },
        },
      );
      let request: ReturnType<typeof dispatch> | undefined;
      try {
        const note = done(
          await h.call("memory.add", { level: "device", text: "keep" }),
        ) as { id: string };
        const approvals = await approvalRows(h);
        const options = localCall(h.assembly);
        const controller = new AbortController();
        live = true;
        request = dispatch(
          h.assembly.catalog,
          "memory.forget",
          { id: note.id },
          { ...options, signal: controller.signal },
        );
        expect(await Promise.race([started.promise, request])).toBeUndefined();
        controller.abort();
        expect(
          await Promise.race([request, nextTurn("pending")]),
        ).toMatchObject({
          ok: false,
          error: { code: "INVOCATION_CANCELLED" },
        });
        expect(seenSignal?.aborted).toBe(true);
        if (late === "yes") deferred.resolve(true);
        else deferred.reject(new Error("late host confirm failure"));
        await nextTurn();
        await nextTurn();
        expect(unhandled).toEqual([]);
        expect(await approvalRows(h)).toEqual(approvals);
        live = false;
        expect(
          done(await h.call("memory.show", { id: note.id })),
        ).toMatchObject({
          status: "found",
        });
      } finally {
        live = false;
        deferred.resolve(false);
        if (request) await Promise.allSettled([request]);
        process.off("unhandledRejection", onUnhandled);
        await h.close();
      }
    });
  },
);

test.each([
  ["abort", "code"],
  ["abort", "reject"],
  ["expiry", "code"],
  ["expiry", "reject"],
] as const)(
  "a hanging host code reader settles on %s and ignores late %s",
  async (trigger, late) => {
    await withoutAgentEnv(async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      const started = Promise.withResolvers<void>();
      const deferred = Promise.withResolvers<string | undefined>();
      let issuedCode = "";
      let seenDeadline: number | undefined;
      let seenSignal: AbortSignal | undefined;
      using f = reportFixture(undefined, {
        tty: () => ({ stdin: true, stderr: true }),
        confirm: () => Promise.resolve(false),
        code: (
          _ask: string,
          code: string,
          deadline?: number,
          signal?: AbortSignal,
        ) => {
          issuedCode = code;
          seenDeadline = deadline;
          seenSignal = signal;
          started.resolve();
          return deferred.promise;
        },
      });
      await f.withAssembly(async ({ assembly, options }) => {
        const clock = spyOn(performance, "now").mockReturnValue(0);
        const schedule = spyOn(globalThis, "setTimeout");
        const cancel = spyOn(globalThis, "clearTimeout");
        let request: ReturnType<typeof dispatch> | undefined;
        try {
          const controller = new AbortController();
          request = dispatch(
            assembly.catalog,
            "report.share",
            { mode: "on" },
            { ...options, signal: controller.signal },
          );
          expect(
            await Promise.race([started.promise, request]),
          ).toBeUndefined();
          const index = schedule.mock.calls.findIndex(
            ([, ms]) => ms === ATTENDED_CODE_LIFETIME_MS,
          );
          const timer = schedule.mock.results[index]?.value as
            ReturnType<typeof setTimeout> | undefined;
          const referenced = timer?.hasRef();
          if (trigger === "abort") {
            controller.abort();
            expect(
              await Promise.race([request, nextTurn("pending")]),
            ).toMatchObject({
              ok: false,
              error: { code: "INVOCATION_CANCELLED" },
            });
            expect(seenSignal?.aborted).toBe(true);
          } else {
            expect(index).toBeGreaterThanOrEqual(0);
            clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
            const expire = schedule.mock.calls[index]?.[0] as
              (() => void) | undefined;
            expire?.();
            expect(
              await Promise.race([request, nextTurn("pending")]),
            ).toMatchObject({
              ok: false,
              error: {
                code: "APPROVAL_REQUIRED",
                message: "The sharing challenge expired.",
                repair: "Run `forge report share on` again to get a new code.",
              },
            });
            expect(seenSignal?.aborted).toBe(false);
          }
          expect(seenDeadline).toBe(ATTENDED_CODE_LIFETIME_MS);
          expect(referenced).toBe(false);
          expect(cancel).toHaveBeenCalledWith(timer);
          if (late === "code") deferred.resolve(issuedCode);
          else deferred.reject(new Error("late host code failure"));
          await nextTurn();
          await nextTurn();
          expect(unhandled).toEqual([]);
          expect(
            done(
              await dispatch(assembly.catalog, "report.sharing", {}, options),
            ),
          ).toMatchObject({
            enabled: false,
          });
        } finally {
          deferred.resolve(undefined);
          if (request) await Promise.allSettled([request]);
          schedule.mockRestore();
          cancel.mockRestore();
          clock.mockRestore();
          process.off("unhandledRejection", onUnhandled);
        }
      });
    });
  },
);

test.each(["abort", "expiry"] as const)(
  "attended code settles on %s during pending native load and starts the next queued prompt",
  async (trigger) => {
    Object.assign(input, { isTTY: true });
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const schedule = spyOn(globalThis, "setTimeout");
    const cancel = spyOn(globalThis, "clearTimeout");
    const flush = jest.fn(() => (process.platform === "win32" ? 1 : 0));
    const load = fakeNativeFlush(flush);
    const loadStarted = Promise.withResolvers<void>();
    const firstLoad = Promise.withResolvers<void>();
    const secondPrompted = Promise.withResolvers<void>();
    let calls = 0;
    discardOverride = async (canDiscard) => {
      calls += 1;
      if (calls === 1) {
        loadStarted.resolve();
        await firstLoad.promise;
      }
      return realDiscardTerminalInput(canDiscard);
    };
    const controller = new AbortController();
    const first = readAttendedCode(
      "First prompt",
      "first",
      ATTENDED_CODE_LIFETIME_MS,
      controller.signal,
    );
    const index = schedule.mock.calls.findIndex(
      ([, ms]) => ms === ATTENDED_CODE_LIFETIME_MS,
    );
    const timer = schedule.mock.results[index]?.value as
      ReturnType<typeof setTimeout> | undefined;
    const referenced = timer?.hasRef();
    const expire = schedule.mock.calls[index]?.[0] as (() => void) | undefined;
    afterPrompt = secondPrompted.resolve;
    const second = readAttendedCode(
      "Second prompt",
      "second",
      2 * ATTENDED_CODE_LIFETIME_MS,
    );
    try {
      await loadStarted.promise;
      if (trigger === "abort") {
        controller.abort();
      } else {
        clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
        expire?.();
      }
      expect(await Promise.race([first, nextTurn("pending")])).toBeUndefined();
      await secondPrompted.promise;
      expect(written.map(String)).toEqual([
        'Second prompt\nOwner confirmation: type "second" and press Enter: ',
      ]);
      firstLoad.resolve();
      await nextTurn();
      await nextTurn();
      expect(flush).toHaveBeenCalledTimes(1);
      expect(written).toHaveLength(1);
      input.write("second\n");
      expect(await second).toBe("second");
      expect(referenced).toBe(false);
      expect(cancel).toHaveBeenCalledWith(timer);
      expect(listenerCounts()).toEqual([0, 0, 0, 0]);
    } finally {
      firstLoad.resolve();
      discardOverride = undefined;
      input.destroy();
      await Promise.allSettled([first, second]);
      load.mockRestore();
      schedule.mockRestore();
      cancel.mockRestore();
      clock.mockRestore();
    }
  },
);

test("a two-argument host confirm still approves with its own receiver", async () => {
  await withoutAgentEnv(async () => {
    let live = false;
    const terminal = {
      approved: true,
      tty: () => ({ stdin: live, stderr: true }),
      confirm(_op: string, _ask: string) {
        return Promise.resolve(this.approved);
      },
    };
    const h = await openHarness(["memory"], {}, { terminal });
    try {
      const note = done(
        await h.call("memory.add", { level: "device", text: "legacy" }),
      ) as { id: string };
      live = true;
      expect(
        await dispatch(
          h.assembly.catalog,
          "memory.forget",
          { id: note.id },
          localCall(h.assembly),
        ),
      ).toMatchObject({ ok: true, result: { status: "forgotten" } });
    } finally {
      live = false;
      await h.close();
    }
  });
});

test("a two-argument host code reader still approves with its own receiver", async () => {
  await withoutAgentEnv(async () => {
    const terminal = {
      approved: true,
      tty: () => ({ stdin: true, stderr: true }),
      confirm: () => Promise.resolve(false),
      code(_ask: string, code: string) {
        return Promise.resolve(this.approved ? code : undefined);
      },
    };
    using f = reportFixture(undefined, terminal);
    await f.withAssembly(async ({ assembly, options }) => {
      expect(
        await dispatch(
          assembly.catalog,
          "report.share",
          { mode: "on" },
          options,
        ),
      ).toMatchObject({ ok: true, result: { enabled: true } });
    });
  });
});
