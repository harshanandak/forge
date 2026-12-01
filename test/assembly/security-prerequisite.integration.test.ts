import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApprovalRequired,
  ownerApproval,
} from "../../src/assembly/approval.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { reportFixture, stageFeedback } from "../blocks/report/fixtures.ts";

setDefaultTimeout(30_000);

test("credential-bearing approval references leave rows and events unchanged", async () => {
  using f = reportFixture();
  const trust = new LocalState(join(f.root, "trust.sqlite"));
  const namespace = "forge/core-approvals";
  const marker = "planted-source-userinfo";
  const link = "t3-thread://device/approval";
  try {
    const owner = (await trust.open(true))!;
    const options = {
      state: owner.client(namespace, { kind: "human", id: "owner" }),
      deviceRoot: f.device,
      projectRoot: f.root,
      op: "block.admit",
      input: { digest: "fixture" },
      ask: "Admit the fixture block?",
      relay: { harness: "fixture", id: "test", pid: 1 },
    };
    expect(() => ownerApproval(options)).toThrow(ApprovalRequired);
    const pending = owner.list(namespace);
    const events = owner.events(namespace);
    expect(pending).toHaveLength(1);
    const retry = (reference: string) =>
      ownerApproval({
        ...options,
        input: {
          ...options.input,
          approval: {
            request: pending[0]!.key,
            quote: "yes",
            source: { harness: "fixture", thread: "test", link: reference },
          },
        },
      });
    for (const reference of [
      `https://owner:${marker}@example.test/path`,
      `https:owner:${marker}@example.test/path`,
      "https:own%65r:planted%2Dsource%2Duserinfo@example.test/path",
      `HTTPS:owner:${marker}@example.test/path`,
    ]) {
      expect(() => retry(reference)).toThrow("contain no URL user information");
      expect(owner.list(namespace)).toEqual(pending);
      expect(owner.events(namespace)).toEqual(events);
    }
    retry(link);
    for (const audit of [owner.list(namespace), owner.events(namespace)]) {
      expect(JSON.stringify(audit)).toContain(link);
      expect(JSON.stringify(audit)).not.toContain(marker);
    }
  } finally {
    await trust.close();
  }
});

test("block.add refuses an already configured source if every matching instance is disabled", async () => {
  using f = reportFixture();
  stageFeedback(f.root, false, "sample");
  f.configure({ parked: { source: { path: "./sample" }, enabled: false } });
  const before = readFileSync(f.config);
  await f.withAssembly(async ({ call }) => {
    expect(await call("block.add", { path: "./sample" })).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        repair:
          "Enable an existing instance with config.apply before attaching this source.",
      },
    });
  });
  expect(readFileSync(f.config)).toEqual(before);
});
