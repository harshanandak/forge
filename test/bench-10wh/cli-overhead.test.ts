import { setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { emitBench, percentile, runnerInfo, seedRecord } from "./helper.ts";

setDefaultTimeout(30_000);

const binPath = resolve(import.meta.dirname, "../../dist/bin/forge.js");
const actor = { kind: "agent" as const, id: "bench" };
const at = "2026-12-01T00:00:00.000Z";

async function seedProject(issueCount: number, noteCount: number) {
  const dir = mkdtempSync(join(tmpdir(), "forge-bench-cli-"));
  const home = mkdtempSync(join(tmpdir(), "forge-bench-home-"));
  mkdirSync(join(dir, ".forge"), { recursive: true });
  writeFileSync(
    join(dir, ".forge", "config.yaml"),
    [
      "schemaVersion: forge.config/1",
      "blocks:",
      "  work:",
      "    source:",
      "      builtin: forge/work",
      "  memory:",
      "    source:",
      "      builtin: forge/memory",
      "    config:",
      "      scope: bench",
      "",
    ].join("\n"),
  );
  const dbPath = join(dir, ".forge", "state.sqlite");
  const opened = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  new StateOwner(opened.handle.value, { now: () => Date.parse(at) }).initialize();
  let seq = 1;
  opened.handle.value.transaction(() => {
    for (let i = 1; i <= issueCount; i++) {
      const id = `work-${i}`;
      seq = seedRecord(
        opened.handle.value,
        "forge/work",
        `issue:${id}`,
        {
          id,
          prefix: "work",
          title: `CLI bench issue ${i}`,
          status: i % 5 === 0 ? "closed" : "open",
          labels: ["area:state"],
          dependsOn: i > 3 && i % 4 === 0 ? [`work-${i - 1}`] : [],
          createdAt: at,
        },
        actor,
        at,
        seq,
      );
    }
    seq = seedRecord(
      opened.handle.value,
      "forge/work",
      "allocation:issue:work-",
      { prefix: "issue:work-", number: issueCount },
      actor,
      at,
      seq,
    );
    for (let i = 1; i <= noteCount; i++) {
      seq = seedRecord(
        opened.handle.value,
        "forge/memory",
        `note/${String(i).padStart(9, "0")}`,
        {
          text: `Note ${i} about sqlite durability and checkpoint verification token-${i}.`,
          createdAt: at,
          changedAt: at,
          textAt: at,
          scope: "forge",
          tags: ["fact"],
          links: [],
          previous: [],
        },
        actor,
        at,
        seq,
      );
    }
    seq = seedRecord(
      opened.handle.value,
      "forge/memory",
      "meta/note-counter",
      { last: noteCount },
      actor,
      at,
      seq,
    );
  });
  await opened.handle.close();
  return {
    dir,
    home,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function runCli(cwd: string, home: string, args: string[]) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  };
  const t0 = performance.now();
  const proc = Bun.spawn(["node", binPath, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { dt: performance.now() - t0, exitCode, stdout, stderr };
}

for (const count of [20, 500, 5000]) {
  test(`cli spawned overhead at ${count}`, async () => {
    const p = await seedProject(count, 20);
    try {
      const cmds: { label: string; args: string[] }[] = [
        { label: "cli.issue.list", args: ["issue", "list", "--limit", "20", "--json"] },
        { label: "cli.issue.ready", args: ["issue", "ready", "--limit", "20", "--json"] },
        { label: "cli.issue.show", args: ["issue", "show", "work-1", "--json"] },
        { label: "cli.issue.comment", args: ["issue", "comment", "work-1", "--body", "cli bench"] },
      ];
      for (const cmd of cmds) {
        const warm = await runCli(p.dir, p.home, cmd.args);
        const times: number[] = [];
        let lastExit = warm.exitCode;
        let lastErr = warm.stderr.slice(0, 200);
        for (let i = 0; i < 3; i++) {
          const r = await runCli(p.dir, p.home, cmd.args);
          times.push(r.dt);
          lastExit = r.exitCode;
          if (r.exitCode !== 0) lastErr = r.stderr.slice(0, 200);
        }
        const sorted = [...times].sort((a, b) => a - b);
        emitBench({
          name: cmd.label,
          area: "cli",
          count,
          exitCode: lastExit,
          errPreview: lastExit !== 0 ? lastErr : undefined,
          samples: sorted.length,
          minMs: Number(sorted[0]!.toFixed(3)),
          medianMs: Number(percentile(sorted, 50).toFixed(3)),
          p95Ms: Number(percentile(sorted, 95).toFixed(3)),
          runner: runnerInfo(),
        });
      }
    } finally {
      p.cleanup();
    }
  });
}

test("cli strace fsync count if available", async () => {
  const which = Bun.spawnSync(["which", "strace"]);
  if (which.exitCode !== 0) {
    emitBench({ name: "cli.strace", available: false });
    return;
  }
  const p = await seedProject(500, 20);
  try {
    const env = {
      ...process.env,
      HOME: p.home,
      XDG_CONFIG_HOME: join(p.home, ".config"),
      XDG_DATA_HOME: join(p.home, ".local", "share"),
      XDG_STATE_HOME: join(p.home, ".local", "state"),
    };
    for (const [label, args] of [
      ["strace.issue.show", ["issue", "show", "work-1", "--json"]],
      ["strace.issue.comment", ["issue", "comment", "work-1", "--body", "strace"]],
    ] as const) {
      const proc = Bun.spawn(
        ["strace", "-f", "-y", "-e", "trace=fsync,fdatasync", "node", binPath, ...args],
        { cwd: p.dir, env, stdout: "pipe", stderr: "pipe" },
      );
      const stderr = await new Response(proc.stderr).text();
      const exitCode = await proc.exited;
      const fsyncMatches = [...stderr.matchAll(/\bfsync\(\d+<([^>]*)>\)/g)];
      const fdatasyncs = (stderr.match(/\bfdatasync\(/g) ?? []).length;
      const byTarget: Record<string, number> = {};
      for (const m of fsyncMatches) {
        const raw = m[1] ?? "unknown";
        const key = raw.split("/").slice(-2).join("/");
        byTarget[key] = (byTarget[key] ?? 0) + 1;
      }
      emitBench({
        name: label,
        exitCode,
        fsyncs: (stderr.match(/\bfsync\(/g) ?? []).length,
        fdatasyncs,
        byTarget,
      });
    }
  } finally {
    p.cleanup();
  }
});
