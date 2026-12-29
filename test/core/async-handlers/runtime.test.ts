import { grant } from "../../fixtures/owner-approval.ts";
import { expect, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { fixture } from "./fixture.ts";

for (const code of [
  "CONTAINMENT_UNAVAILABLE",
  "PROCESS_LIMIT_EXCEEDED",
] as const)
  test(`process capability refusal remains typed across the async boundary: ${code}`, async () => {
    const f = fixture(
      "async ({services}) => { await services.process.run({kind:'resolved',path:'fake'},[],{cwd:'/',env:{},timeoutMs:100,maxOutputBytes:100}); return 'unexpected'; }",
      { processContainment: "strict" },
    );
    let attempts = 0;
    const result = await f
      .runtime({
        services: () =>
          Promise.resolve({
            ownership: "borrowed",
            value: {
              process: {
                capability: "forge.process/v1",
                containment: () =>
                  Promise.resolve({
                    available: true as const,
                    backend: "windows-job" as const,
                  }),
                resolve: () => ({ kind: "resolved" as const, path: "fake" }),
                run: () => {
                  attempts++;
                  return Promise.reject(
                    Object.assign(
                      Error("capability unavailable before spawn"),
                      { code },
                    ),
                  );
                },
              },
            },
          }),
      })
      .invoke(f.request);
    expect(result).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      error: { code },
    });
    expect(attempts).toBe(1);
  }, 5000);

for (const legacy of [true, false]) {
  for (const source of [
    "({ input }) => input",
    "async ({ input }) => { await Promise.resolve(); return input; }",
    "({ input }) => ({ then(resolve) { resolve(input); } })",
  ])
    test(`one ABI accepts value/Promise/thenable with legacy=${legacy}: ${source}`, async () => {
      const f = fixture(source, {}, legacy);
      expect(await f.runtime().invoke(f.request)).toMatchObject({
        ok: true,
        result: "hello",
      });
    }, 5000);
}

test("handlers and service factories receive the same runtime signal and declared deadline", async () => {
  const f = fixture(
    "({ input, signal, deadline, services }) => services.inspect(signal, deadline, input)",
    { timeoutMs: 300 },
  );
  const before = Date.now();
  expect(
    await f
      .runtime({
        clock: { now: () => before },
        services: (_instance, _context, scope) =>
          Promise.resolve({
            ownership: "borrowed",
            value: {
              inspect(signal: AbortSignal, deadline: number, input: string) {
                expect(signal).toBe(scope.signal);
                expect(deadline).toBe(scope.deadline);
                expect(deadline).toBeGreaterThanOrEqual(before + 300);
                expect(deadline).toBeLessThanOrEqual(Date.now() + 300);
                expect(signal.aborted).toBe(false);
                return input;
              },
            },
          }),
      })
      .invoke(f.request),
  ).toMatchObject({ ok: true, result: "hello" });
}, 5000);

for (const source of [
  "() => new Promise(() => {})",
  "async () => { await Promise.resolve(); while(true) {} }",
  "() => ({ then() { while(true) {} } })",
])
  test(`deadline bounds pending promises and VM continuations: ${source}`, async () => {
    const f = fixture(source, { timeoutMs: 20 });
    expect(await f.runtime().invoke(f.request)).toMatchObject({
      ok: false,
      error: { code: "INVOCATION_TIMEOUT" },
    });
  }, 5000);

test("cancellation returns a typed failure and closes owned services", async () => {
  const f = fixture("() => new Promise(() => {})");
  const controller = new AbortController();
  let closes = 0;
  const pending = f
    .runtime({
      services: () =>
        Promise.resolve({
          ownership: "owned",
          value: {},
          close: () => {
            closes++;
            return Promise.resolve();
          },
        }),
    })
    .invoke(f.request, { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 10);
  try {
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "INVOCATION_CANCELLED" },
    });
    expect(closes).toBe(1);
  } finally {
    clearTimeout(timer);
  }
}, 5000);

