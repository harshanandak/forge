import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  entryIdentity,
  readPrivateText,
  removePrivateTextIf,
  removeSameEntry,
  writePrivateTextAtomic,
  type DurableWriteFn,
} from "../../../src/adapters/fs/durable-io.ts";

setDefaultTimeout(30_000);

function dir(): string {
  return mkdtempSync(join(tmpdir(), "forge-durable-io-"));
}

test("a short write is retried until every byte is published", () => {
  const root = dir();
  try {
    const target = join(root, "private.txt");
    const text = "short writes must not truncate\n".repeat(64);
    let calls = 0;
    const partial: DurableWriteFn = (fd, buffer, offset, length) => {
      calls++;
      return writeSync(fd, buffer, offset, Math.min(7, length));
    };
    writePrivateTextAtomic(target, text, partial);
    expect(calls).toBeGreaterThan(1);
    expect(readFileSync(target, "utf8")).toBe(text);
    expect(readdirSync(root)).toEqual(["private.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a write that makes no progress throws and leaves the target alone", () => {
  const root = dir();
  try {
    const target = join(root, "private.txt");
    writeFileSync(target, "old content\n");
    let message = "";
    try {
      writePrivateTextAtomic(target, "new content\n", () => 0);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Private file write made no progress");
    expect(message).not.toContain(target);
    expect(message).not.toContain(root);
    expect(readFileSync(target, "utf8")).toBe("old content\n");
    expect(readdirSync(root)).toEqual(["private.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a private file is removed only while it still holds the expected text", () => {
  const root = dir();
  try {
    const target = join(root, "daemon.key");
    writePrivateTextAtomic(target, "theirs");
    expect(removePrivateTextIf(target, "mine")).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("theirs");
    expect(removePrivateTextIf(target, "theirs")).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    expect(removePrivateTextIf(target, "theirs")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an entry replaced after it was observed is not removed", () => {
  const root = dir();
  try {
    const target = join(root, "daemon.sock");
    writeFileSync(target, "old");
    const observed = entryIdentity(target);
    if (observed === undefined) throw new Error("entry missing");
    renameSync(target, join(root, "held.sock"));
    writeFileSync(target, "new");
    expect(removeSameEntry(target, observed)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("new");
    const current = entryIdentity(target);
    if (current === undefined) throw new Error("entry missing");
    expect(removeSameEntry(target, current)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a private read bound to an observed entry refuses a replacement", () => {
  const root = dir();
  try {
    const target = join(root, "daemon.key");
    writePrivateTextAtomic(target, "verified");
    const observed = entryIdentity(target);
    if (observed === undefined) throw new Error("entry missing");
    renameSync(target, join(root, "held.key"));
    writePrivateTextAtomic(target, "swapped");
    expect(() => readPrivateText(root, target, 64, observed)).toThrow(
      "Private file refused",
    );
    const current = entryIdentity(target);
    if (current === undefined) throw new Error("entry missing");
    expect(readPrivateText(root, target, 64, current)).toBe("swapped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const posixTest = process.platform === "win32" ? test.skip : test;
const FIFO_PROBE = `
const io = await import(process.env.FORGE_T_MODULE);
const [root, fifo] = [process.env.FORGE_T_ROOT, process.env.FORGE_T_FIFO];
let read = "accepted";
try { io.readPrivateText(root, fifo, 64); } catch { read = "refused"; }
console.log(read, io.removePrivateTextIf(fifo, "key"));
`;

posixTest(
  "a FIFO key entry is refused without blocking on read or removal",
  () => {
    const root = dir();
    try {
      const fifo = join(root, "daemon.key");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const run = spawnSync(process.execPath, ["-e", FIFO_PROBE], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          FORGE_T_MODULE: new URL(
            "../../../src/adapters/fs/durable-io.ts",
            import.meta.url,
          ).href,
          FORGE_T_ROOT: root,
          FORGE_T_FIFO: fifo,
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.stdout.trim()).toBe("refused false");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
