import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackGroup } from "../../../src/adapters/process/process-tree.ts";
import { waitUntilGone } from "../../node-fixtures/process/liveness.ts";
import { killOwned, processStartTime } from "../../tools/owned-process.ts";

for (const mode of ["exit", "throw", "SIGINT", "SIGTERM"]) {
  const signal = mode.startsWith("SIG");
  test.skipIf(signal && process.platform === "win32")(
    `owner ${mode} ends command, grandchild and tunnel but preserves handoff`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-owner-"));
      const record = (name: string) =>
        JSON.parse(readFileSync(join(root, name), "utf8")) as [number, string];
      try {
        const result = spawnSync(
          process.execPath,
          [
            join(import.meta.dirname, "owner-exit.fixture.ts"),
            "parent",
            root,
            mode,
          ],
          {
            windowsHide: true,
            timeout: 12000,
            killSignal: "SIGKILL",
            encoding: "utf8",
          },
        );
        expect(result.error).toBeUndefined();
        if (signal) expect(result.signal).toBe(mode as NodeJS.Signals);
        else expect(result.status).toBe(mode === "exit" ? 23 : 1);
        if (mode === "throw")
          expect(result.stderr).toContain("fixture failure");
        expect(
          await waitUntilGone(
            ["child", "grandchild", "tunnel"].map((name) => record(name)[0]),
          ),
        ).toBe(true);
        const [pid, started] = record("daemon");
        expect(started).toBeTruthy();
        expect(processStartTime(pid)).toBe(started);
      } finally {
        for (const name of ["grandchild", "child", "tunnel", "daemon"])
          if (existsSync(join(root, name))) killOwned(...record(name));
        rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    25000,
  );
}

test.skipIf(process.platform === "win32")(
  "a host that handles a signal once still finishes its own shutdown",
  () => {
    const source = new URL(
      "../../../src/adapters/process/process-tree.ts",
      import.meta.url,
    ).href;
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `const { trackGroup } = await import(${JSON.stringify(source)});
process.once("SIGTERM", () => setTimeout(() => {
  console.log("host finished");
  process.exit(0);
}, 50));
trackGroup(() => console.log("group ended"));
setInterval(() => {}, 1000);
process.kill(process.pid, "SIGTERM");`,
      ],
      { timeout: 10_000, killSignal: "SIGKILL", encoding: "utf8" },
    );
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("host finished\ngroup ended\n");
  },
  15_000,
);

test("group supervision shares exit listeners and releases them after disposal", () => {
  const counts = () =>
    ["exit", "SIGINT", "SIGTERM"].map((name) => process.listenerCount(name));
  const before = counts();
  const active = before.map((count) => count + 1);
  const first = trackGroup(() => {});
  try {
    const second = trackGroup(() => {});
    try {
      expect(counts()).toEqual(active);
    } finally {
      second();
    }
    expect(counts()).toEqual(active);
  } finally {
    first();
  }
  expect(counts()).toEqual(before);
}, 5000);

for (const slot of ["tunnel", "toolServer"])
  test.skipIf(process.platform !== "linux")(
    `a Node ${slot} ends even when SIGKILL prevents owner cleanup`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-tunnel-"));
      const marker = join(root, slot);
      try {
        const result = spawnSync(
          Bun.which("node")!,
          [
            join(import.meta.dirname, "owner-exit.fixture.ts"),
            "parent",
            root,
            "SIGKILL",
            ...(slot === "toolServer" ? [slot] : []),
          ],
          { timeout: 12000, killSignal: "SIGKILL", encoding: "utf8" },
        );
        expect(result.error).toBeUndefined();
        expect(result.signal, result.stderr).toBe("SIGKILL");
        const [pid] = JSON.parse(readFileSync(marker, "utf8")) as [
          number,
          string,
        ];
        expect(await waitUntilGone([pid])).toBe(true);
      } finally {
        if (existsSync(marker))
          killOwned(
            ...(JSON.parse(readFileSync(marker, "utf8")) as [number, string]),
          );
        rmSync(root, { recursive: true, force: true });
      }
    },
    20000,
  );
