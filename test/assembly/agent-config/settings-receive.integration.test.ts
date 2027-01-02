import { expect, setDefaultTimeout, test } from "bun:test";
import {
  SETTINGS_BUNDLE_BYTES,
  settingsPrefix,
} from "../../../src/assembly/agent-config/settings-carrier.ts";
import {
  decodeSettingsReply,
  exchangeAbort,
  receiveBundle,
  SETTINGS_ERRORS,
} from "../../../src/assembly/agent-config/settings-receive.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { digest } from "../../../src/core/trust/index.ts";

setDefaultTimeout(10_000);

const FAKE_TOKEN = ["gh", "p_", "AbCdEfGhIjKlMnOpQrStUvWxYz", "012345"].join(
  "",
);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BRANCH = "refs/heads/main";

function frame(meta: object, body: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([
    Buffer.from(`${settingsPrefix}${JSON.stringify(meta)}\n`),
    body,
  ]);
}

function serveBundle(
  commit: string,
  branch: string,
  body: Buffer,
  chunkSize = MESSAGE_BYTES - 1024,
) {
  const sum = digest(body);
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    exchange: (request: Uint8Array): Promise<Uint8Array> => {
      calls++;
      const parts = Buffer.from(request)
        .toString("utf8")
        .slice(settingsPrefix.length)
        .split(" ");
      const off = Number(parts[1]);
      return Promise.resolve(
        frame(
          { commit, branch, digest: sum, size: body.length },
          body.subarray(off, off + chunkSize),
        ),
      );
    },
  };
}

test("decodes valid error, unchanged, and bundle replies", () => {
  expect(SETTINGS_ERRORS.off).toBeTruthy();
  expect(SETTINGS_ERRORS.secret).toBeTruthy();
  expect(decodeSettingsReply(frame({ error: "off" }))).toEqual({
    error: "off",
    files: [],
  });
  const redacted = decodeSettingsReply(
    frame({ error: "secret", files: [`instructions/${FAKE_TOKEN}.md`] }),
  );
  expect(redacted).toBeDefined();
  if (redacted && "error" in redacted) {
    expect(redacted.error).toBe("secret");
    expect(redacted.files).toHaveLength(1);
    expect(redacted.files[0]).not.toContain(FAKE_TOKEN);
  }
  expect(
    decodeSettingsReply(frame({ same: true, commit: SHA_A, branch: BRANCH })),
  ).toEqual({ same: true, commit: SHA_A, branch: BRANCH });
  const piece = Buffer.from("bundle-bytes");
  const sum = digest(piece);
  const decoded = decodeSettingsReply(
    frame(
      { commit: SHA_A, branch: BRANCH, digest: sum, size: piece.length },
      piece,
    ),
  );
  expect(decoded).toBeDefined();
  if (decoded && "piece" in decoded) {
    expect(decoded.commit).toBe(SHA_A);
    expect(decoded.branch).toBe(BRANCH);
    expect(decoded.digest).toBe(sum);
    expect(decoded.size).toBe(piece.length);
    expect(Buffer.from(decoded.piece)).toEqual(piece);
  }
});

test("rejects malformed, oversized, duplicate-key, and unexpected-field replies", () => {
  const sum = digest(Buffer.from("x"));
  const badReplies: Uint8Array[] = [
    Buffer.alloc(MESSAGE_BYTES + 1),
    Buffer.from(`${settingsPrefix}{"error":"off"}`),
    Buffer.concat([
      Buffer.from(settingsPrefix),
      Buffer.alloc(1024, 0x20),
      Buffer.from("\n"),
    ]),
    Buffer.concat([
      Buffer.from(settingsPrefix),
      Buffer.from([0xff, 0xfe, 0x0a]),
    ]),
    Buffer.from(`other/1 {"error":"off"}\n`),
    Buffer.from(`${settingsPrefix}not-json\n`),
    Buffer.from(`${settingsPrefix}{"error":"off","error":"failed"}\n`),
    Buffer.from(`${settingsPrefix}[]\n`),
    frame({ error: "unknown" }),
    frame({ error: "off", extra: 1 }),
    frame({ error: "off" }, Buffer.from("junk")),
    frame({ error: "secret", files: "a.md" }),
    frame({ error: "secret", files: Array.from({ length: 11 }, () => "a") }),
    frame({ error: "secret", files: [1] }),
    frame({ same: true, commit: "bad", branch: BRANCH }),
    frame({ same: true, commit: SHA_A, branch: "refs/tags/v1" }),
    frame({ same: true, commit: SHA_A, branch: `${BRANCH} x` }),
    frame({ same: true, commit: SHA_A, branch: BRANCH, extra: 1 }),
    frame({ same: true, commit: SHA_A, branch: BRANCH }, Buffer.from("x")),
    frame(
      {
        commit: SHA_A,
        branch: BRANCH,
        digest: sum,
        size: SETTINGS_BUNDLE_BYTES + 1,
      },
      Buffer.from("x"),
    ),
    frame(
      { commit: SHA_A, branch: BRANCH, digest: sum, size: 10 },
      Buffer.alloc(11),
    ),
    frame(
      { commit: SHA_A, branch: BRANCH, digest: sum, size: 10 },
      Buffer.alloc(0),
    ),
    frame(
      { commit: SHA_A, branch: BRANCH, digest: "sha256:bad", size: 1 },
      Buffer.from("x"),
    ),
    frame(
      { commit: SHA_A, branch: BRANCH, digest: sum, size: 1, extra: true },
      Buffer.from("x"),
    ),
  ];
  for (const raw of badReplies)
    expect(decodeSettingsReply(raw)).toBeUndefined();
});

