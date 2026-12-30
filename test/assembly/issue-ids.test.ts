import { expect, setDefaultTimeout, test } from "bun:test";
import {
  checkConnectedIssueId,
  spellingsOf,
} from "../../src/assembly/issue-ids.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";

setDefaultTimeout(5_000);

test("connected issue reads explain malformed and foreign ids using only a known project prefix", () => {
  expect(() => checkConnectedIssueId("alpha-1", "beta")).toThrow(
    "Unknown id prefix alpha in alpha-1; this project's ids carry beta",
  );
  expect(() => checkConnectedIssueId("nonsense", "beta")).toThrow(
    'Invalid issue id "nonsense"; expected <prefix>-<n> (for example beta-1)',
  );
  checkConnectedIssueId("BETA-1", "beta");
  checkConnectedIssueId("alpha-1", undefined);
});

const refusal = (code: "INPUT_INVALID" | "NOT_FOUND" | "INVOCATION_TIMEOUT") =>
  new ForgeFailure({ code, message: code, retry: "never" });

test("only ids with the issue's number are read, and only confirmed ones are kept", async () => {
  const read: string[] = [];
  const answer = await spellingsOf(
    ["forge-12"],
    ["work-12", "work-12", "utf-12", "lost-12", "work-13", "forge-12"],
    (id) => {
      read.push(id);
      if (id === "utf-12") return Promise.reject(refusal("INPUT_INVALID"));
      if (id === "lost-12") return Promise.reject(refusal("NOT_FOUND"));
      return Promise.resolve("forge-12");
    },
  );
  expect(answer).toEqual({ ids: ["forge-12", "work-12"], complete: true });
  expect(read).toEqual(["work-12", "utf-12", "lost-12"]);
});

test("ids are read together, not one after another", async () => {
  let started = 0;
  let release = () => {};
  const all = new Promise<void>((done) => {
    release = done;
  });
  const answer = await spellingsOf(
    ["forge-12"],
    ["work-12", "old-12", "first-12"],
    async () => {
      started += 1;
      if (started === 3) release();
      await all;
      return "forge-12";
    },
  );
  expect(answer.ids).toEqual(["forge-12", "work-12", "old-12", "first-12"]);
});

test("a failed read keeps the confirmed ids and reports the answer incomplete", async () => {
  const answer = await spellingsOf(["forge-12"], ["work-12", "old-12"], (id) =>
    id === "work-12"
      ? Promise.resolve("forge-12")
      : Promise.reject(refusal("INVOCATION_TIMEOUT")),
  );
  expect(answer).toEqual({ ids: ["forge-12", "work-12"], complete: false });
});

test("reads stop at fifty and the answer is reported incomplete", async () => {
  let reads = 0;
  const answer = await spellingsOf(
    ["forge-1"],
    Array.from({ length: 51 }, (_, at) => `step${at}-1`),
    () => {
      reads += 1;
      return Promise.reject(refusal("INPUT_INVALID"));
    },
  );
  expect(reads).toBe(50);
  expect(answer).toEqual({ ids: ["forge-1"], complete: false });
});
