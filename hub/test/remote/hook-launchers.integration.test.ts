import { expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import {
  child,
  deny,
  hook,
  hub,
  inTemp,
  silence,
} from "./hook-client-fixture.ts";

setDefaultTimeout(30_000);
const launchers = ["pre-tool", "session-start"] as const;
const missing =
  "Forge hub could not confirm this session (HOOK_UNAVAILABLE).\n";
const throws = 'throw Error("private /path/marker");';
type Name = (typeof launchers)[number];
const failure = (name: Name) => (name === "pre-tool" ? deny(missing) : silence);

function launch(name: Name, source?: string) {
  return inTemp(async (root) => {
    const target = join(root, "dist", "hooks");
    const marker = join(root, "called");
    const launcher = join("bin", name + ".mjs");
    const original = join(hub, launcher);
    await fs.mkdir(join(root, "bin"));
    await fs.mkdir(target, { recursive: true });
    if (await Bun.file(original).exists())
      await fs.copyFile(original, join(root, launcher));
    await fs.writeFile(join(root, "package.json"), '{"type":"module"}');
    if (source !== undefined)
      await fs.writeFile(join(target, name + ".js"), source);
    const result = await hook(name, {}, { MARKER: marker }, [], root);
    return { result, calls: await fs.readFile(marker, "utf8").catch(() => "") };
  });
}

for (const [scenario, source] of [
  ["missing module", undefined],
  ["evaluation failure", throws],
] as const) {
  const title = "H23 launcher catches " + scenario + " for %s";
  test.each(launchers)(title, async (name) => {
    const expected = { result: failure(name), calls: "" };
    expect(await launch(name, source)).toEqual(expected);
  });
}

test.each(launchers)(
  "H23 launcher invokes once and catches runner failure for %s",
  async (name) => {
    const runner = name === "pre-tool" ? "runPreTool" : "runSessionStart";
    for (const [form, body] of [
      ["", "return 0"],
      ["", throws],
      ["async ", throws],
    ] as const) {
      const source = `import { appendFileSync } from "node:fs";
      export ${form}function ${runner}() { appendFileSync(process.env.MARKER, "1"); ${body}; }`;
      const result = body === "return 0" ? silence : failure(name);
      expect(await launch(name, source)).toEqual({ result, calls: "1" });
    }
  },
);

test("H23 emitted hook libraries import without running", async () => {
  for (const name of ["shared", ...launchers]) {
    const url = new URL("../../dist/hooks/" + name + ".js", import.meta.url);
    const present = await Bun.file(url).exists();
    const result = present
      ? await child(["--import", url.href, "-e", ""], "invalid input")
      : { status: -1 };
    expect(result).toEqual(silence);
  }
});
