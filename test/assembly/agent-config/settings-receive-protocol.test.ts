import { expect, test } from "bun:test";
import {
  decodeSettingsReply,
  encodeSettingsRequest,
  fetchSettingsBundle,
  SETTINGS_BUNDLE_BYTES,
  settingsPrefix,
} from "../../../src/assembly/agent-config/settings-carrier.ts";
import { digest } from "../../../src/core/trust/index.ts";

const commit = "a".repeat(40);
const body = Buffer.from("bundle bytes");
const sum = digest(body);
const frame = (meta: object, piece: Uint8Array = Buffer.alloc(0)) =>
  Buffer.concat([
    Buffer.from(`${settingsPrefix}${JSON.stringify(meta)}\n`),
    piece,
  ]);

test("settings reply decoder accepts valid bundles, same commit and errors", () => {
  expect(
    decodeSettingsReply(
      frame({ commit, branch: "refs/heads/main", digest: sum, size: 12 }, body),
    ),
  ).toMatchObject({
    commit,
    branch: "refs/heads/main",
    digest: sum,
    size: 12,
    piece: body,
  });
  expect(
    decodeSettingsReply(
      frame({ commit, branch: "refs/heads/main", same: true }),
    ),
  ).toEqual({ commit, branch: "refs/heads/main", same: true });
  expect(
    decodeSettingsReply(frame({ error: "secret", files: ["a.txt"] })),
  ).toEqual({ error: "secret", files: ["a.txt"] });
  expect(decodeSettingsReply(frame({ error: "off" }))).toEqual({
    error: "off",
  });
  expect(decodeSettingsReply(frame({ error: "unknown" }))).toBeUndefined();
});

test("settings reply decoder refuses malformed headers and unsafe sizes", () => {
  const base = { commit, branch: "refs/heads/main", digest: sum, size: 12 };
  expect(decodeSettingsReply(Buffer.from("other header\n"))).toBeUndefined();
  expect(
    decodeSettingsReply(frame({ ...base, commit: "short" })),
  ).toBeUndefined();
  expect(
    decodeSettingsReply(frame({ ...base, branch: "main" })),
  ).toBeUndefined();
  expect(
    decodeSettingsReply(frame({ ...base, digest: "sha256:bad" })),
  ).toBeUndefined();
  expect(decodeSettingsReply(frame({ ...base, size: 0 }))).toBeUndefined();
  expect(
    decodeSettingsReply(frame({ ...base, size: 1.5 })),
  ).toBeUndefined();
  expect(
    decodeSettingsReply(frame({ ...base, size: SETTINGS_BUNDLE_BYTES + 1 })),
  ).toBeDefined();
});

test("settings bundle fetch reassembles pieces and reports unchanged", async () => {
  const seen: string[] = [];
  const replies = [
    frame(
      { commit, branch: "refs/heads/main", digest: sum, size: body.length },
      body.subarray(0, 5),
    ),
    frame(
      { commit, branch: "refs/heads/main", digest: sum, size: body.length },
      body.subarray(5),
    ),
  ];
  const got = await fetchSettingsBundle(
    (req) => {
      seen.push(Buffer.from(req).toString());
      return Promise.resolve(replies.shift()!);
    },
    undefined,
    new AbortController().signal,
  );
  expect(got).toMatchObject({
    kind: "bundle",
    commit,
    branch: "refs/heads/main",
    digest: sum,
  });
  expect(got.kind === "bundle" ? got.body.toString() : "").toBe(
    body.toString(),
  );
  expect(seen[0]).toBe(Buffer.from(encodeSettingsRequest(undefined, 0)).toString());
  expect(seen[1]).toBe(
    Buffer.from(
      encodeSettingsRequest(undefined, 5, commit, sum),
    ).toString(),
  );

  const same = await fetchSettingsBundle(
    () =>
      Promise.resolve(
        frame({ commit, branch: "refs/heads/main", same: true }),
      ),
    commit,
    new AbortController().signal,
  );
  expect(same).toEqual({
    kind: "same",
    commit,
    branch: "refs/heads/main",
  });
});

test("settings bundle fetch refuses a changed reply and a bad digest", async () => {
  const replies = [
    frame(
      { commit, branch: "refs/heads/main", digest: sum, size: body.length },
      body.subarray(0, 5),
    ),
    frame(
      {
        commit,
        branch: "refs/heads/main",
        digest: digest("other"),
        size: body.length,
      },
      body.subarray(5),
    ),
  ];
  await expect(
    fetchSettingsBundle(
      () => Promise.resolve(replies.shift()!),
      undefined,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/changed during transfer/i);
  await expect(
    fetchSettingsBundle(
      () =>
        Promise.resolve(
          frame(
            {
              commit,
              branch: "refs/heads/main",
              digest: digest("other"),
              size: body.length,
            },
            body,
          ),
        ),
      undefined,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/digest does not match/i);
});

test("settings bundle fetch reports sender errors without leaking details", async () => {
  await expect(
    fetchSettingsBundle(
      () =>
        Promise.resolve(
          frame({ error: "too-large" }),
        ),
      undefined,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/exceeds 8 MiB/i);
  await expect(
    fetchSettingsBundle(
      () =>
        Promise.resolve(
          frame({ error: "secret", files: ["a.txt"] }),
        ),
      undefined,
      new AbortController().signal,
    ),
  ).rejects.toThrow(/Secret found in the settings history to be sent\.: a\.txt/);
});
