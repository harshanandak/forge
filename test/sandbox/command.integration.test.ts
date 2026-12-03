import { afterEach, expect, test } from "bun:test";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

afterEach(cleanFixtures);

test("subprocess wrapper passes a bounded deadline", () => {
  const box = fixture();
  const script =
    'const {createRequire,syncBuiltinESMExports}=await import("node:module");' +
    'const child=createRequire(import.meta.url)("node:child_process");' +
    "child.spawnSync=(_file,_args,options)=>({stdout:String(options.timeout)});syncBuiltinESMExports();" +
    'const {command}=await import("' +
    sandboxUrl +
    'command.mjs");console.log(command("fixture",[]).stdout);';
  const result = box.runNode(["--input-type=module", "-e", script]);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("30000");
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "subprocess wrapper isolates environment, input and output limits",
  () => {
    const box = fixture();
    const script =
      'const {command}=await import("' +
      sandboxUrl +
      'command.mjs"); const read=["-c",' +
      '\'printf "%s" "$GH_TOKEN"; cat\']; const closed=command("sh",read);' +
      'const piped=command("sh",read,{input:"fixture"});' +
      'const large=command(process.execPath,["-e","process.stdout.write(\\"x\\".repeat(1024*1024+1))"]);' +
      "console.log(JSON.stringify([closed.status,closed.stdout,piped.status,piped.stdout,large.error?.code]));";
    const result = box.runNode(["--input-type=module", "-e", script], {
      GH_TOKEN: marker,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout) as unknown).toEqual([
      0,
      "",
      0,
      "fixture",
      "ENOBUFS",
    ]);
  },
  30_000,
);
