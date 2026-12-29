import { expect, test } from "bun:test";
import { describeHandles } from "./workerd-handles.fixture.ts";

test("busy fixture diagnostics expose only holder fields and fixture-relative paths", () => {
  const output = describeHandles(
    "C:/Users/TESTUS~1/Temp/workerd-test",
    [
      "Node Host.exe pid: 42 type: File  1AC: c:\\users\\testus~1\\TEMP\\workerd-test\\file name",
      "other.exe pid: 7 type: File  10: C:/Users/Test User/Temp/workerd-test-other/private",
      "node.exe pid: 9 type: File  ABC: C:/Users/TESTUS~1/Temp/workerd-test/../private",
      "error opening C:/Users/Test User/private",
    ].join("\r\n"),
  );
  expect(output).toBe(
    "Node Host.exe 42 File file name\nother.exe 7 File <other path>\nnode.exe 9 File <other path>\nUnparsed lines: 1",
  );
}, 1000);
