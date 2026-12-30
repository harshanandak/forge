import * as fs from "node:fs";
import { spyOn, test, expect, afterEach, setDefaultTimeout } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  openSync,
  closeSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  existsSync,
  truncateSync,
  utimesSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolAnswer } from "../../src/assembly/tool-answer.ts";
import { ToolLine } from "../../src/assembly/tool-line.ts";

setDefaultTimeout(20000);
const roots: string[] = [];
function device() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "answers-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

for (const limit of [2 ** 21, 2 ** 24]) {
  test("small chunks release the frame at " + limit, () => {
    const line = new ToolLine();
    const part = Buffer.alloc(1024, 123);
    for (let i = 0; i < limit / 1024; i++)
      if (!line.append(part, limit)) throw new Error("early rejection");
    expect(line.append(part.subarray(0, 1), limit)).toBe(false);
    const bytes = line.take();
    expect(bytes.length).toBe(limit);
    expect(bytes.at(-1)).toBe(123);
    expect(line.capacity).toBe(0);
    expect(line.append(part, limit)).toBe(true);
    expect(line.take().length).toBe(1024);
  });
}

const sized = (size: number) => ({
  data: "x".repeat(size - JSON.stringify({ data: "" }).length),
});
const large = sized(262145);
function saved(root: string, result: object = large) {
  const answer = toolAnswer({ ...result }, root);
  expect(JSON.stringify(answer)).not.toContain(
    JSON.stringify(root).slice(1, -1),
  );
  const info = answer.structuredContent as {
    path: string;
    bytes: number;
    sha256: string;
    preview: string;
    message: string;
  };
  if (!info.path) return info;
  expect(info.message).toContain("FORGE_DEVICE_ROOT");
  expect(info.path).toBe(
    join("tool-answers", info.path.split(/[\\/]/).at(-1)!),
  );
  return { ...info, path: join(root, info.path) };
}
test.skipIf(process.platform === "win32")(
  "explains a writable parent without exposing its path",
  () => {
    const root = device();
    chmodSync(root, 0o770);
    const info = saved(root);
    expect(info.path).toBeUndefined();
    expect(info.message).toContain("Another account");
  },
);
for (const mode of [0o770, 0o1777, 0o700])
  test.skipIf(process.platform === "win32")(
    "device ancestor mode " + mode.toString(8),
    () => {
      const parent = device();
      const root = mkdtempSync(join(parent, "home-"));
      chmodSync(parent, mode);
      const info = saved(root);
      if (mode === 0o770) {
        expect(info.path).toBeUndefined();
        expect(info.message).toContain("Another account");
      } else expect(existsSync(info.path)).toBe(true);
    },
  );
test("256 KiB stays inline and one extra byte is kept intact", () => {
  const root = device();
  const exact = sized(262144);
  expect(toolAnswer(exact, root)).toBe(exact);
  const info = saved(root);
  expect(info.bytes).toBe(262145);
  expect(readFileSync(info.path, "utf8")).toBe(JSON.stringify(large));
  expect(info.sha256).toBe(
    createHash("sha256").update(JSON.stringify(large)).digest("hex"),
  );
  if (process.platform !== "win32")
    expect(statSync(info.path).mode & 0o777).toBe(0o600);
});
test("a tool error keeps its status and a complete UTF-8 prefix", () => {
  const prefix = "x".repeat(32767);
  const answer = toolAnswer(
    {
      isError: true,
      content: [{ type: "text", text: prefix + "\u20ac" + large.data }],
    },
    device(),
  );
  expect(answer.isError).toBe(true);
  expect(answer.structuredContent).toMatchObject({ preview: prefix });
});
test("a blocked folder returns a preview without claiming persistence", () => {
  const root = device();
  writeFileSync(join(root, "tool-answers"), "blocked");
  const info = saved(root);
  expect(info.path).toBeUndefined();
  expect(info.message).toContain("not kept");
  expect(info.preview.length).toBe(32768);
});
for (const over of [0, 1]) {
  test("oldest first at 64 MiB plus " + over, () => {
    const root = device();
    const oldest = saved(root).path;
    const newer = saved(root).path;
    truncateSync(oldest, 2 ** 26 - 2 * 262145 + over);
    const time = new Date(Date.now() - 60000);
    utimesSync(oldest, time, time);
    expect(existsSync(saved(root).path)).toBe(true);
    expect(existsSync(oldest)).toBe(over === 0);
    expect(existsSync(newer)).toBe(true);
  });
}
test("expired answers are removed and unrelated files and links survive", () => {
  const root = device();
  const old = saved(root).path;
  const folder = join(root, "tool-answers");
  const other = join(folder, "other.json");
  writeFileSync(other, "mine");
  const link = join(folder, "answer-" + randomUUID() + ".json");
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  for (const path of [old, other]) utimesSync(path, 1, 1);
  expect(existsSync(saved(root).path)).toBe(true);
  expect(existsSync(old)).toBe(false);
  expect(readFileSync(other, "utf8")).toBe("mine");
  expect(existsSync(link)).toBe(true);
});

