import { expect, setDefaultTimeout, test } from "bun:test";
import { streamSender } from "../../src/assembly/stream-sender.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { EPOCH_CHANGED, type StreamItem } from "../../src/contract/stream.ts";
import { entry } from "../assembly/cloud-fixture.ts";

setDefaultTimeout(10000);

const item: StreamItem = {
  scope: "project",
  block: "io.example/test",
  name: "events",
  device: "me",
  sequence: 1,
  author: "owner",
  body: "null",
  kind: "log",
};

function make(
  status: number,
  value: Record<string, unknown>,
  device = "me",
  includeToken?: (token: string) => Record<string, unknown>,
) {
  const key = entry(Date.now(), { device });
  return {
    token: key.token,
    sender: streamSender({
      key,
      credentials: { lookup: () => key },
      now: Date.now,
      http: {
        origin: key.origin,
        project: key.project,
        stream() {
          return Promise.resolve({
            status,
            value: includeToken ? includeToken(key.token) : value,
          });
        },
      },
    }),
  };
}

for (const message of [
  "The project is held for migration",
  "The restored project is stopped",
  "The project is stopped",
])
  test(`treats ${message} as a safe wait without dropping edits`, async () => {
    const { sender } = make(409, {
      ok: false,
      error: { code: "INPUT_CONFLICT", message, retry: "never" },
    });
    const caught = await sender
      .appendIfEpoch("e1", [item])
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ForgeFailure);
    expect((caught as ForgeFailure).error).toEqual({
      code: "UNAVAILABLE",
      message,
      retry: "safe",
    });
  });

test("preserves storage limit exceeded and strips leaked tokens", async () => {
  const { sender } = make(503, {
    ok: false,
    error: {
      code: "STORAGE_LIMIT_EXCEEDED",
      message: "Home stream change byte limit",
      retry: "never",
    },
  });
  const caught = await sender
    .appendIfEpoch("e1", [item])
    .catch((e: unknown) => e);
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "Home stream change byte limit",
    retry: "never",
  });
  const leaked = make(503, {}, "me", (token) => ({
    ok: false,
    error: {
      code: "STORAGE_LIMIT_EXCEEDED",
      message: `full ${token}`,
      retry: "never",
    },
  }));
  const scrubbed = await leaked.sender
    .appendIfEpoch("e1", [item])
    .catch((e: unknown) => e);
  expect((scrubbed as ForgeFailure).error).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "Home stream storage is full",
    retry: "never",
  });
});

test("preserves epoch changed and invalid edit refusals and strips leaked tokens", async () => {
  const changed = make(400, {
    ok: false,
    error: { code: "INPUT_INVALID", message: EPOCH_CHANGED, retry: "never" },
  });
  await expect(changed.sender.appendIfEpoch("e1", [item])).rejects.toThrow(
    EPOCH_CHANGED,
  );
  const bad = make(400, {
    ok: false,
    error: {
      code: "INPUT_INVALID",
      message: "Deleted stream item cannot carry a body",
      retry: "never",
    },
  });
  const caught = await bad.sender
    .appendIfEpoch("e1", [item])
    .catch((e: unknown) => e);
  expect((caught as ForgeFailure).error).toEqual({
    code: "INPUT_INVALID",
    message: "Deleted stream item cannot carry a body",
    retry: "never",
  });
  const leaked = make(400, {}, "me", (token) => ({
    ok: false,
    error: { code: "INPUT_INVALID", message: token, retry: "never" },
  }));
  const scrubbed = await leaked.sender
    .appendIfEpoch("e1", [item])
    .catch((e: unknown) => e);
  expect((scrubbed as ForgeFailure).error).toEqual({
    code: "INPUT_INVALID",
    message: "Home rejected stream edit as invalid",
    retry: "never",
  });
});

for (const [status, value] of [
  [
    409,
    {
      ok: true,
      error: {
        code: "INPUT_CONFLICT",
        message: "The project is held for migration",
      },
    },
  ],
  [
    409,
    { ok: false, error: { code: "INPUT_CONFLICT", message: "Other conflict" } },
  ],
  [418, { ok: false, error: { code: "OTHER", message: "teapot" } }],
  [503, { ok: false }],
  [400, { ok: false, error: { code: "OTHER", message: EPOCH_CHANGED } }],
] as const)
  test(`maps unknown ${status} answer to unavailable`, async () => {
    const { sender } = make(status, value);
    const caught = await sender
      .appendIfEpoch("e1", [item])
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ForgeFailure);
    expect((caught as ForgeFailure).error.code).toBe("UNAVAILABLE");
    expect((caught as ForgeFailure).error.retry).toBe(
      status >= 500 ? "reconcile_first" : "never",
    );
  });

test("epoch allows empty string for fresh home and rejects missing or non-string epoch", async () => {
  const empty = make(200, {
    ok: true,
    value: { restart: false, changes: [], next: { epoch: "", txSeq: 0 } },
  });
  expect(await empty.sender.epoch()).toBe("");
  for (const value of [
    { ok: true, value: { restart: false, changes: [] } },
    { ok: true, value: { next: { epoch: 123, txSeq: 0 } } },
    { ok: true, value: { next: { epoch: null, txSeq: 0 } } },
  ])
    await expect(make(200, value).sender.epoch()).rejects.toThrow(
      "Missing home epoch",
    );
});

test("appendIfEpoch sends empty expectedEpoch for initial unbound append", async () => {
  const key = entry(Date.now(), { device: "me" });
  const sent: unknown[] = [];
  const sender = streamSender({
    key,
    credentials: { lookup: () => key },
    now: Date.now,
    http: {
      origin: key.origin,
      project: key.project,
      stream(_token, _op, body) {
        sent.push(body);
        return Promise.resolve({
          status: 200,
          value: {
            ok: true,
            value: [
              {
                device: "me",
                sequence: 1,
                epoch: "e-new",
                txSeq: 1,
                revision: 0,
              },
            ],
          },
        });
      },
    },
  });
  expect(await sender.appendIfEpoch("", [item])).toEqual([
    { device: "me", sequence: 1, epoch: "e-new", txSeq: 1, revision: 0 },
  ]);
  expect(sent).toEqual([
    {
      expectedEpoch: "",
      items: [
        {
          scope: item.scope,
          author: item.author,
          block: item.block,
          name: item.name,
          sequence: item.sequence,
          body: item.body,
          kind: item.kind,
        },
      ],
    },
  ]);
});
