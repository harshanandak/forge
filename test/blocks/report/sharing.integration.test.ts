import { runReportSender } from "../../../src/assembly/report-sender.ts";
import { expect, jest, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { typedConfirmation } from "#built-assembly";
import { decodeFieldReportBatch } from "../../../field-reports/src/contract.ts";
import { AGENT_MARKERS } from "../../../src/assembly/identity.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { digest } from "../../../src/core/trust/index.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { version } from "../../../src/version.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { setLevel } from "./debug-fixtures.ts";
import {
  type open,
  readDeviceReport,
  reportFixture as baseReportFixture,
  withDeviceReportState,
} from "./fixtures.ts";
import { keyFor, namespace, ok } from "./probes.ts";

setDefaultTimeout(30_000);

test.each(["CLI", "MCP"])(
  "%s refuses fabricated sharing consent",
  async (surface) => {
    using f = baseReportFixture(undefined, {
      tty: () => ({ stdin: false, stderr: false }),
      confirm: () => Promise.resolve(false),
    });
    const mcpConfig = { readOnly: false, expose: ["report.share"] };
    writeFileSync(
      f.config,
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {},
        mcp: mcpConfig,
      }),
    );
    await f.withAssembly(async ({ assembly, cli, options }) => {
      const mcp = createMcpHandlers(assembly.mcpCatalog, mcpConfig, options);
      const invoke = async (input: object) =>
        surface === "MCP"
          ? mcp.callTool("report_share", input)
          : (await cli(["report", "share", "--input", JSON.stringify(input)]))
              .envelope;
      const first = await invoke({ mode: "on" });
      const request = record(record(first?.result)?.request);
      const retry = await invoke({
        mode: "on",
        approval: {
          request: request?.id ?? "invented",
          quote: "yes",
          source: { harness: "cli", thread: "invented" },
        },
      });
      expect(retry?.ok).toBe(false);
      expect(first).toMatchObject({
        ok: false,
        error: {
          code: "APPROVAL_REQUIRED",
          retry: "never",
          message: "Sharing requires an attended terminal.",
          repair:
            "Only the owner can enable sharing. Ask them to run `forge report share on` in their own terminal.",
        },
      });
      expect(request).toBeUndefined();
      expect(record(retry?.result)?.request).toBeUndefined();
      expect(retry).toMatchObject({
        error: {
          code: surface === "MCP" ? "APPROVAL_REQUIRED" : "INPUT_INVALID",
        },
      });
      expect(existsSync(join(f.device, "trust.sqlite"))).toBe(false);
      expect(await rows(f)).toEqual([]);
    });
  },
);

type Fixture = ReturnType<typeof reportFixture>;
type Cli = Awaited<ReturnType<typeof open>>["cli"];
type CodePrompt = (ask: string, code: string) => Promise<string | undefined>;
function reportFixture(
  checkout?: string,
  code: CodePrompt = (_ask, code) => Promise.resolve(code),
) {
  return baseReportFixture(checkout, {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: () => Promise.resolve(false),
    code,
  });
}
async function person<T>(run: () => Promise<T>): Promise<T> {
  const previous = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of previous) delete process.env[key];
  try {
    return await run();
  } finally {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}
const sharing = "~builtin/forge-report-sharing-v2";
const fixtureSecret = "A".repeat(43);
const dayMs = 86_400_000;
const start = Date.UTC(2026, 11, 1);
const built = "../../../dist/src/";
const actor = { kind: "human", id: "fixture" } as const;
const markers = [
  "fixture-secret-value",
  "/home/albatross-observation/private.txt",
  "albatross-observation",
  "repo-privacy-fixture",
  "project-privacy-fixture",
];
const message = `Could not save the observation. Password: ${markers.join(" ")}`;
const rows = async (f: Fixture) =>
  (await readDeviceReport(f.device, sharing, "policy")).rows;
const share = (cli: Cli, mode: "on" | "off", approval?: unknown) =>
  cli(
    approval
      ? ["report", "share", "--input", JSON.stringify({ mode, approval })]
      : ["report", "share", "--mode", mode],
  );

async function consent(cli: Cli, mode: "on" | "off") {
  if (mode === "on") {
    const reply = await person(() => cli(["report", "share", "on"]));
    expect(ok(reply.envelope).enabled).toBe(true);
    return;
  }
  const first = await share(cli, mode);
  expect(first.envelope).toMatchObject({
    ok: false,
    error: { code: "APPROVAL_REQUIRED" },
  });
  const approval = approvalReply(first.envelope);
  const result = (await share(cli, mode, approval)).envelope;
  expect(ok(result).enabled).toBe(false);
}

