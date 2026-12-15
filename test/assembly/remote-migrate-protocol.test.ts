import { expect, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { request } from "../../src/assembly/remote-migrate-protocol.ts";

const endpoint = {
  origin: "https://serve.test",
  project: "proj",
  adminToken: "admin-secret",
};

const failureFrom = async (response: Response): Promise<unknown> => {
  const fetcher = (() => Promise.resolve(response)) as unknown as typeof fetch;
  return request(endpoint, fetcher, undefined, "export", "POST").then(
    () => undefined,
    (error: unknown) => error,
  );
};

test("a non-2xx reply without a structured error is unavailable", async () => {
  const failure = await failureFrom(
    Response.json({ value: {} }, { status: 502 }),
  );
  expect(failure).toBeInstanceOf(ForgeFailure);
  expect((failure as ForgeFailure).error.code).toBe("UNAVAILABLE");
  expect(JSON.stringify(failure)).not.toContain(endpoint.adminToken);
}, 20_000);

test("a non-2xx structured error is read before the status fallback", async () => {
  const failure = await failureFrom(
    Response.json(
      {
        ok: false,
        error: {
          code: "AUTH_INVALID",
          message: "The admin token was refused",
          retry: "never",
        },
      },
      { status: 401 },
    ),
  );
  expect(failure).toBeInstanceOf(ForgeFailure);
  expect((failure as ForgeFailure).error).toMatchObject({
    code: "AUTH_INVALID",
    message: "The admin token was refused",
  });
}, 20_000);
