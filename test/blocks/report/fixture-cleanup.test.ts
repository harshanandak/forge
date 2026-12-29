import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttributionRunner } from "../../tools/cleanup-attribution.ts";
import { executablesUnder } from "../../tools/fixture-executables.ts";
import {
  type CleanupChild,
  type CleanupFs,
  LISTING_LIMIT,
  removeFixtureRoot,
} from "./fixture-cleanup.ts";
import { senderWorkspace } from "./sender/sender-packed.fixture.ts";
import {
  removePackedRoot,
  removeSharedNode,
  sharedNode,
} from "./shared-node.ts";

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

function withPackedRoot(run: (work: string, source: string) => void) {
  const base = mkdtempSync(join(tmpdir(), "forge-packed-root-"));
  try {
    const work = join(base, "work");
    mkdirSync(work);
    const source = join(base, "node.exe");
    writeFileSync(source, "placeholder");
    run(work, source);
  } finally {
    removeSharedNode();
    rmSync(base, { recursive: true, force: true });
  }
}

const processList =
  (running: unknown): AttributionRunner =>
  () => ({ status: 0, stdout: JSON.stringify({ running }) });

test("a process still running from the shared node copy is named by id and command line without folders", () => {
  withPackedRoot((work, source) => {
    const node = sharedNode(source);
    const command = String.raw`"C:\Fixture Ω\node.exe" --import file:///C:/Fixture/preload.mjs "C:\Fixture Ω\sender.js"`;
    const error = caught(() =>
      removePackedRoot(work, processList([{ pid: 4321, command }])),
    );
    expect((error as Error).message).toBe(
      'Processes started from the shared node copy were still running after the test: PID 4321 ("[path]/node.exe" --import [path]/preload.mjs "[path]/sender.js")',
    );
    expect(existsSync(work)).toBe(false);
    expect(existsSync(node)).toBe(true);
  });
});

test("the packed root is removed only after every process from the shared node copy has exited", () => {
  withPackedRoot((work, source) => {
    const node = sharedNode(source);
    const asked: (string | undefined)[] = [];
    removePackedRoot(work, (command, args, options) => {
      expect(existsSync(work)).toBe(true);
      asked.push(options.env?.FORGE_SHARED_NODE);
      return processList([])(command, args, options);
    });
    expect(asked).toEqual([node]);
    expect(existsSync(work)).toBe(false);
  });
});

test("a process list that cannot be read fails the packed cleanup", () => {
  const replies: ReturnType<AttributionRunner>[] = [
    { status: 1, stdout: "", stderr: "raw system error" },
    { status: 0, stdout: "" },
    { status: 0, stdout: "{}" },
    { status: 0, stdout: JSON.stringify({ running: [{ pid: 1 }] }) },
    {
      status: null,
      stdout: "",
      error: errorWithCode("raw system error", "ETIMEDOUT"),
    },
  ];
  for (const reply of replies)
    withPackedRoot((work, source) => {
      sharedNode(source);
      const { message } = caught(() =>
        removePackedRoot(work, () => reply),
      ) as Error;
      expect(message).toStartWith("The process list could not be read");
      expect(message).not.toContain("raw system error");
    });
});

test("a packed root that holds an executable fails, and one behind a link does not", () => {
  withPackedRoot((work) => {
    const linked = join(work, "..", "installed");
    const native = join(linked, "forge-native.exe");
    mkdirSync(linked);
    writeFileSync(native, "");
    symlinkSync(linked, join(work, "package"), "junction");
    removePackedRoot(work);
    expect(existsSync(work)).toBe(false);
    expect(existsSync(native)).toBe(true);

    mkdirSync(join(work, "runtime"), { recursive: true });
    writeFileSync(join(work, "runtime", "node.exe"), "");
    const error = caught(() => removePackedRoot(work)) as Error;
    expect(error.message).toEndWith(`: ${join("runtime", "node.exe")}`);
    expect(error.message).not.toContain(work);
    expect(existsSync(work)).toBe(false);
  });
});

test("sender workspaces share one Windows node copy outside their roots and keep a space and Ω in its path", () => {
  withPackedRoot((work, source) => {
    const windows = process.platform === "win32";
    const installed = join(work, "..", "installed");
    mkdirSync(installed);
    const nodes = ["first", "second"].map((name) => {
      const own = join(work, name);
      mkdirSync(own);
      const { spacedNode } = senderWorkspace({
        root: join(own, "checkout"),
        node: source,
        installed,
      });
      expect(executablesUnder(own)).toEqual([]);
      expect(spacedNode.startsWith(own)).toBe(!windows);
      expect(spacedNode).toContain("runtime Ω node");
      expect(existsSync(spacedNode)).toBe(true);
      return spacedNode;
    });
    expect(new Set(nodes).size).toBe(windows ? 1 : 2);
    removeSharedNode();
    expect(existsSync(nodes[0]!)).toBe(!windows);
  });
});