async function payload(preview: Record<string, unknown>, now: number) {
  expect(typeof preview.body).toBe("string");
  const body = String(preview.body);
  const bytes = new TextEncoder().encode(body);
  expect(preview.byteCount).toBe(bytes.length);
  const encoded = await decodeFieldReportBatch(bytes, now);
  expect(body).toBe(encoded.body);
  return encoded.batch;
}

test("a filing committed before re-enabling stays out of the new consent revision", async () => {
  using f = reportFixture();
  const { StateOwner } = (await import(
    built + "core/state/index.js"
  )) as typeof import("../../../src/core/state/index.ts");
  await f.withAssembly(async ({ cli, call }) => {
    await consent(cli, "on");
    const enabled = await rows(f);
    await consent(cli, "off");
    await withDeviceReportState(f.device, async (state) => {
      const writer = (await state.open(true))!;
      const original = Reflect.get(StateOwner.prototype, "put");
      let committed = false;
      const primary = spyOn(StateOwner.prototype, "put").mockImplementation(
        function (this: InstanceType<typeof StateOwner>, ...args) {
          const written = original.apply(this, args);
          if (args[0] === namespace && !committed) {
            committed = true;
            const policy = enabled.find(({ key }) => key === "policy")!;
            writer.putMany(
              sharing,
              enabled.map(({ key, value }) => ({
                key,
                value:
                  key === "clock"
                    ? { ...(value as Record<string, unknown>), epoch: 3 }
                    : value,
                expectRevision: writer.get(sharing, key)?.revision ?? 0,
              })),
              actor,
              {
                private: [
                  {
                    key: "identity",
                    epoch: 3,
                    value: {
                      secret: fixtureSecret,
                      startDay: Math.floor(
                        (record(policy.value)?.consentAt as number) / dayMs,
                      ),
                    },
                  },
                ],
              },
            );
          }
          return written;
        },
      );
      try {
        expect(ok(await call("report.create", { message })).count).toBe(1);
        expect(committed).toBe(true);
        expect(writer.getPrivate(sharing, "pending")).toBeUndefined();
      } finally {
        primary.mockRestore();
      }
    });
    expect(ok(await call("report.create", { message })).count).toBe(2);
    await withDeviceReportState(f.device, async (state) => {
      expect(
        (await state.open(false))?.getPrivate(sharing, "pending")?.value,
      ).toBeArray();
    });
  });
});

test("daily delivery matches preview without local detail", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ call, cli }) => {
      await consent(cli, "on");
      ok(
        await call("report.create", {
          message,
          operation: "PrivateMarker",
          intent: "PrivateMarker",
          friction: "PrivateMarker",
          workaround: "PrivateMarker",
        }),
      );
      clock.mockReturnValue(start + dayMs);
      const preview = ok(await call("report.preview", {}));
      expect(preview.body).toBeString();
      let posted = "";
      await runReportSender(f.device, {
        now: Date.now(),
        env: {},
        post: {
          post: ({ body, day, digest }) => {
            posted = body;
            return Promise.resolve({ kind: "acknowledged", day, digest });
          },
        },
      });
      expect(preview.body).toBe(posted);
      expect(posted).not.toContain("PrivateMarker");
    });
  } finally {
    clock.mockRestore();
  }
});
test("preview discards its serialized payload if consent is revoked while the digest is pending", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ cli, call }) => {
      await consent(cli, "on");
      expect(
        ok(
          await call("report.create", { message, workaround: "PrivateMarker" }),
        ).count,
      ).toBe(1);
      clock.mockReturnValue(start + dayMs);
      expect(JSON.stringify(await rows(f))).not.toContain("PrivateMarker");
      expect(
        (await payload(ok(await call("report.preview", {})), Date.now()))
          .reports,
      ).toHaveLength(1);
      const approval = approvalReply((await share(cli, "off")).envelope);
      const original = crypto.subtle.digest.bind(crypto.subtle);
      const digest = spyOn(crypto.subtle, "digest").mockImplementationOnce(
        async (...args) => {
          expect(ok((await share(cli, "off", approval)).envelope).enabled).toBe(
            false,
          );
          return original(...args);
        },
      );
      try {
        expect(ok(await call("report.preview", {}))).toMatchObject({
          body: null,
          byteCount: 0,
        });
        expect(digest).toHaveBeenCalledTimes(1);
      } finally {
        digest.mockRestore();
      }
    });
  } finally {
    clock.mockRestore();
  }
});

