import { afterEach, expect, test } from "bun:test";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

afterEach(cleanFixtures);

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