test("only expired private save remnants in the answer folder are removed", () => {
  const root = device();
  const original = saved(root).path;
  const folder = join(root, "tool-answers");
  const windows = process.platform === "win32";
  const name = () =>
    windows
      ? ".private-" + randomUUID().slice(0, 6)
      : "answer-" + randomUUID() + ".json." + randomUUID() + ".tmp";
  function remnant(path: string, expired = true) {
    if (windows) mkdirSync(path);
    const entry = windows ? join(path, "entry") : path;
    writeFileSync(entry, "mine");
    if (expired) {
      utimesSync(entry, 1, 1);
      utimesSync(path, 1, 1);
    }
    return path;
  }
  const stale = remnant(join(folder, name()));
  const fresh = remnant(join(folder, name()), false);
  const unrelated = remnant(join(folder, name() + "x"));
  const outside = remnant(join(root, name()));
  const link = join(folder, name());
  symlinkSync(windows ? outside : root, link, windows ? "junction" : "dir");
  if (windows) {
    const empty = join(folder, name());
    mkdirSync(empty);
    utimesSync(empty, 1, 1);
    expect(existsSync(saved(root).path)).toBe(true);
    expect(existsSync(empty)).toBe(false);
  }
  expect(existsSync(saved(root).path)).toBe(true);
  expect(existsSync(stale)).toBe(false);
  for (const path of [fresh, unrelated, outside, link, original])
    expect(existsSync(path)).toBe(true);
  expect(readFileSync(windows ? join(outside, "entry") : outside, "utf8")).toBe(
    "mine",
  );
});
test.skipIf(process.platform === "win32")(
  "a replaceable link cannot redirect a save",
  () => {
    const parent = device();
    const target = device();
    const link = join(parent, "link");
    symlinkSync(target, link);
    chmodSync(parent, 0o777);
    expect(saved(join(link, "missing", "root")).path).toBeUndefined();
    expect(fs.readdirSync(target)).toEqual([]);
    const unsafe = join(parent, "missing");
    expect(saved(unsafe).path).toBeUndefined();
    expect(existsSync(unsafe)).toBe(false);
  },
);
for (const kind of ["owner", "root", "foreign", "nested foreign"]) {
  test.skipIf(process.platform === "win32")(
    "device link owned by " + kind,
    () => {
      const parent = device();
      const target = device();
      const link = join(parent, "link");
      const alias = join(parent, "alias");
      symlinkSync(target, link);
      symlinkSync("link", alias);
      chmodSync(parent, 0o1777);
      const lstat = fs.lstatSync;
      const owner = spyOn(fs, "lstatSync").mockImplementation(((
        ...args: Parameters<typeof lstat>
      ) => {
        const stat = lstat(...args);
        if (args[0] === link && kind !== "owner")
          Object.assign(stat!, {
            uid: kind === "root" ? 0n : BigInt(process.geteuid!()) + 1n,
          });
        return stat;
      }) as typeof lstat);
      try {
        const info = saved(
          join(kind === "nested foreign" ? alias : link, "missing", "root"),
        );
        if (kind.endsWith("foreign")) {
          expect(info.path).toBeUndefined();
          expect(info.message).toContain("Another account");
          expect(fs.readdirSync(target)).toEqual([]);
        } else
          expect(
            realpathSync(info.path).startsWith(
              join(target, "missing", "root", "tool-answers") + "/",
            ),
          ).toBe(true);
      } finally {
        owner.mockRestore();
      }
    },
  );
}
test("an expired answer held open does not prevent saving", () => {
  const root = device();
  const old = saved(root).path;
  utimesSync(old, 1, 1);
  const fd = openSync(old, "r");
  try {
    expect(existsSync(saved(root).path)).toBe(true);
    expect(readFileSync(fd, "utf8")).toBe(JSON.stringify(large));
  } finally {
    closeSync(fd);
  }
});
test.skipIf(process.platform !== "win32")(
  "an owned device junction saves through the private target",
  () => {
    const parent = device(),
      target = device(),
      link = join(parent, "device");
    symlinkSync(target, link, "junction");
    const info = saved(link);
    expect(info.path).toBeDefined();
    expect(
      existsSync(
        join(target, "tool-answers", info.path.split(/[\\/]/).at(-1)!),
      ),
    ).toBe(true);
  },
);
test("an answer larger than the folder cap reports bytes and preserves previous answers", () => {
  const root = device(),
    previous = saved(root).path;
  const info = saved(root, sized(67108865));
  expect(info.message).toContain("67108865 bytes");
  expect(existsSync(previous)).toBe(true);
});