test("preview returns a typed CLI error when a malformed oldest day hides a valid next day", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ cli, call }) => {
      await consent(cli, "on");
      for (const day of [start, start + dayMs]) {
        clock.mockReturnValue(day);
        expect(
          ok(await call("report.create", { message })).count,
        ).toBeGreaterThan(0);
      }
      clock.mockReturnValue(start + 2 * dayMs);
      await withDeviceReportState(f.device, async (state) => {
        const owner = (await state.open(true))!;
        const pending = owner.getPrivate(sharing, "pending")!;
        const [oldest, next] = pending.value as Record<string, unknown>[];
        expect(next?.rows).toHaveLength(1);
        owner.putMany(sharing, [], actor, {
          private: [
            {
              key: "pending",
              epoch: pending.epoch,
              value: [{ ...oldest, rows: null }, next],
            },
          ],
        });
      });
      const reply = await cli(["report", "preview"]);
      expect(reply.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Report preview data is invalid.",
        },
      });
      expect(reply.exitCode).toBe(1);
      expect(reply.envelope).not.toHaveProperty("result");
    });
  } finally {
    clock.mockRestore();
  }
});

test.each(["encoding", "final consent read"] as const)(
  "preview returns a path-free typed CLI error when %s fails",
  async (failure) => {
    using f = reportFixture();
    const { StateOwner } = (await import(
      built + "core/state/index.js"
    )) as typeof import("../../../src/core/state/index.ts");
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      await f.withAssembly(async ({ cli, call }) => {
        await consent(cli, "on");
        expect(ok(await call("report.create", { message })).count).toBe(1);
        clock.mockReturnValue(start + dayMs);
        const original = crypto.subtle.digest.bind(crypto.subtle);
        const storageError = Error(join(f.device, "records.sqlite"));
        const get = spyOn(StateOwner.prototype, "get");
        const digest = spyOn(crypto.subtle, "digest").mockImplementationOnce(
          async (...args) => {
            if (failure === "encoding") throw storageError;
            get.mockImplementationOnce(() => {
              throw storageError;
            });
            return original(...args);
          },
        );
        try {
          const reply = await cli(["report", "preview"]);
          expect(digest).toHaveBeenCalledTimes(1);
          expect(reply.envelope).toMatchObject({
            ok: false,
            error: {
              code: "UNAVAILABLE",
              message: "Report preview is unavailable.",
            },
          });
          expect(reply.exitCode).toBe(1);
          expect(reply.envelope).not.toHaveProperty("result");
          expect(JSON.stringify(reply)).not.toContain("records.sqlite");
        } finally {
          digest.mockRestore();
          get.mockRestore();
        }
      });
    } finally {
      clock.mockRestore();
    }
  },
);

test("approval-store I/O failures keep the error code and redact path-bearing diagnostics", async () => {
  using f = reportFixture();
  const { LocalState, StateUnavailable } = (await import(
    built + "assembly/state.js"
  )) as typeof import("../../../src/assembly/state.ts");
  const path = join(f.device, "trust.sqlite");
  await f.withAssembly(async ({ cli }) => {
    const open = spyOn(LocalState.prototype, "open").mockRejectedValueOnce(
      new StateUnavailable({
        kind: "unavailable",
        reason: `Private ACL verification failed for ${path}.`,
        remedy: "Check the device directory.",
      }),
    );
    try {
      const reply = await share(cli, "off");
      expect(reply.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Report sharing approval storage is unavailable.",
        },
      });
      expect(JSON.stringify(reply).includes("trust.sqlite")).toBe(false);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });
});