for (const outcome of ["success", "rejected", "timeout", "cancelled"] as const)
  test(`cached state/process/network methods expire on ${outcome} without writes`, async () => {
    const controller = new AbortController();
    const f = fixture(
      `({ services }) => { services.retain(services); ${outcome === "success" ? 'return "hello"' : outcome === "rejected" ? 'throw Error("bad")' : "return new Promise(() => {})"}; }`,
    );
    let retained:
      | {
          state: { put(this: void): void };
          process: { run(): void };
          network: { send(): void };
        }
      | undefined;
    let cached: (() => void) | undefined;
    let writes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runtime = f.runtime({
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            state: Object.freeze({
              put: () => {
                writes++;
              },
            }),
            process: {
              run: () => {
                writes++;
              },
            },
            network: {
              send: () => {
                writes++;
              },
            },
            retain(services: NonNullable<typeof retained>) {
              retained = services;
              cached = services.state.put;
              if (outcome === "cancelled")
                timer = setTimeout(() => controller.abort(), 0);
            },
          },
        }),
    });
    try {
      const result = await runtime.invoke(f.request, {
        signal: controller.signal,
      });
      expect(result.ok).toBe(outcome === "success");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    for (const call of [
      () => retained!.state.put(),
      () => retained!.process.run(),
      () => retained!.network.send(),
      () => cached!(),
    ]) {
      expect(call).toThrow(ForgeFailure);
      try {
        call();
      } catch (error) {
        expect((error as ForgeFailure).error.code).toBe("SERVICE_EXPIRED");
      }
    }
    expect(writes).toBe(0);
  }, 5000);

test("async effects still need human admission and exact operation grants", async () => {
  const f = fixture(
    "async ({ services }) => { await Promise.resolve(); return services.write(); }",
    { effects: ["sample:write"] },
  );
  let opens = 0;
  let writes = 0;
  const runtime = f.runtime({
    services: (_name, _context, scope) => {
      opens++;
      expect(scope.effects).toEqual(["sample:write"]);
      return Promise.resolve({
        ownership: "borrowed",
        value: {
          write: () => {
            writes++;
            return "hello";
          },
        },
      });
    },
  });
  expect(await runtime.invoke(f.request)).toMatchObject({
    ok: false,
    error: { code: "GRANT_REQUIRED" },
  });
  expect(opens).toBe(0);
  expect(writes).toBe(0);
  grant(f.trust, f.block.digest, ["sample:write"]);
  expect(await runtime.invoke(f.request)).toMatchObject({ ok: true });
  expect(writes).toBe(1);
  f.trust.revoke("human", f.block.digest);
  expect(await runtime.invoke(f.request)).toMatchObject({
    ok: false,
    error: { code: "ADMISSION_REQUIRED" },
  });
  expect(writes).toBe(1);
}, 5000);

