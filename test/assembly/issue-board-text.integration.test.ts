import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly, localCall } from "#built-assembly";
import { runCli } from "../../src/surface/cli.ts";
import { success } from "../../src/surface/dispatch.ts";

test("board text preserves warnings and reason order and never marks an empty page ready", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-board-"));
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n",
  );
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  try {
    const holder = {
      session: { id: "A", agent: "builder" },
      actor: { kind: "agent", id: "worker" },
    };
    const expiresAt = "2026-11-10T12:01:00.000Z";
    const blocker = { id: "work-2", holder };
    const row = {
      id: "work-1",
      title: "First\nline",
      holder,
      leaseState: "live",
      expiresAt,
      blockers: [blocker],
      dependents: [],
      dependentsTotal: 24,
      ready: false,
      notReadyBecause: [
        { code: "CLOSED" },
        { code: "HELD", holder, expiresAt },
        { code: "BLOCKED_BY", ...blocker },
      ],
    };
    const page = {
      items: [row, { ...row, id: "work-3", leaseState: "stale" }],
      truncated: false,
      snapshotAt: expiresAt,
    };
    let warn = false;
    const cli = (...args: string[]) =>
      runCli(
        {
          ...assembly.catalog,
          invoke: () =>
            Promise.resolve({
              ...success(
                "issue.board",
                args.includes("work-2")
                  ? { ...page, items: [] }
                  : args.includes("--id")
                    ? { ...page, items: [row] }
                    : page,
              ),
              warnings: warn
                ? [
                    {
                      code: "CONFIG_KEY_IGNORED" as const,
                      message: "Ignored futureSetting",
                    },
                  ]
                : [],
            }),
        },
        ["issue", "board", ...args],
        localCall(assembly),
      );
    expect((await cli("--text")).envelope).toMatchObject({ ok: true });
    const lines = (await cli("--text")).stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("work-1");
    expect(lines[0]).toContain("A/builder live " + expiresAt);
    expect(lines[0]).toContain("work-2 (A/builder)");
    expect(lines[0]).toContain("dependents 24");
    expect(lines[1]).toContain("stale " + expiresAt);
    expect(
      (await cli("--text", "--id", "work-1")).stdout.trimEnd().split("\n"),
    ).toEqual([
      "CLOSED",
      "HELD A/builder " + expiresAt,
      "BLOCKED_BY work-2 (A/builder)",
    ]);
    expect(
      (JSON.parse((await cli("--json")).stdout) as { result: unknown }).result,
    ).toEqual(page);
    expect((await cli("--text", "--id", "work-2")).stdout).not.toContain(
      "READY",
    );
    warn = true;
    expect((await cli("--text")).stdout).toContain("Ignored futureSetting");
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