test.skipIf(process.platform === "win32")(
  "sharing status and preview refuse loose device-store permissions without changing modes",
  async () => {
    using f = reportFixture();
    const records = join(f.device, "records.sqlite");
    await f.withAssembly(async ({ call }) => {
      expect(ok(await call("report.create", { message })).count).toBe(1);
      for (const [path, mode, restored] of [
        [f.device, 0o755, 0o700],
        [records, 0o644, 0o600],
      ] as const) {
        chmodSync(path, mode);
        try {
          for (const op of ["report.sharing", "report.preview"]) {
            const refused = await call(op, {});
            expect(refused).toMatchObject({
              ok: false,
              error: { code: "UNAVAILABLE" },
            });
            expect(JSON.stringify(refused).includes("records.sqlite")).toBe(
              false,
            );
            expect(statSync(path).mode & 0o777).toBe(mode);
          }
        } finally {
          chmodSync(path, restored);
        }
      }
      expect(ok(await call("report.preview", {})).body).toBeNull();
    });
  },
);

test("preview documentation identifies the envelope field to extract for canonical bytes", () => {
  const readme = readFileSync(
    new URL("../../../src/blocks/report/README.md", import.meta.url),
    "utf8",
  );
  expect(readme).toContain("`result.body`");
  expect(readme).toContain("without a trailing newline");
});

test("fresh sharing reads are off, write-free, and show only an example", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(
    async ({ call, cli }) => {
      expect(ok(await call("report.sharing", {}))).toEqual({
        enabled: false,
        reason: "off",
        policyVersion: 2,
        confirmation: null,
        consentAt: null,
        revision: 0,
        lastSuccessfulBatchDay: null,
        nextEligibleAttempt: null,
      });
      expect(ok(await call("report.preview", {}))).toMatchObject({
        body: null,
        byteCount: 0,
        example: "Forge bug report; operation unknown; code unknown.",
      });
      expect(
        (await cli(["report", "share", "--mode", "on", "--dry-run"])).envelope,
      ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(existsSync(f.device)).toBe(false);
      expect(ok(await call("report.create", { message })).count).toBe(1);
      expect(await rows(f)).toEqual([]);
    },
    {
      env: {
        HOME: f.home,
        USERPROFILE: f.home,
        CI: "true",
        FORGE_REPORT_SHARING: "on",
      },
    },
  );
});

test("attended consent records its audit binding and allows relayed revocation", async () => {
  let challenge = "";
  using f = reportFixture(undefined, (ask, code) => {
    expect(ask).toContain("daily counts");
    expect(ask).toContain("https://field-reports.invalid");
    expect(ask).toContain("30 UTC days");
    expect(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u.test(code)).toBe(
      true,
    );
    challenge = code;
    return Promise.resolve(code.toLowerCase());
  });
  const mcpConfig = { readOnly: false, expose: ["report.share"] };
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: mcpConfig,
    }),
  );
  await f.withAssembly(async ({ assembly, call, cli, options }) => {
    await setLevel(cli, "debug");
    const result = await person(() => cli(["report", "share", "on"]));
    expect(ok(result.envelope)).toEqual({ enabled: true, revision: 1 });
    const status = ok(await call("report.sharing", {}));
    const saved = await readDeviceReport(f.device, sharing, "policy");
    const trust = new LocalState(join(f.device, "trust.sqlite"));
    try {
      const owner = (await trust.open(false))!;
      const namespace = "forge/core-approvals";
      const audit = owner.list(namespace);
      const attended = audit.find(
        ({ value }) => record(value)?.op === "report.share",
      )!;
      const evidence = record(attended.value);
      expect(evidence).toMatchObject({
        method: "attended-code",
        status: "used",
      });
      expect(saved.row?.value).toMatchObject({
        enabled: true,
        policyVersion: 2,
        confirmation: "attended-code",
        consentDigest: digest(
          JSON.stringify({
            binding: evidence?.binding,
            id: attended.key,
          }),
        ),
      });
      const consentAt = record(saved.row?.value)?.consentAt;
      expect(typeof consentAt).toBe("number");
      expect(status).toMatchObject({
        confirmation: "attended-code",
        consentAt,
      });
      expect(
        JSON.stringify([
          audit,
          owner.events(namespace),
          result,
          status,
          saved,
        ]).includes(challenge),
      ).toBe(false);
    } finally {
      await trust.close();
    }
    const mcp = createMcpHandlers(assembly.mcpCatalog, mcpConfig, options);
    const off = await mcp.callTool("report_share", { mode: "off" });
    if (off === undefined)
      throw new Error("MCP did not return a revocation envelope.");
    expect(off).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    expect(
      await mcp.callTool("report_share", {
        mode: "off",
        approval: approvalReply(off),
      }),
    ).toMatchObject({ ok: true, result: { enabled: false, revision: 2 } });
    expect(ok(await call("report.sharing", {}))).toMatchObject({
      enabled: false,
      revision: 2,
    });
    expect(
      (await rows(f))
        .filter(({ key }) => key !== "policy")
        .every(({ value }) => value === null),
    ).toBe(true);
    const debug = await readDeviceReport(
      f.device,
      "~builtin/forge-report-settings-v1",
      "settings",
    );
    expect(debug.row?.value).toMatchObject({ level: "debug" });
  });
});

