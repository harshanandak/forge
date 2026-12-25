import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ATTENDED_CODE_LIFETIME_MS } from "../../src/assembly/approval.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { done } from "../blocks/memory/lib.ts";
import { reportFixture } from "../blocks/report/fixtures.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

setDefaultTimeout(30_000);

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

test.each([
  ["an error after the deadline reads as expired", true, new Error("late")],
  ["an error without text still settles", false, Object.create(null)],
] as const)("host code reader: %s", async (_name, expired, failure) => {
  await withoutAgentEnv(async () => {
    const started = Promise.withResolvers<void>();
    const deferred = Promise.withResolvers<string | undefined>();
    using f = reportFixture(undefined, {
      tty: () => ({ stdin: true, stderr: true }),
      confirm: () => Promise.resolve(false),
      code: () => {
        started.resolve();
        return deferred.promise;
      },
    });
    await f.withAssembly(async ({ assembly, options }) => {
      const clock = spyOn(performance, "now").mockReturnValue(0);
      try {
        const request = dispatch(
          assembly.catalog,
          "report.share",
          { mode: "on" },
          options,
        );
        await started.promise;
        if (expired) clock.mockReturnValue(ATTENDED_CODE_LIFETIME_MS);
        deferred.reject(failure);
        const outcome = await Promise.race([
          request.catch(() => "rejected"),
          Bun.sleep(2_000).then(() => "pending"),
        ]);
        expect(outcome).not.toBe("pending");
        if (expired)
          expect(outcome).toMatchObject({
            ok: false,
            error: {
              code: "APPROVAL_REQUIRED",
              message: "The sharing challenge expired.",
            },
          });
      } finally {
        clock.mockRestore();
      }
      expect(
        done(await dispatch(assembly.catalog, "report.sharing", {}, options)),
      ).toMatchObject({ enabled: false });
    });
  });
});