test("cancellation while opening a service closes a late owned handle", async () => {
  const f = fixture("({ input }) => input");
  const controller = new AbortController();
  let release!: (value: {
    ownership: "owned";
    value: object;
    close(): Promise<void>;
  }) => void;
  let closes = 0;
  const pending = f
    .runtime({
      services: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    })
    .invoke(f.request, { signal: controller.signal });
  controller.abort();
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_CANCELLED" },
  });
  release({
    ownership: "owned",
    value: {},
    close: () => {
      closes++;
      return Promise.resolve();
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(closes).toBe(1);
}, 5000);

test("settlement cancels and drains a process the handler did not await", async () => {
  const f = fixture(
    "({services,input}) => { services.process.run({kind:'resolved',path:'fake'}, [], {cwd:'/',env:{},timeoutMs:10000,maxOutputBytes:100}); return input; }",
  );
  let stopped = false;
  const port = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved" as const, path: "fake" }),
    run: (
      _executable: unknown,
      _args: readonly string[],
      options: import("../../../src/ports/process.ts").SpawnOptions,
    ) =>
      new Promise((resolve) => {
        options.signal!.addEventListener(
          "abort",
          () => {
            stopped = true;
            resolve({});
          },
          { once: true },
        );
      }),
  };
  const result = await f
    .runtime({
      services: () =>
        Promise.resolve({ ownership: "borrowed", value: { process: port } }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({ ok: true, result: "hello" });
  expect(stopped).toBe(true);
}, 5000);

test("a block that asks for tunnel and tool server slots gets the ordinary command limit", async () => {
  const f = fixture(
    "async ({services,input}) => { await services.process.run({kind:'resolved',path:'fake'}, [], {cwd:'/',env:{},tunnel:true,toolServer:true,timeoutMs:100,maxOutputBytes:100}); return input; }",
  );
  const asked: unknown[] = [];
  const port = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved" as const, path: "fake" }),
    run: (
      _: unknown,
      __: unknown,
      { tunnel, toolServer }: { tunnel?: boolean; toolServer?: boolean },
    ) => {
      asked.push(tunnel, toolServer);
      return Promise.resolve({});
    },
  };
  const services = () =>
    Promise.resolve({
      ownership: "borrowed" as const,
      value: { process: port },
    });
  expect(await f.runtime({ services }).invoke(f.request)).toMatchObject({
    ok: true,
  });
  expect(asked).toEqual([false, false]);
}, 5000);

test("revoking trust while an async handler waits prevents its next service write", async () => {
  const f = fixture(
    "async ({services}) => { await services.wait(); return services.write(); }",
    { effects: ["sample:write"] },
  );
  grant(f.trust, f.block.digest, ["sample:write"]);
  let writes = 0;
  const result = await f
    .runtime({
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            wait: () => {
              f.trust.revoke("human", f.block.digest);
              return Promise.resolve();
            },
            write: () => {
              writes++;
              return "written";
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "ADMISSION_REQUIRED" },
  });
  expect(writes).toBe(0);
}, 5000);

test("scoped services preserve slot enumeration and descriptors cannot leak raw methods", async () => {
  const f = fixture(
    "({services}) => { const put=Object.getOwnPropertyDescriptor(services.state,'put').value; services.retain(put); return Object.keys(services).sort().join(','); }",
  );
  let retained: (() => void) | undefined;
  let writes = 0;
  const result = await f
    .runtime({
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            state: Object.freeze({
              put: () => {
                writes++;
              },
            }),
            retain: (put: () => void) => {
              retained = put;
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({ ok: true, result: "retain,state" });
  expect(() => retained!()).toThrow(ForgeFailure);
  expect(writes).toBe(0);
}, 5000);

test("bound service methods stay revoked and shared class methods keep their receiver", async () => {
  class Client {
    readonly #value: string;
    constructor(value: string) {
      this.#value = value;
    }
    read() {
      return this.#value;
    }
  }
  const f = fixture(
    "({services}) => {services.retain(services.first.valueOf().read.bind(services.first.valueOf())); return services.first.read() + services.second.read() + services.first.read.bind(services.first)();}",
  );
  let bound: (() => string) | undefined;
  const result = await f
    .runtime({
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            first: new Client("a"),
            second: new Client("b"),
            retain: (fn: () => string) => {
              bound = fn;
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({ ok: true, result: "aba" });
  expect(() => bound!()).toThrow(ForgeFailure);
}, 5000);

test("legacy presence checks find provided and absent services and revoke after settlement", async () => {
  const f = fixture(
    "({services}) => { services.retain(services); return ('state' in services) && !('missing' in services) ? 'present' : 'missing'; }",
    {},
    true,
  );
  let retained: object | undefined;
  const result = await f
    .runtime({
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            state: {},
            retain: (client: object) => {
              retained = client;
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({ ok: true, result: "present" });
  expect(() => "state" in retained!).toThrow(ForgeFailure);
}, 5000);

test("forge-2367 an owned cleanup failure supplies the final observed error", async () => {
  const f = fixture("({ input }) => input");
  const startup = Error("Fixture isolation startup failure");
  const cleanup = Error("Fixture service close failure");
  const observed: unknown[] = [];
  const result = await f
    .runtime({
      isolation: { open: () => Promise.reject(startup) },
      services: () =>
        Promise.resolve({
          ownership: "owned",
          value: {},
          close: () => Promise.reject(cleanup),
        }),
      observeFailure: (error) => observed.push(error),
    })
    .invoke(f.request);
  expect(result).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "INTERNAL", message: "owned service cleanup failed" },
  });
  expect(observed, "forge-2367 observe the cleanup error").toEqual([cleanup]);
}, 5000);

test("failed process termination yields typed incomplete cleanup and still closes state", async () => {
  const f = fixture(
    "({services,input}) => { services.process.run({kind:'resolved',path:'fake'}, [], {cwd:'/',env:{},timeoutMs:10000,maxOutputBytes:100}); return input; }",
  );
  let closed = 0;
  const port = {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved" as const, path: "fake" }),
    run: (
      _executable: unknown,
      _args: readonly string[],
      options: import("../../../src/ports/process.ts").SpawnOptions,
    ) =>
      new Promise((_resolve, reject) => {
        options.signal!.addEventListener(
          "abort",
          () =>
            reject(
              Object.assign(new Error("tree failed"), {
                code: "TREE_KILL_FAILED",
              }),
            ),
          { once: true },
        );
      }),
  };
  expect(
    await f
      .runtime({
        services: () =>
          Promise.resolve({
            ownership: "owned",
            value: { process: port },
            close: () => {
              closed++;
              return Promise.resolve();
            },
          }),
      })
      .invoke(f.request),
  ).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "PROCESS_CLEANUP_FAILED" },
  });
  expect(closed).toBe(1);
}, 5000);

for (const offset of [-30_000, 30_000])
  test(`a shared invocation deadline survives a wall-clock step of ${offset} ms`, async () => {
    const wallNow = Date.now;
    const initialWall = wallNow();
    let wall = initialWall;
    let elapsed = 20;
    let steps = 0;
    const reads: string[] = [];
    const deadlines: number[] = [];
    const f = fixture("() => {}");
    const runtime = f.runtime({
      isolation: {
        open: () =>
          Promise.resolve({
            ok: true,
            handle: {
              ownership: "owned",
              close: () => Promise.resolve(),
              value: {
                run: ({ args, encode }) => {
                  const { input, deadline, services } = args as {
                    input: string;
                    deadline: number;
                    services: {
                      record(deadline: number): void;
                      advance(): void;
                      read(input: string): string;
                    };
                  };
                  services.record(deadline);
                  if (input === "exhaust") services.advance();
                  return encode(services.read(input));
                },
              },
            },
          }),
      },
      services: () => {
        Date.now = () => wall;
        wall = initialWall + offset;
        steps++;
        return Promise.resolve({
          ownership: "borrowed",
          value: {
            record: (deadline: number) => {
              deadlines.push(deadline - wall);
              wall += offset;
            },
            advance: () => {
              elapsed = 100;
            },
            read: (input: string) => {
              reads.push(input);
              return input;
            },
          },
        });
      },
    });
    const options = {
      signal: new AbortController().signal,
      deadline: { expiresAt: 100, now: () => elapsed },
    };
    try {
      const healthy = await runtime.invoke(f.request, options);
      elapsed = 80;
      const exhausted = await runtime.invoke(
        { ...f.request, input: "exhaust" },
        options,
      );
      expect({
        steps,
        reads,
        deadlines,
        healthy: healthy.ok,
        exhausted: exhausted.ok,
      }).toEqual({
        steps: 2,
        reads: ["hello"],
        deadlines: [80, 20],
        healthy: true,
        exhausted: false,
      });
      expect(exhausted).toMatchObject({
        error: { code: "INVOCATION_TIMEOUT" },
      });
    } finally {
      Date.now = wallNow;
    }
  }, 5000);

test("a non-finite inherited deadline is refused before provider preparation", async () => {
  const f = fixture("({input}) => input");
  let prepared = false;
  const runtime = f.runtime({
    services: () => {
      prepared = true;
      return Promise.resolve({ ownership: "borrowed", value: {} });
    },
  });
  expect(
    await runtime.invoke(f.request, {
      deadline: { expiresAt: NaN, now: () => 0 },
    }),
  ).toMatchObject({ error: { code: "INPUT_INVALID" } });
  expect(prepared).toBe(false);
}, 5000);

for (const start of [0, Date.UTC(2100, 0)])
  test(`an injected clock at ${start} does not cause a false evaluator timeout`, async () => {
    const f = fixture(
      "async ({ input }) => { await Promise.resolve(); return input; }",
      { timeoutMs: 1000 },
    );
    const result = await f
      .runtime({
        clock: { now: () => start },
      })
      .invoke(f.request);
    expect(result).toMatchObject({ ok: true, result: "hello" });
  }, 5000);

test("advancing an injected clock past the deadline ends a pending async block with INVOCATION_TIMEOUT", async () => {
  let now = 0;
  const f = fixture(
    "async ({ services }) => { await Promise.resolve(); services.advance(); return new Promise(() => {}); }",
    { timeoutMs: 60_000 },
  );
  const result = await f
    .runtime({
      clock: { now: () => now },
      limits: { timeoutMs: 60_000 },
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            advance() {
              now = 60_000;
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_TIMEOUT" },
  });
}, 5000);

test("an injected clock that moves back 50 days does not fail a pending async block", async () => {
  let now = 0;
  const f = fixture(
    "async ({ input, services }) => { await services.rewind(); return input; }",
    { timeoutMs: 1000 },
  );
  const result = await f
    .runtime({
      clock: { now: () => now },
      services: () =>
        Promise.resolve({
          ownership: "borrowed",
          value: {
            rewind() {
              now = -50 * 24 * 60 * 60 * 1000;
              return Promise.resolve();
            },
          },
        }),
    })
    .invoke(f.request);
  expect(result).toMatchObject({ ok: true, result: "hello" });
}, 5000);

test("cancellation while opening a service reports one redacted warning for a failing late close", async () => {
  const f = fixture("({ input }) => input");
  const controller = new AbortController();
  const secret = "secret-token-value /private/key/path";
  let closes = 0;
  const result = await f
    .runtime({
      drainServicePreparation: true,
      services: (_instance, _context, scope) =>
        new Promise((resolve) => {
          scope.signal.addEventListener(
            "abort",
            () =>
              resolve({
                ownership: "owned",
                value: {},
                close: () => {
                  closes++;
                  return Promise.reject(new Error(`boom ${secret}`));
                },
              }),
            { once: true },
          );
          queueMicrotask(() => controller.abort());
        }),
    })
    .invoke(f.request, { signal: controller.signal });
  expect(closes).toBe(1);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_CANCELLED" },
    warnings: [
      {
        code: "SERVICE_CLEANUP_FAILED",
        message: "owned service cleanup failed",
      },
    ],
  });
  expect(JSON.stringify(result.warnings)).not.toContain(secret);
}, 5000);

test("deadline while opening a service reports one warning for a failing late close", async () => {
  const f = fixture("({ input }) => input");
  let closes = 0;
  const result = await f
    .runtime({
      drainServicePreparation: true,
      limits: { timeoutMs: 20 },
      services: (_instance, _context, scope) =>
        new Promise((resolve) => {
          scope.signal.addEventListener(
            "abort",
            () =>
              resolve({
                ownership: "owned",
                value: {},
                close: () => {
                  closes++;
                  return Promise.reject(new Error("late deadline close boom"));
                },
              }),
            { once: true },
          );
        }),
    })
    .invoke(f.request);
  expect(closes).toBe(1);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_TIMEOUT" },
    warnings: [
      {
        code: "SERVICE_CLEANUP_FAILED",
        message: "owned service cleanup failed",
      },
    ],
  });
}, 5000);

test("cancellation while opening a service adds no warning when the late close succeeds", async () => {
  const f = fixture("({ input }) => input");
  const controller = new AbortController();
  let closes = 0;
  const result = await f
    .runtime({
      drainServicePreparation: true,
      services: (_instance, _context, scope) =>
        new Promise((resolve) => {
          scope.signal.addEventListener(
            "abort",
            () =>
              resolve({
                ownership: "owned",
                value: {},
                close: () => {
                  closes++;
                  return Promise.resolve();
                },
              }),
            { once: true },
          );
          queueMicrotask(() => controller.abort());
        }),
    })
    .invoke(f.request, { signal: controller.signal });
  expect(closes).toBe(1);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_CANCELLED" },
    warnings: [],
  });
}, 5000);

