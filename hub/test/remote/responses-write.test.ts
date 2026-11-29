import { expect, mock, test } from "bun:test";
import type { HubResult } from "../../src/contract/core.ts";
import { ASK_DELIVERY_PENDING } from "../../src/contract/mcp.ts";
import { operation } from "../../src/remote/responses.ts";
import { denied, fail, ok } from "./mcp-wire.ts";

test("H1 operation adds only supplied success warnings", async () => {
  const log = { info: mock(), warn: mock(), error: mock() };
  const caller = { tokenId: "tok_a" },
    input = { sessionId: "ses_a" };
  const output = { askId: "ask_a" };
  const error = fail("PERMIT_REQUIRED");
  const validate = (value: unknown): value is typeof input => value === input;
  const run = mock<() => HubResult<typeof output>>(() => ({
    ok: true,
    value: output,
  }));
  const warns = mock((_value: typeof output, _input: typeof input) => [
    ASK_DELIVERY_PENDING,
  ]);
  const dispatch = Reflect.apply(
    operation<typeof caller, typeof input, typeof output>,
    undefined,
    [log, "hub.ask", validate, run, warns],
  ) as ReturnType<typeof operation<typeof caller, typeof input, typeof output>>;
  const signal = new AbortController().signal;
  expect<unknown>(await dispatch(caller, input, signal)).toEqual({
    ...ok("hub.ask", output),
    warnings: [ASK_DELIVERY_PENDING],
  });
  run.mockReturnValue({
    ok: false,
    error: { ...error, code: "PERMIT_REQUIRED", retry: "never" },
  });
  expect<unknown>(await dispatch(caller, input, signal)).toEqual(
    denied(error, "hub.ask"),
  );
  expect(warns.mock.calls).toEqual([[output, input]]);
}, 1_000);
