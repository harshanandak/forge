import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import {
  type CleanupChild,
  type CleanupFs,
  LISTING_LIMIT,
  removeFixtureRoot,
} from "./fixture-cleanup.ts";

setDefaultTimeout(30_000);
const root = join("fixture", "work");
const busyRoot = `EBUSY: resource busy or locked, rm '${root}'`;

function errorWithCode(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function fakeFs(
  directories: ReadonlyMap<string, readonly CleanupChild[]>,
  locked: ReadonlySet<string>,
  remove: () => void = () => {
    throw errorWithCode(busyRoot, "EBUSY");
  },
): CleanupFs {
  return {
    remove,
    list: (directory) => directories.get(directory) ?? [],
    rename(from) {
      if (locked.has(from))
        throw errorWithCode(
          `EBUSY: resource busy or locked, rename '${from}'`,
          "EBUSY",
        );
    },
  };
}

function caught(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

test("removeFixtureRoot appends the locked entries to a busy removal", () => {
  const device = join(root, "device");
  const cwdFile = join(device, "cwd.txt");
  const fs = fakeFs(
    new Map([
      [
        root,
        [
          { name: "device", directory: true },
          { name: "records.sqlite", directory: false },
        ],
      ],
      [device, [{ name: "cwd.txt", directory: false }]],
    ]),
    new Set([cwdFile]),
  );
  const error = caught(() => removeFixtureRoot(root, fs));
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    [
      busyRoot,
      "Packed fixture cleanup left 3 entries (depth 3, up to 50 listed, relative to the fixture root):",
      "- device (directory): rename probe ok",
      `- ${join("device", "cwd.txt")} (file): rename to probe failed (EBUSY)`,
      "- records.sqlite (file): rename probe ok",
    ].join("\n"),
  );
  expect((error as Error).message.slice(busyRoot.length)).not.toContain(root);
  expect((error as Error).stack).toContain(
    `- ${join("device", "cwd.txt")} (file): rename to probe failed (EBUSY)`,
  );
});

test("removeFixtureRoot rethrows other errors unchanged", () => {
  const original = errorWithCode("EACCES: permission denied", "EACCES");
  const fs = fakeFs(new Map(), new Set(), () => {
    throw original;
  });
  expect(caught(() => removeFixtureRoot(root, fs))).toBe(original);
  expect(original.message).toBe("EACCES: permission denied");
});

test("removeFixtureRoot caps the listing and says how many entries it left out", () => {
  const children = Array.from({ length: LISTING_LIMIT + 2 }, (_, index) => ({
    name: `entry-${String(index).padStart(2, "0")}`,
    directory: false,
  }));
  const fs = fakeFs(new Map([[root, children]]), new Set());
  const message = (caught(() => removeFixtureRoot(root, fs)) as Error).message;
  expect(message).toContain(
    `left ${LISTING_LIMIT + 2} entries (depth 3, up to 50 listed, relative to the fixture root):`,
  );
  const listed = message.split("\n").filter((line) => line.startsWith("- "));
  expect(listed).toHaveLength(LISTING_LIMIT);
  expect(message.endsWith("+2 more not listed")).toBe(true);
});
