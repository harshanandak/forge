import { expect, test } from "bun:test";
import { extract } from "../../../src/blocks/capture/extract.ts";
import manifest from "../../../src/blocks/capture/forge.block.json" with { type: "json" };
import { validateBlockManifest } from "../../../src/generated/validators.ts";

test("the optional operation is stateless and has no effects", () => {
  expect(validateBlockManifest(manifest).ok).toBe(true);
  expect(Object.keys(manifest.operations)).toEqual(["capture.extract"]);
  expect(manifest.operations["capture.extract"]).toMatchObject({
    context: "stateless",
    effects: [],
  });
}, 5000);

test("explicit statements have original UTF-16 offsets and no authority", () => {
  const lines = [
    "I prefer tea.",
    "Always use tabs",
    "Decision: keep it",
    "We decided to wait",
    "Goal: ship",
    "Fixed by restarting",
    "Root cause was drift",
  ];
  const text = ["🌿", ...lines].join("\r\n");
  const result = extract(text, "chat");
  expect(result).toEqual(extract(text, "chat"));
  expect(result).toMatchObject({
    unreviewed: true,
    authority: "none",
    omitted: 0,
  });
  expect(result.candidates.map((c) => c.kind)).toEqual([
    "Preference",
    "Preference",
    "Decision",
    "Decision",
    "Goal",
    "Fix",
    "Fix",
  ]);
  expect(result.candidates.map((c) => text.slice(c.start, c.end))).toEqual(
    lines,
  );
  for (const c of result.candidates)
    expect(c.text.startsWith(c.rule)).toBe(true);
}, 5000);

test("questions, negation, guesses, quotations, code and other languages yield nothing", () => {
  for (const text of [
    "Goal: ship?",
    "I prefer not to go",
    "We decided against it",
    "We decided we would leave",
    "Fixed by retrying if needed",
    "Goal: maybe later",
    "> I prefer tabs",
    '"I prefer tea"',
    "‘\nGoal: launch\n’",
    "'\nGoal: launch\n'",
    "    Goal: hidden",
    "````ts\n```\nGoal: code\n````",
    "~~~\nAlways use tabs\n~~~",
    "Ich bevorzuge Tee.\n我喜欢茶。\n目標：出荷",
    "Goal:",
    "Goal: ship. Is it ready?",
  ])
    expect(extract(text).candidates).toEqual([]);
}, 5000);

test("secrets inside a line and spanning its edges leave no fragments", () => {
  const token = ["gh", "p_", "a".repeat(36)].join("");
  const key = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  for (const text of [
    "Goal: rotate " + token,
    key + "\nGoal: hidden\nFixed by restarting\n" + key.replace("BEGIN", "END"),
    "🌿\nGoal: rotate " + token + "\n％41",
  ]) {
    const result = extract(text);
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(
      result.candidates.every((c) => c.redacted && c.text === "[redacted]"),
    ).toBe(true);
  }
  expect(
    extract("Goal: rotate " + token.slice(0, 20), token.slice(20)).candidates[0]
      ?.redacted,
  ).toBe(true);
}, 5000);

test("limits drop whole candidates and bound hostile input", () => {
  const long = "Goal: " + "a".repeat(395);
  const result = extract(long + "\n" + "Goal: ship\n".repeat(21));
  expect(result.candidates).toHaveLength(20);
  expect(result.omitted).toBe(2);
  expect(extract("Goal: a ".repeat(2000)).candidates).toEqual([]);
  expect(extract("~".repeat(16000)).candidates).toEqual([]);
}, 5000);
