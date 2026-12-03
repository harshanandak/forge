import {
  afterEach,
  beforeEach,
  expect,
  jest,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import native from "koffi";
import { discardTerminalInput } from "../../src/adapters/process/terminal.ts";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  createAssembly,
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

setDefaultTimeout(30_000);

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

async function withAssembly(
  run: (assembly: Awaited<ReturnType<typeof createAssembly>>) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "forge-terminal-"));
  const markers = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of markers) delete process.env[key];
  try {
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
    });
    try {
      await run(assembly);
    } finally {
      await assembly.close();
    }
  } finally {
    for (const [key, value] of markers)
      if (value !== undefined) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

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

test("cancelling a live memory.forget leaves the note and approvals intact", async () => {
  await withAssembly(async () => {
    const h = await openHarness(["memory"]);
    const { id } = done(
      await h.call("memory.add", { level: "device", text: "keep" }),
    ) as { id: string };
    const before = await approvalRows(h);
    const restore = attended();
    const prompted = Promise.withResolvers<void>();
    afterPrompt = prompted.resolve;
    const controller = new AbortController();
    const request = dispatch(
      h.assembly.catalog,
      "memory.forget",
      { id },
      {
        ...localCall(h.assembly),
        signal: controller.signal,
      },
    );
    try {
      expect(await Promise.race([prompted.promise, request])).toBeUndefined();
      controller.abort();
      expect(await Promise.race([request, nextTurn("pending")])).toMatchObject({
        error: { code: "INVOCATION_CANCELLED" },
      });
      expect(await approvalRows(h)).toEqual(before);
      expect(done(await h.call("memory.show", { id }))).toMatchObject({
        status: "found",
      });
    } finally {
      input.destroy();
      await request;
      restore();
      await h.close();
    }
  });
});

test.each(["queued", "active"])(
  "owner.policy cancels once while %s using the default terminal",
  async (position) => {
    await withAssembly(async (assembly) => {
      const baseline = listenerCounts();
      const blocker =
        position === "queued" ? typedConfirmation("block.admit") : undefined;
      const options = localCall(assembly);
      const reachedTerminal = Promise.withResolvers<void>();
      const restore = attended(
        position === "queued" ? reachedTerminal.resolve : undefined,
      );
      if (position === "active") afterPrompt = reachedTerminal.resolve;
      const controller = new AbortController();
      const settled = jest.fn();
      const request = dispatch(
        assembly.catalog,
        "owner.policy",
        { unattended: [] },
        { ...options, signal: controller.signal },
      );
      void request.then(settled);
      try {
        expect(
          await Promise.race([reachedTerminal.promise, request]),
        ).toBeUndefined();
        controller.abort();
        expect(
          await Promise.race([request, nextTurn("pending")]),
        ).toMatchObject({
          error: { code: "INVOCATION_CANCELLED" },
        });
        if (blocker) {
          input.emit("data", "confirm block.admit\n");
          await blocker;
        }
        input.emit("data", "confirm owner.policy\n");
        await nextTurn();
        expect(settled).toHaveBeenCalledTimes(1);
        expect(listenerCounts()).toEqual(baseline);
        expect(written.map(String).join("")).toContain(
          position === "queued"
            ? "confirm block.admit"
            : "confirm owner.policy",
        );
        expect(written).toHaveLength(1);
      } finally {
        input.destroy();
        await Promise.allSettled([request, blocker]);
        restore();
      }
    });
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