test.each(["timer", "handoff", "abort"])(
  "queued sharing settles at %s without taking stdin",
  async (trigger) => {
    let atTerminal = () => {};
    using f = baseReportFixture(undefined, {
      tty: () => {
        atTerminal();
        return { stdin: true, stderr: true };
      },
      confirm: () => Promise.resolve(false),
    });
    await f.withAssembly(async ({ assembly, options }) => {
      await person(async () => {
        const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
        const input = new PassThrough();
        Object.defineProperty(process, "stdin", {
          configurable: true,
          value: input,
        });
        const output = spyOn(process.stderr, "write").mockReturnValue(true);
        const blocker = typedConfirmation("block.admit");
        const scheduled = Promise.withResolvers<number>();
        jest.useFakeTimers();
        const clock = spyOn(performance, "now").mockReturnValue(7);
        atTerminal = () => {
          clock.mockReturnValueOnce(0);
        };
        const timeout = globalThis.setTimeout;
        const lifetime = 60_000;
        const schedule = spyOn(globalThis, "setTimeout").mockImplementation(
          new Proxy(timeout, {
            apply(
              target,
              _receiver: unknown,
              [callback, delay, ...args]: [() => void, number?, ...unknown[]],
            ) {
              if (delay !== undefined && delay >= lifetime - 7)
                scheduled.resolve(delay);
              return target(callback, delay, ...args);
            },
          }),
        );
        const controller = new AbortController();
        const request = dispatch(
          assembly.catalog,
          "report.share",
          { mode: "on" },
          {
            ...options,
            signal: controller.signal,
          },
        );
        try {
          expect(await Promise.race([scheduled.promise, request])).toBe(
            lifetime - 7,
          );
          if (trigger === "abort") {
            controller.abort();
            expect(
              await Promise.race([request, nextTurn("pending")]),
            ).toMatchObject({
              error: { code: "INVOCATION_CANCELLED" },
            });
            expect(output).toHaveBeenCalledTimes(1);
            return;
          }
          clock.mockReturnValue(lifetime);
          if (trigger === "timer") {
            jest.advanceTimersByTime(lifetime - 7);
          } else {
            const pause = spyOn(input, "pause");
            input.emit("data", "no\n");
            input.unshift("buffered input");
            await blocker;
            expect(pause).toHaveBeenCalledTimes(1);
            expect(input.readableLength).toBe("buffered input".length);
          }
          expect(
            await Promise.race([request, nextTurn("pending")]),
          ).toMatchObject({
            error: {
              code: "APPROVAL_REQUIRED",
              message: "The sharing challenge expired.",
              repair: "Run `forge report share on` again to get a new code.",
            },
          });
          expect(output).toHaveBeenCalledTimes(1);
        } finally {
          input.destroy();
          await Promise.allSettled([request, blocker]);
          schedule.mockRestore();
          clock.mockRestore();
          jest.useRealTimers();
          output.mockRestore();
          Object.defineProperty(process, "stdin", stdin);
        }
      });
    });
  },
);

test("a correct code after expiry leaves sharing off and records no approval", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  using f = reportFixture(undefined, (_ask, code) => {
    clock.mockReturnValue(60_001);
    return Promise.resolve(code);
  });
  try {
    await f.withAssembly(async ({ cli }) => {
      const reply = await person(() => cli(["report", "share", "on"]));
      expect(reply.envelope).toMatchObject({
        ok: false,
        error: {
          code: "APPROVAL_REQUIRED",
          repair: "Run `forge report share on` again to get a new code.",
        },
      });
      expect(existsSync(join(f.device, "trust.sqlite"))).toBe(false);
      expect(await rows(f)).toEqual([]);
    });
  } finally {
    clock.mockRestore();
  }
});

