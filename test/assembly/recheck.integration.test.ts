import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { recheckRecords } from "../../src/assembly/recheck.ts";

test("recheckRecords reads real git for accented names, merge resolutions and nested projects", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-recheck-git-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  ) as Record<string, string>;
  const git = (date: string, ...args: string[]) =>
    spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      env: {
        ...env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    });
  const commit = (date: string, text: string) => {
    writeFileSync(join(root, "merged.ts"), text);
    expect(git(date, "commit", "-qam", text).status).toBe(0);
  };
  const before = "2026-01-01T00:00:00Z";
  const after = "2026-01-03T00:00:00Z";
  try {
    git(before, "init", "-q", "-b", "main");
    git(before, "config", "user.email", "recheck@example.test");
    git(before, "config", "user.name", "Recheck Test");
    writeFileSync(join(root, "merged.ts"), "base");
    git(before, "add", ".");
    git(before, "commit", "-qm", "base");
    git(before, "switch", "-qc", "side");
    commit(before, "side");
    git(before, "switch", "-q", "main");
    commit(before, "main");
    expect(git(after, "merge", "-q", "side").status).toBe(1);
    commit(after, "resolved");
    writeFileSync(join(root, "café.ts"), "new");
    mkdirSync(join(root, "app"));
    writeFileSync(join(root, "app", "inner.ts"), "new");
    git(after, "add", ".");
    expect(git(after, "commit", "-qm", "accent").status).toBe(0);
    const port = createProcessPort({
      supervision: {
        cleanupTimeoutMs: 1_000,
        pollIntervalMs: 25,
        drainTimeoutMs: 1_000,
        maxConcurrent: 1,
      },
    });
    const recheck = (folder: string, paths: readonly string[]) =>
      recheckRecords({
        root: folder,
        records: [
          {
            name: "guide-a",
            recordDate: "2026-01-02T00:00:00Z",
            paths,
          },
        ],
        process: port,
        executable: port.resolve("git", env),
        env,
        remainingMs: () => 20_000,
      });
    expect(await recheck(root, ["merged.ts", "café.ts"])).toMatchObject({
      kind: "hints",
      hints: [{ path: "merged.ts" }, { path: "café.ts" }],
    });
    const project = join(root, "app");
    expect(await recheck(project, ["inner.ts"])).toMatchObject({
      kind: "hints",
      hints: [{ path: "inner.ts" }],
    });
    const monitor = join(root, "monitor.sh");
    writeFileSync(monitor, "#!/bin/sh\ntouch monitor-ran\n", { mode: 0o755 });
    git(after, "config", "core.fsmonitor", "./monitor.sh");
    const clean = join(root, "clean.sh");
    writeFileSync(clean, "#!/bin/sh\ntouch filter-ran\ncat\n", { mode: 0o755 });
    git(after, "config", "filter.probe.clean", "./clean.sh");
    writeFileSync(join(root, ".gitattributes"), "caf* filter=probe\n");
    writeFileSync(join(root, "café.ts"), "new");
    writeFileSync(join(project, "inner.ts"), "edited");
    expect(await recheck(project, ["inner.ts"])).toMatchObject({
      kind: "hints",
      hints: [{ path: "inner.ts", changedAt: "in uncommitted work" }],
    });
    expect(await recheck(root, ["café.ts"])).toMatchObject({
      kind: "hints",
      hints: [{ path: "café.ts" }],
    });
    expect(existsSync(join(root, "filter-ran"))).toBe(false);
    expect(existsSync(join(root, "monitor-ran"))).toBe(false);
    git(after, "diff", "--name-only", "HEAD");
    expect(existsSync(join(root, "filter-ran"))).toBe(true);
    expect(existsSync(join(root, "monitor-ran"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
