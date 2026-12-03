import { PrivateFilesUnavailable } from "../../../src/ports/private-files.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  inspectWindowsDirectory,
  type WindowsDirectoryApi,
} from "../../../src/adapters/process/windows-folder.ts";

setDefaultTimeout(30_000);

function fixture(fault = "") {
  const handle = 42n;
  const calls: string[] = [];
  const seen: unknown[] = [];
  const api: WindowsDirectoryApi = {
    open() {
      calls.push("open");
      if (fault === "init") throw new Error("native unavailable");
      return fault === "open" ? -1n : handle;
    },
    information(value, bytes) {
      seen.push(value);
      calls.push("type");
      bytes.writeUInt32LE(
        fault === "file" ? 0x80 : fault === "reparse" ? 0x410 : 0x10,
      );
      bytes.writeUInt32LE(11, 28);
      bytes.writeUInt32LE(7, 44);
      bytes.writeUInt32LE(9, 48);
      return fault !== "type";
    },
    finalPath(value, bytes) {
      seen.push(value);
      calls.push("location");
      const path = "C:\\real\\folder ";
      bytes.write(path, "utf16le");
      return fault === "location"
        ? 0
        : fault === "long"
          ? bytes.length
          : path.length;
    },
    security(value) {
      seen.push(value);
      calls.push("security");
      if (fault === "owner" || fault === "permissions") throw new Error(fault);
      return {
        owner: "S-1-5-21-123",
        descriptor: "D:P(A;OICI;FA;;;S-1-5-21-123)",
      };
    },
    close(value) {
      seen.push(value);
      calls.push("close");
    },
  };
  return { api, handle, seen, calls };
}

test("Windows directory identity and security use the same retained handle", () => {
  const f = fixture();
  const folder = inspectWindowsDirectory("C:\\alias\\folder ", f.api);
  expect(folder).toMatchObject({
    dev: 11n,
    ino: (7n << 32n) | 9n,
    realPath: "C:\\real\\folder ",
    owner: "S-1-5-21-123",
    descriptor: "D:P(A;OICI;FA;;;S-1-5-21-123)",
  });
  expect(f.calls).toEqual(["open", "type", "location", "security"]);
  expect(f.seen.every((value) => value === f.handle)).toBe(true);
  folder.close();
  expect(f.calls.at(-1)).toBe("close");
});

for (const fault of [
  "init",
  "open",
  "type",
  "file",
  "reparse",
  "location",
  "long",
  "owner",
  "permissions",
])
  test(`Windows directory inspection releases resources after ${fault} failure`, () => {
    const f = fixture(fault);
    expect(() => inspectWindowsDirectory("C:\\folder", f.api)).toThrow();
    expect(f.calls.filter((call) => call === "close")).toHaveLength(
      fault === "init" || fault === "open" ? 0 : 1,
    );
    expect(f.seen.every((value) => value === f.handle)).toBe(true);
  });

test("directory inspection preserves its original error when close also throws", () => {
  const f = fixture("owner");
  f.api.close = () => {
    throw new Error("cleanup");
  };
  try {
    inspectWindowsDirectory("C:\\folder", f.api);
  } catch (error) {
    expect(error).toBeInstanceOf(PrivateFilesUnavailable);
    if (error instanceof PrivateFilesUnavailable) {
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toBe("owner");
      expect(error.cleanupFailure).toBeInstanceOf(Error);
      expect((error.cleanupFailure as Error).message).toBe("cleanup");
    }
    return;
  }
  throw new Error("Expected typed inspection failure");
});