test("agent-marked terminals and invalid answers never enable sharing", async () => {
  const different = (code: string) =>
    (code[0] === "0" ? "1" : "0") + code.slice(1);
  for (const answer of [
    different,
    () => "confirm report.share",
    () => undefined,
  ]) {
    const code = spyOn(
      {
        read: (_ask: string, challenge: string) =>
          Promise.resolve(answer(challenge)),
      },
      "read",
    );
    using f = reportFixture(undefined, code);
    await f.withAssembly(async ({ cli }) => {
      await person(async () => {
        process.env.FORGE_AGENT = "fixture-agent";
        expect((await share(cli, "on")).envelope).toMatchObject({
          ok: false,
          error: { code: "APPROVAL_REQUIRED" },
        });
        expect(code).not.toHaveBeenCalled();
        delete process.env.FORGE_AGENT;
        expect((await share(cli, "on")).envelope).toMatchObject({
          ok: false,
          error: { code: "APPROVAL_REQUIRED" },
        });
        expect(code).toHaveBeenCalledTimes(1);
      });
      expect(await rows(f)).toEqual([]);
    });
  }
});

test("DO_NOT_TRACK suppresses capture and preview without rewriting saved consent", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ cli }) => {
      await consent(cli, "on");
    });
    const saved = await rows(f);
    for (const value of ["1", "false", " "]) {
      await f.withAssembly(
        async ({ call }) => {
          expect(ok(await call("report.sharing", {}))).toMatchObject({
            enabled: true,
            reason: "do-not-track",
          });
          expect(
            ok(await call("report.create", { message })).count,
          ).toBeGreaterThan(0);
          expect(ok(await call("report.preview", {}))).toMatchObject({
            body: null,
            byteCount: 0,
          });
        },
        { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: value } },
      );
    }
    expect(await rows(f)).toEqual(saved);
    await f.withAssembly(
      async ({ call }) => {
        expect(ok(await call("report.sharing", {}))).toMatchObject({
          reason: "ready",
        });
        await call("report.create", { message });
        clock.mockReturnValue(start + dayMs);
        expect(
          (await payload(ok(await call("report.preview", {})), Date.now()))
            .reports[0]?.count,
        ).toBe(1);
      },
      { env: { HOME: f.home, USERPROFILE: f.home, DO_NOT_TRACK: "0" } },
    );
  } finally {
    clock.mockRestore();
  }
});

test("a checkout named forge previews only post-consent observations and fixed public fields", async () => {
  using f = reportFixture("forge");
  mkdirSync(join(f.root, ".git"));
  writeFileSync(
    join(f.root, ".forge", "project.json"),
    JSON.stringify({
      schema: 1,
      id: "7d7775a5-3784-4869-9eaf-369406fa2a45",
      name: markers[4],
    }),
  );
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.withAssembly(async ({ call, cli }) => {
      const old = ok(await call("report.create", { message, kind: "suggest" }));
      expect(old.count).toBe(1);
      clock.mockReturnValue(start + dayMs + 123);
      await consent(cli, "on");
      expect(ok(await call("report.preview", {})).body).toBeNull();
      for (const count of [2, 3])
        expect(
          ok(await call("report.create", { message, kind: "suggest" })),
        ).toMatchObject({ fingerprint: old.fingerprint, count });
      expect(ok(await call("report.preview", {})).body).toBeNull();
      clock.mockReturnValue(start + 2 * dayMs);
      const saved = await readDeviceReport(f.device, sharing, "policy");
      const preview = ok(await call("report.preview", {}));
      const batch = await payload(preview, Date.now());
      expect(batch).toMatchObject({
        schemaVersion: "forge.field-reports/1",
        day: "2026-12-02",
      });
      expect(batch.reports).toHaveLength(1);
      const { fingerprint, ...row } = batch.reports[0]!;
      expect(fingerprint).not.toBe(old.fingerprint);
      expect(row).toEqual({
        kind: "suggest",
        count: 2,
        firstSeen: "2026-12-02T00:00:00.000Z",
        lastSeen: "2026-12-02T00:00:00.000Z",
        forgeVersion: version,
        os: process.platform,
        harness: "cli",
        op: "unknown",
        code: "unknown",
        line: "Forge suggest report; operation unknown; code unknown.",
      });
      const status = ok(await call("report.sharing", {}));
      expect(JSON.stringify(status).includes(batch.installId)).toBe(false);
      expect(ok(await call("report.preview", {}))).toEqual(preview);
      expect(await readDeviceReport(f.device, sharing, "policy")).toEqual(
        saved,
      );
      for (const item of [status, preview, ...saved.rows, ...saved.events])
        for (const marker of markers)
          expect(JSON.stringify(item).includes(marker)).toBe(false);
    });
  } finally {
    clock.mockRestore();
  }
});