test("cancellation while opening a service does not close a borrowed late handle or warn", async () => {
  const f = fixture("({ input }) => input");
  const controller = new AbortController();
  let closes = 0;
  const borrowed = {
    ownership: "borrowed" as const,
    value: {},
    close: () => {
      closes++;
      return Promise.reject(new Error("must not be called"));
    },
  };
  const result = await f
    .runtime({
      drainServicePreparation: true,
      services: (_instance, _context, scope) =>
        new Promise((resolve) => {
          scope.signal.addEventListener("abort", () => resolve(borrowed), {
            once: true,
          });
          queueMicrotask(() => controller.abort());
        }),
    })
    .invoke(f.request, { signal: controller.signal });
  expect(closes).toBe(0);
  expect(result).toMatchObject({
    ok: false,
    error: { code: "INVOCATION_CANCELLED" },
    warnings: [],
  });
}, 5000);

test("cancellation while opening isolation with a failing late close observes it without unhandled rejection", async () => {
  const f = fixture("({ input }) => input");
  const controller = new AbortController();
  const lateError = new Error("late isolation close boom");
  const observed: unknown[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let release!: (value: {
    ok: true;
    handle: {
      ownership: "owned";
      value: { run(): string };
      close(): Promise<void>;
    };
  }) => void;
  let closes = 0;
  let openedIsolation!: () => void;
  const isoStarted = new Promise<void>((resolve) => {
    openedIsolation = resolve;
  });
  try {
    const pending = f
      .runtime({
        observeFailure: (error) => observed.push(error),
        isolation: {
          open: () => {
            openedIsolation();
            return new Promise((resolve) => {
              release = resolve;
            });
          },
        },
      })
      .invoke(f.request, { signal: controller.signal });
    await isoStarted;
    controller.abort();
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "INVOCATION_CANCELLED" },
      warnings: [],
    });
    release({
      ok: true,
      handle: {
        ownership: "owned",
        value: { run: () => "" },
        close: () => {
          closes++;
          return Promise.reject(lateError);
        },
      },
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(closes).toBe(1);
    expect(unhandled).toEqual([]);
    expect(observed).toHaveLength(2);
    expect(observed[1]).toBe(lateError);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}, 5000);
