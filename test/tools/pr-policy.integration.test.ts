import { expect, test, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { gitExecutable } from "../../tools/git-executable.ts";
import { prPolicy } from "../../tools/ci/pr-policy.ts";

setDefaultTimeout(30000);
test("PR policy reads both trees, counts thresholds and fails on missing history", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-policy-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, { cwd, encoding: "utf8" }).trim();
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    write(".forge/a", "a");
    write("tools/remove.ts", "process.platform === 'win32'");
    write("test/structure/block-imports.json", '{"a":{"b":2}}');
    const base = commit();
    let previous = base;
    const next = () => {
      const head = commit();
      const result = prPolicy(previous, head, cwd);
      previous = head;
      return result;
    };
    write("tools/a.ts", "a\n".repeat(299));
    write("src/core/b.ts", "b");
    expect(next()).toMatchObject({
      class: "clean",
      nonTestLines: 300,
      subsystems: ["src/core", "tools"],
    });
    write("tools/c.ts", "c\n".repeat(301));
    expect(next()).toMatchObject({ class: "flagged", nonTestLines: 301 });
    for (const path of ["tools/d.ts", "src/core/d.ts", "src/ports/d.ts"])
      write(path, "d");
    expect(next().class).toBe("flagged");
    write("src/assembly/cloud-credential.ts", "a");
    expect(next().class).toBe("owner");
    write("bun.lock", "lock");
    expect(next()).toMatchObject({ class: "flagged", nonTestLines: 0 });
    write("src/blocks/unrecognized/entry.ts", "a");
    expect(next().reasons).toContain("unknown");
    rmSync(join(cwd, "tools/remove.ts"));
    expect(next()).toMatchObject({ class: "flagged", nonTestLines: 1 });
    renameSync(join(cwd, ".forge/a"), join(cwd, "tools/a"));
    expect(next().class).toBe("owner");
    write("tools/blob", Buffer.from([0, 1]));
    expect(next().class).toBe("flagged");
    write("test/structure/block-imports.json", '{"a":{"b":1}}');
    expect(next().class).toBe("clean");
    write("test/structure/block-imports.json", '{"a":{"b":2}}');
    expect(next().class).toBe("owner");
    expect(() => prPolicy("0".repeat(40), base, cwd)).toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
