import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssemblyProviders,
  type FilesService,
} from "../../../src/assembly/providers.ts";
import type { OwnedHandle } from "../../../src/ports/lifetime.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { gitResolutionFixture } from "../../fixtures/git-resolution.ts";

const head = "a".repeat(40);
const input = {
  tracked: true,
  paths: [],
  maxBytes: 100,
  timeoutMs: 10000,
  maxOutputBytes: 66,
};

let eligibleGit: ReturnType<typeof gitResolutionFixture>;
let root: string;
let lease: OwnedHandle<FilesService>;
let paths: string[];
let truncated: boolean;
let flag: string;
let query: string;
let fault: "truncated" | "failed" | "timedOut";

beforeAll(async () => {
  eligibleGit = gitResolutionFixture();
  root = mkdtempSync(join(tmpdir(), "tracked-snapshot-"));
  const git = join(root, ".git");
  mkdirSync(git);
  const process: ProcessPort = {
    capability: "forge.process/v1",
    resolve: eligibleGit.resolve,
    run(_program, args) {
      const diff = args.includes("diff");
      if (diff) expect(args).toContain(head);
      return Promise.resolve({
        exitCode: args.includes(query) && fault === "failed" ? 1 : 0,
        signal: null,
        stderr: "",
        timedOut: args.includes(query) && fault === "timedOut",
        truncated:
          (diff && truncated) ||
          (args.includes(query) && fault === "truncated"),
        durationMs: 0,
        stdout: args.includes("--absolute-git-dir")
          ? `${git}\n${git}\n`
          : diff
            ? paths.map((path) => path + "\0").join("")
            : args.includes("ls-files")
              ? `${flag} behavior.txt\0`
              : head,
      });
    },
  };
  lease = await createAssemblyProviders(
    root,
    {
      env: eligibleGit.env,
      supervision: {
        cleanupTimeoutMs: 100,
        pollIntervalMs: 25,
        drainTimeoutMs: 50,
        maxConcurrent: 1,
      },
    },
    process,
  ).openFiles({
    op: "sample.snapshot",
    effects: ["files:read"],
    signal: new AbortController().signal,
    deadline: Date.now() + 30000,
    processContainment: "supervised",
  });
});

beforeEach(() => {
  paths = ["staged.txt", "renamed\nfile.ts"];
  truncated = false;
  flag = "H";
  query = "";
  fault = "truncated";
});

afterAll(async () => {
  try {
    await lease?.close();
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
    eligibleGit?.[Symbol.dispose]();
  }
});

test("tracked snapshots retain exact sorted dirty paths", async () => {
  expect((await lease.value.snapshot(input)).dirtyPaths).toEqual(
    [...paths].sort(),
  );
}, 1000);

test("tracked snapshots report no dirty paths on a clean tree", async () => {
  paths = [];
  expect((await lease.value.snapshot(input)).dirtyPaths).toEqual([]);
}, 1000);

for (const hiddenFlag of ["h", "S", "s"]) {
  test(`tracked snapshots refuse ls-files flag ${hiddenFlag}`, async () => {
    flag = hiddenFlag;
    await expect(lease.value.snapshot(input)).rejects.toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
  }, 1000);
}

test("tracked snapshots refuse truncated diff output", async () => {
  truncated = true;
  await expect(lease.value.snapshot(input)).rejects.toMatchObject({
    error: { code: "INPUT_CONFLICT" },
  });
}, 1000);

for (const failingQuery of ["ls-files", "diff"]) {
  for (const failingFault of ["truncated", "failed", "timedOut"] as const) {
    test(`tracked snapshots report ${failingQuery} ${failingFault} without blaming HEAD`, async () => {
      query = failingQuery;
      fault = failingFault;
      const error: unknown = await lease.value
        .snapshot(input)
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(failingQuery);
      expect(String(error)).not.toContain("first commit");
      expect(String(error)).not.toContain("repair HEAD");
      if (failingFault === "truncated")
        expect(String(error)).toMatch(/too large|too dirty/i);
    }, 1000);
  }
}
