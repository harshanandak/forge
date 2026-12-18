import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(30_000);

const bin = resolve("dist/bin/forge.js");
const query = { query: "stdinprobe", level: "device" };

function fixture() {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "forge-search-input-")));
  const root = join(work, "project");
  const device = join(work, "device");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge/config.yaml"), "blocks:\n  memory: {}\n");
  const run = (args: string[], stdin = "") => {
    const reply = spawnSync("node", [bin, ...args], {
      cwd: root,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: device,
        FORGE_DAEMON: "0",
        FORGE_SESSION: "memory-search-input-test",
      },
      input: stdin,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (reply.error) throw reply.error;
    const result = JSON.parse(reply.stdout) as ResultEnvelope;
    expect(reply.status, reply.stderr).toBe(0);
    expect(result.ok, reply.stdout).toBe(true);
    return result;
  };
  return { run, close: () => rmSync(work, { recursive: true, force: true }) };
}

test("memory search returns the same hits from flags, stdin input and inline input", () => {
  const f = fixture();
  try {
    f.run(
      ["memory", "add", "--input", "-"],
      JSON.stringify({
        level: "device",
        text: "The stdinprobe note proves search input equivalence",
      }),
    );
    const byFlags = f.run([
      "memory",
      "search",
      "--query",
      query.query,
      "--level",
      query.level,
    ]);
    const byStdin = f.run(
      ["memory", "search", "--input", "-"],
      JSON.stringify(query),
    );
    const byStdinEquals = f.run(
      ["memory", "search", "--input=-"],
      JSON.stringify(query),
    );
    const inline = f.run([
      "memory",
      "search",
      "--input",
      JSON.stringify(query),
    ]);
    const hits = (result: ResultEnvelope) =>
      (result.result as { hits: { snippet?: { text?: string } }[] }).hits;
    expect(hits(byFlags)).toHaveLength(1);
    expect(hits(byFlags)[0]?.snippet?.text).toContain("stdinprobe");
    expect(byStdin.result).toEqual(byFlags.result);
    expect(byStdinEquals.result).toEqual(byFlags.result);
    expect(inline.result).toEqual(byFlags.result);
  } finally {
    f.close();
  }
});