test("shared fingerprints resist guessed summaries while local dedupe and show keep their key", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const summaries = ["Review the Cedar plan", "Review the Birch plan"];
  const guesses = summaries.map(keyFor);
  const fingerprint = guesses[0]!;
  try {
    await f.withAssembly(async ({ call, cli }) => {
      await consent(cli, "on");
      for (const count of [1, 2])
        expect(
          ok(await call("report.create", { message: summaries[0] })),
        ).toMatchObject({ fingerprint, count });
      clock.mockReturnValue(start + dayMs);
      const preview = ok(await call("report.preview", {}));
      const batch = await payload(preview, Date.now());
      expect(batch.reports).toHaveLength(1);
      expect(batch.reports[0]).toMatchObject({ count: 2 });
      expect(ok(await call("report.show", { fingerprint }))).toMatchObject({
        report: { count: 2, fingerprint, summary: summaries[0] },
      });
      expect(
        batch.reports.some((row) => guesses.includes(row.fingerprint)),
        "recipient-side public hashes of guessed summaries match no shared row",
      ).toBe(false);
    });
  } finally {
    clock.mockRestore();
  }
});

test("identity rotates on the UTC boundary and revocation discards pending data", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start + dayMs / 2);
  try {
    await f.withAssembly(async ({ call, cli }) => {
      await consent(cli, "on");
      const file = () => call("report.create", { message: "Check the clock" });
      const preview = () => call("report.preview", {}).then(ok);
      await file();
      clock.mockReturnValue(start + dayMs);
      const first = await payload(await preview(), Date.now());
      clock.mockReturnValue(start + 29 * dayMs + dayMs - 1);
      expect((await preview()).body).toBeNull();
      await file();
      clock.mockReturnValue(start + 30 * dayMs);
      const before = await preview();
      const original = await payload(before, Date.now());
      expect(original.reports[0]?.fingerprint).toBe(
        first.reports[0]?.fingerprint,
      );
      await file();
      expect(await preview()).toEqual(before);
      const recent = await rows(f);
      clock.mockReturnValue(start + 29 * dayMs);
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        reason: "clock",
      });
      await file();
      expect(await rows(f)).toEqual(recent);
      clock.mockReturnValue(start + 37 * dayMs);
      const rotated = await payload(await preview(), Date.now());
      expect(rotated.installId).not.toBe(original.installId);
      expect(rotated.reports[0]?.fingerprint).not.toBe(
        original.reports[0]?.fingerprint,
      );
      expect(rotated.reports[0]?.count).toBe(1);
      await consent(cli, "off");
      expect((await preview()).body).toBeNull();
      await consent(cli, "on");
      await file();
      clock.mockReturnValue(start + 38 * dayMs);
      const enabledAgain = await payload(await preview(), Date.now());
      expect([original.installId, rotated.installId]).not.toContain(
        enabledAgain.installId,
      );
      expect(enabledAgain.reports[0]?.fingerprint).not.toBe(
        rotated.reports[0]?.fingerprint,
      );
      expect(enabledAgain.reports[0]?.count).toBe(1);
      const local = await readDeviceReport(
        f.device,
        namespace,
        keyFor("Check the clock"),
      );
      expect(local.row?.value).toMatchObject({ count: 5 });
    });
  } finally {
    clock.mockRestore();
  }
});

test("malformed or unsupported policy remains off", async () => {
  const oldConsent = {
    enabled: true,
    policyVersion: 1,
    origin: "https://field-reports.invalid",
    consentAt: start,
    consentDigest: `sha256:${"a".repeat(64)}`,
  };
  for (const value of [
    { enabled: true },
    { enabled: true, policyVersion: 999 },
    oldConsent,
    { ...oldConsent, policyVersion: 2 },
  ]) {
    using f = reportFixture();
    f.configure({ report: { source: { builtin: "forge/report" } } });
    await withDeviceReportState(f.device, async (state) => {
      (await state.open(true))!.putMany(
        sharing,
        [{ key: "policy", value, expectRevision: 0 }],
        actor,
        {
          private: [
            {
              key: "identity",
              epoch: 1,
              value: { secret: fixtureSecret, startDay: start / dayMs },
            },
          ],
        },
      );
    });
    const original = await rows(f);
    await f.withAssembly(async ({ call }) => {
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        enabled: false,
        reason: "off",
        confirmation: null,
        consentAt: null,
      });
      expect(ok(await call("report.create", { message })).count).toBe(1);
      expect(ok(await call("report.preview", {})).body).toBeNull();
    });
    expect(await rows(f)).toEqual(original);
  }
});

