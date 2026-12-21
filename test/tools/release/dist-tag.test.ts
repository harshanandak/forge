import { expect, setDefaultTimeout, test } from "bun:test";
import {
  afterTag,
  beforeTag,
  type TagDeps,
  type TagRead,
} from "../../../tools/release/dist-tag.ts";

setDefaultTimeout(5_000);

const proven = (current?: string): TagRead => ({ proven: true, current });
const unproven = (detail = "unproven registry response"): TagRead => ({
  proven: false,
  detail,
});

function fixture(queue: TagRead[]) {
  const calls: number[] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  let time = 0;
  const deps: TagDeps = {
    read: () => {
      calls.push(time);
      const seen = queue.length > 1 ? queue.shift()! : queue[0]!;
      return Promise.resolve(seen);
    },
    now: () => time,
    sleep: (ms: number) => {
      sleeps.push(ms);
      time += ms;
      return Promise.resolve();
    },
    log: (line: string) => {
      lines.push(line);
    },
  };
  return { calls, sleeps, lines, deps };
}

test("the promoted version is accepted once the old value stops repeating", async () => {
  const f = fixture([proven("0.0.16"), proven("0.0.16"), proven("0.0.17")]);
  await afterTag("latest", "0.0.17", "0.0.16", f.deps);
  expect(f.calls).toEqual([0, 10_000, 20_000]);
  expect(f.sleeps).toEqual([10_000, 10_000]);
});

test("a different tag value fails at once instead of polling", async () => {
  const f = fixture([proven("0.0.16"), proven("0.0.15"), proven("0.0.17")]);
  await expect(afterTag("latest", "0.0.17", "0.0.16", f.deps)).rejects.toThrow(
    "registry latest: expected 0.0.17, got 0.0.15",
  );
  expect(f.calls).toHaveLength(2);
});

test("the old value at the deadline fails with expected, got and elapsed", async () => {
  const f = fixture([proven("0.0.16")]);
  await expect(afterTag("latest", "0.0.17", "0.0.16", f.deps)).rejects.toThrow(
    "registry latest: expected 0.0.17, got 0.0.16 after 180000ms",
  );
  expect(f.calls).toHaveLength(18);
});

test("unproven reads are retried inside the bound and never accepted", async () => {
  const f = fixture([unproven(), unproven(), proven("0.0.17")]);
  await afterTag("latest", "0.0.17", "0.0.16", f.deps);
  expect(f.calls).toHaveLength(3);
  const stuck = fixture([unproven("unproven registry response: HTTP 200")]);
  await expect(
    afterTag("latest", "0.0.17", "0.0.16", stuck.deps),
  ).rejects.toThrow(
    "registry latest: unproven for 180000ms: unproven registry response: HTTP 200",
  );
});

test("an absent before value keeps polling while the tag stays absent", async () => {
  const f = fixture([proven(), proven(), proven("0.1.0-beta.1")]);
  await afterTag("beta", "0.1.0-beta.1", undefined, f.deps);
  expect(f.calls).toHaveLength(3);
});

test("a downgrade read is refused at once with no polling", async () => {
  const f = fixture([proven("0.0.18"), proven("0.0.16")]);
  await expect(beforeTag("latest", "0.0.17", f.deps)).rejects.toThrow(
    "refusing to downgrade latest from 0.0.18 to 0.0.17",
  );
  expect(f.calls).toHaveLength(1);
});

test("an unproven before read fails at once with no polling", async () => {
  const f = fixture([unproven(), proven("0.0.16")]);
  await expect(beforeTag("latest", "0.0.17", f.deps)).rejects.toThrow(
    "unproven registry response",
  );
  expect(f.calls).toHaveLength(1);
});

test("the before read returns the current tag value", async () => {
  const f = fixture([proven("0.0.16")]);
  expect(await beforeTag("latest", "0.0.17", f.deps)).toBe("0.0.16");
});
