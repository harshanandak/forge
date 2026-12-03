import { expect, setDefaultTimeout, test } from "bun:test";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";

setDefaultTimeout(30_000);

function fixture(fault = "") {
  const handles: number[] = [];
  const closed: unknown[] = [];
  const access: unknown[] = [];
  const freed: unknown[] = [];
  const invoke = (name: string, args: unknown[]): unknown => {
    const out = (index: number, value: unknown) => {
      (args[index] as unknown[])[0] = value;
    };
    if (name === "OpenProcessToken") {
      out(2, 1);
      return true;
    }
    if (name === "GetTokenInformation") {
      out(4, 8);
      return true;
    }
    if (name === "ConvertSidToStringSidW") {
      out(1, "S-1-5-21-1");
      return true;
    }
    if (name === "ConvertStringSecurityDescriptorToSecurityDescriptorW") {
      out(2, "descriptor");
      return true;
    }
    if (name === "GetSecurityDescriptorOwner") {
      if (fault === "owner" && handles.length) return false;
      out(1, "sid");
      return true;
    }
    if (name === "CreateFileW") {
      access.push(args[1]);
      if (fault === "open") return -1n;
      const handle = handles.length + 10;
      handles.push(handle);
      return handle;
    }
    if (name === "GetFileInformationByHandle") {
      if (fault === "metadata") return false;
      const bytes = args[1] as Buffer;
      bytes.writeUInt32LE(0x10);
      return true;
    }
    if (name === "GetFinalPathNameByHandleW") {
      if (fault === "location") return 0;
      const path = "C:\\real";
      (args[1] as Buffer).write(path, "utf16le");
      return path.length;
    }
    if (name === "GetSecurityInfo") {
      if (fault === "dacl") return 5;
      out(7, "descriptor");
      return 0;
    }
    if (name === "ConvertSecurityDescriptorToStringSecurityDescriptorW") {
      if (fault === "permissions") return false;
      out(3, "D:P(A;OICI;FA;;;S-1-5-21-1)");
      return true;
    }
    if (name === "LocalFree") {
      freed.push(args[0]);
      return null;
    }
    if (name === "CloseHandle") {
      if (handles.includes(Number(args[0]))) closed.push(args[0]);
      if (fault === "close-zero" && args[0] === 11) return false;
      if (fault === "close-throw" && args[0] === 11)
        throw new Error("close failed");
      return true;
    }
    return 0;
  };
  const native = {
    load: (_name: string) => ({
      func:
        (declaration: string) =>
        (...args: unknown[]) =>
          invoke(/__stdcall (\w+)\(/.exec(declaration)![1]!, args),
    }),
    decode: (value: unknown, _type: unknown) =>
      Buffer.isBuffer(value) ? "sid" : value,
    struct: (_fields: Record<string, string>) => "struct",
    sizeof: (_type: unknown) => 8,
  };
  return { native, handles, closed, access, freed };
}

test("native folder opens request data access so share-delete exclusion blocks replacement", () => {
  const f = fixture();
  const native = windowsPrivateFiles(f.native);
  const folder = native.inspectDirectory!("C:\\folder");
  expect(Number(f.access[0]) & 1).toBe(1);
  folder.close();
  expect(f.closed).toEqual(f.handles);
});

for (const fault of [
  "open",
  "metadata",
  "owner",
  "dacl",
  "permissions",
  "location",
])
  test(`native ${fault} failure closes its folder handle`, () => {
    const f = fixture(fault);
    const native = windowsPrivateFiles(f.native);
    expect(() => native.inspectDirectory!("C:\\folder")).toThrow();
    expect(f.closed).toEqual(f.handles);
    if (fault === "owner" || fault === "permissions")
      expect(f.freed).toContain("descriptor");
  });

for (const fault of ["close-zero", "close-throw"])
  test(`native ${fault} is reported when several folders are held`, () => {
    const f = fixture(fault);
    const native = windowsPrivateFiles(f.native);
    const folders = ["a", "b", "c"].map((name) =>
      native.inspectDirectory!(name),
    );
    folders[0]!.close();
    expect(() => folders[1]!.close()).toThrow();
    folders[2]!.close();
    expect(f.closed).toEqual(f.handles);
  });