test("dispatched ops ride preview usage counts and revocation purges them", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const usageSlot = async () =>
    withDeviceReportState(
      f.device,
      async (state) =>
        (await state.open(false))?.getPrivate(sharing, "usage")?.value,
    );
  try {
    await f.withAssembly(async ({ call, cli }) => {
      expect(ok(await call("report.create", { message })).count).toBe(1);
      expect(await usageSlot()).toBeUndefined();
      await consent(cli, "on");
      expect(ok(await call("report.create", { message })).count).toBe(2);
      expect(await usageSlot()).toEqual([
        { day: start / dayMs, opCounts: { "report.create": 1 } },
      ]);
      clock.mockReturnValue(start + dayMs);
      const batch = await payload(
        ok(await call("report.preview", {})),
        Date.now(),
      );
      expect(batch.usage).toEqual({
        day: "2026-12-01",
        opCounts: { "report.create": 1 },
      });
      await consent(cli, "off");
      expect(await usageSlot()).toBeUndefined();
      await consent(cli, "on");
      expect(ok(await call("report.create", { message })).count).toBe(3);
      clock.mockReturnValue(start + 2 * dayMs);
      const rebuilt = await payload(
        ok(await call("report.preview", {})),
        Date.now(),
      );
      expect(rebuilt.usage).toEqual({
        day: "2026-12-02",
        opCounts: { "report.create": 1 },
      });
    });
  } finally {
    clock.mockRestore();
  }
});

test("read operations leave sharing state unchanged while sharing is on", async () => {
  using f = reportFixture();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const savedState = () =>
    withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(false))!;
      return JSON.stringify([
        owner.list(sharing),
        owner.getPrivate(sharing, "pending"),
        owner.getPrivate(sharing, "usage"),
        owner.getPrivate(sharing, "frozen"),
      ]);
    });
  try {
    await f.withAssembly(async ({ call, cli }) => {
      await consent(cli, "on");
      const filed = ok(await call("report.create", { message }));
      const saved = await savedState();
      expect(
        ok(await call("report.show", { fingerprint: filed.fingerprint }))
          .report,
      ).toMatchObject({ count: 1, fingerprint: filed.fingerprint });
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        enabled: true,
      });
      expect(ok(await call("report.preview", {})).body).toBeNull();
      expect(await savedState()).toBe(saved);
    });
  } finally {
    clock.mockRestore();
  }
});

test("MCP exposes sharing reads and guards the consent write", async () => {
  using f = reportFixture();
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: {
        readOnly: true,
        expose: ["report.share", "report.sharing", "report.preview"],
      },
    }),
  );
  await f.withAssembly(async ({ assembly, options }) => {
    const mcp = createMcpHandlers(
      assembly.mcpCatalog,
      {
        readOnly: true,
        expose: ["report.share", "report.sharing", "report.preview"],
      },
      options,
    );
    const names = mcp.listTools().map(({ name }) => name);
    expect(names).toContain("report_sharing");
    expect(names).toContain("report_preview");
    expect(names).not.toContain("report_share");
    expect(await mcp.callTool("report_sharing", {})).toMatchObject({
      ok: true,
      result: { enabled: false, reason: "off" },
    });
    expect(await mcp.callTool("report_preview", {})).toMatchObject({
      ok: true,
      result: { body: null, byteCount: 0 },
    });
    expect(await rows(f)).toEqual([]);
  });
});

import { requireSignature } from "../../fixtures/require-signature.ts";
test("signed report sharing replaces the typed code and leaves withdrawal available", async () => {
  using f = reportFixture();
  const sign = requireSignature(f.device, f.root);
  await f.withAssembly(async ({ cli }) => {
    const refusal = (await person(() => share(cli, "on"))).envelope;
    const approval = await sign(refusal);
    expect(ok((await share(cli, "on", approval)).envelope).enabled).toBe(true);
    expect(ok((await cli(["report", "sharing"])).envelope).confirmation).toBe(
      "signed",
    );
    await consent(cli, "off");
  });
}, 30000);
