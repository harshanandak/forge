import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  FEEDBACK_BUCKET_CAP,
  FEEDBACK_BUCKET_WINDOW_MS,
  feedbackBucketTake,
} from "../../cloud/src/feedback-bucket.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { guardFixture, newKey } from "./v3-project.fixture.ts";

test("feedbackBucketTake caps one subject per hour window and resets in the next", () => {
  const now = Date.parse("2026-12-11T10:15:00.000Z");
  const first = writableStore(browserStorage(new Database(":memory:")).storage);
  for (let index = 0; index < FEEDBACK_BUCKET_CAP; index += 1)
    expect(feedbackBucketTake(first, "user_one", now)).toBe(true);
  expect(feedbackBucketTake(first, "user_one", now)).toBe(false);
  expect(
    feedbackBucketTake(first, "user_one", now + FEEDBACK_BUCKET_WINDOW_MS),
  ).toBe(true);
  const second = writableStore(
    browserStorage(new Database(":memory:")).storage,
  );
  expect(feedbackBucketTake(second, "user_one", now)).toBe(true);
}, 30_000);

test("the feedback-bucket DO route counts in project storage and separates subjects", async () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) =>
          Promise.resolve(
            Response.json({
              ok: true,
              value: {
                active: true,
                role:
                  new URL(request.url).searchParams.get("approver") ===
                  "fixture"
                    ? "member"
                    : "viewer",
              },
            }),
          ),
      }),
    },
  });
  const send = (subject: string, approver = "fixture") =>
    f.send(
      "feedback-bucket",
      { subject },
      {
        "X-Forge-Owner": `oauth-owner:${approver}`,
        "X-Forge-Owner-Expires": String(Date.now() + 60_000),
      },
    );
  expect((await send("user_one", "viewer")).status).toBe(403);
  for (let index = 0; index < FEEDBACK_BUCKET_CAP; index += 1) {
    const reply = await send("user_one");
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true, value: { allowed: true } });
  }
  const limited = await send("user_one");
  expect(limited.status).toBe(200);
  expect(limited.body).toEqual({ ok: true, value: { allowed: false } });
  const other = await send("user_two");
  expect(other.status).toBe(200);
  expect(other.body).toEqual({ ok: true, value: { allowed: true } });
}, 30_000);