test("exchangeAbort rejects already-aborted and in-flight aborts and returns normal replies", async () => {
  const ready = new AbortController();
  const ok = await exchangeAbort(
    { exchange: () => Promise.resolve(Buffer.from("ok")) },
    Buffer.from("req"),
    ready.signal,
  );
  expect(Buffer.from(ok).toString()).toBe("ok");

  const already = new AbortController();
  already.abort(new Error("boom"));
  await expect(
    exchangeAbort(
      { exchange: () => Promise.resolve(Buffer.from("ok")) },
      Buffer.from("req"),
      already.signal,
    ),
  ).rejects.toThrow("boom");

  const nonError = new AbortController();
  nonError.abort("stopped");
  await expect(
    exchangeAbort(
      { exchange: () => Promise.resolve(Buffer.from("ok")) },
      Buffer.from("req"),
      nonError.signal,
    ),
  ).rejects.toThrow("aborted");

  const inflight = new AbortController();
  const pending = exchangeAbort(
    { exchange: () => new Promise<Uint8Array>(() => {}) },
    Buffer.from("req"),
    inflight.signal,
  );
  inflight.abort(new Error("cancelled"));
  await expect(pending).rejects.toThrow("cancelled");
});

test("receiveBundle assembles multi-piece replies and handles unchanged replies", async () => {
  const body = Buffer.from("0123456789".repeat(20));
  const server = serveBundle(SHA_A, BRANCH, body, 64);
  const ctrl = new AbortController();
  const received = await receiveBundle(server, SHA_B, ctrl.signal, ctrl.signal);
  expect(server.calls).toBeGreaterThan(1);
  expect(received).toEqual({
    same: false,
    commit: SHA_A,
    branch: BRANCH,
    body,
  });

  const same = await receiveBundle(
    {
      exchange: () =>
        Promise.resolve(frame({ same: true, commit: SHA_A, branch: BRANCH })),
    },
    SHA_A,
    ctrl.signal,
    ctrl.signal,
  );
  expect(same).toEqual({ same: true, commit: SHA_A, branch: BRANCH });
});

test("receiveBundle refuses mismatched, changed, overflowing, secret, error, and aborted transfers", async () => {
  const body = Buffer.from("0123456789".repeat(20));
  const sum = digest(body);
  const active = new AbortController();

  await expect(
    receiveBundle(
      {
        exchange: () =>
          Promise.resolve(frame({ same: true, commit: SHA_A, branch: BRANCH })),
      },
      undefined,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/does not match/i);

  await expect(
    receiveBundle(
      {
        exchange: () =>
          Promise.resolve(frame({ same: true, commit: SHA_B, branch: BRANCH })),
      },
      SHA_A,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/does not match/i);

  await expect(
    receiveBundle(
      {
        exchange: () =>
          Promise.resolve(
            frame({
              same: true,
              commit: SHA_A,
              branch: `refs/heads/${FAKE_TOKEN}`,
            }),
          ),
      },
      SHA_A,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/secret/i);

  await expect(
    receiveBundle(
      {
        exchange: () =>
          Promise.resolve(
            frame({ error: "secret", files: [`a/${FAKE_TOKEN}`] }),
          ),
      },
      SHA_A,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/Secret found in the settings history to be sent: /);

  await expect(
    receiveBundle(
      { exchange: () => Promise.resolve(Buffer.from("invalid")) },
      SHA_A,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/invalid/i);

  await expect(
    receiveBundle(
      serveBundle(SHA_A, BRANCH, body, 1),
      SHA_B,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/too many/i);

  let swap = 0;
  await expect(
    receiveBundle(
      {
        exchange: () => {
          swap++;
          return Promise.resolve(
            frame(
              {
                commit: swap === 1 ? SHA_A : SHA_B,
                branch: BRANCH,
                digest: sum,
                size: body.length,
              },
              body.subarray(0, 64),
            ),
          );
        },
      },
      SHA_B,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/changed/i);

  let grow = 0;
  await expect(
    receiveBundle(
      {
        exchange: () => {
          grow++;
          return Promise.resolve(
            frame(
              { commit: SHA_A, branch: BRANCH, digest: sum, size: 10 },
              Buffer.alloc(grow === 1 ? 6 : 6),
            ),
          );
        },
      },
      SHA_B,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/exceed/i);

  const tampered = Buffer.from(body);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
  await expect(
    receiveBundle(
      {
        exchange: () =>
          Promise.resolve(
            frame(
              {
                commit: SHA_A,
                branch: BRANCH,
                digest: sum,
                size: tampered.length,
              },
              tampered,
            ),
          ),
      },
      SHA_B,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/digest/i);

  const server = serveBundle(SHA_A, BRANCH, body, 64);
  await expect(
    receiveBundle(
      {
        exchange: (req) =>
          server.calls >= 1
            ? Promise.reject(new Error("cut"))
            : server.exchange(req),
      },
      SHA_B,
      active.signal,
      active.signal,
    ),
  ).rejects.toThrow(/stopped/i);

  const cancelled = new AbortController();
  cancelled.abort();
  await expect(
    receiveBundle(
      { exchange: () => Promise.resolve(Buffer.alloc(0)) },
      SHA_B,
      cancelled.signal,
      active.signal,
    ),
  ).rejects.toThrow(/cancelled/i);

  const deadline = new AbortController();
  deadline.abort();
  await expect(
    receiveBundle(
      { exchange: () => Promise.resolve(Buffer.alloc(0)) },
      SHA_B,
      deadline.signal,
      deadline.signal,
    ),
  ).rejects.toThrow(/timed out/i);
});
