import { expect, setDefaultTimeout, test } from "bun:test";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";

import {
  nativeFolderFixture as fixture,
  throwNative,
} from "../../fixtures/windows-native-folder.ts";

setDefaultTimeout(30_000);

function expectUnavailable(action: () => unknown) {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "PRIVATE_FILES_UNAVAILABLE" });
    return;
  }
  throw new Error("Expected a typed native failure");
}

test("native folder opens request data access so share-delete exclusion blocks replacement", () => {
  const f = fixture();
  const native = windowsPrivateFiles(f.native);
  const folder = native.inspectDirectory!("C:\\folder");
  expect(Number(f.access[0]) & 1).toBe(1);
  expect(Number(f.flags[0]) & 0x00200000).toBe(0x00200000);
  expect(Number(f.flags[0]) & 0x02000000).toBe(0x02000000);
  folder.close();
  expect(f.closed).toEqual(f.handles);
});

for (const fault of [
  "open",
  "open-raw",
  "metadata",
  "owner",
  "dacl",
  "permissions",
  "location",
])
  test(`native ${fault} failure closes its folder handle`, () => {
    const f = fixture(fault);
    const native = windowsPrivateFiles(f.native);
    expectUnavailable(() => native.inspectDirectory!("C:\\folder"));
    expect(f.closed).toEqual(f.handles);
    if (fault === "owner" || fault === "permissions")
      expect(f.freed).toContain("descriptor");
  });

for (const fault of ["close-zero", "close-throw", "close-raw"])
  test(`native ${fault} is reported when several folders are held`, () => {
    const f = fixture(fault);
    const native = windowsPrivateFiles(f.native);
    const folders = ["a", "b", "c"].map((name) =>
      native.inspectDirectory!(name),
    );
    folders[0]!.close();
    expectUnavailable(() => folders[1]!.close());
    folders[2]!.close();
    expect(f.closed).toEqual(f.handles);
  });

test("native init normalizes a non-Error throw", () => {
  const f = fixture();
  f.native.load = () => {
    return throwNative(null);
  };
  expectUnavailable(() => windowsPrivateFiles(f.native));
});
