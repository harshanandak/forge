import { createServer } from "node:net";
import { expect, test, setDefaultTimeout } from "bun:test";
import {
  writeFileSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "../../src/assembly/serve/background.ts";
import { freePort } from "./support.ts";
setDefaultTimeout(45000);
for (const mode of [
  "foreground-health",
  "foreground-health-plain",
  "foreground-opening-plain",
  "foreground-binding-plain",
  "foreground-health-term",
  "foreground-health-mixed",
  "foreground-health-project",
  "foreground-binding-close-plain",
  "foreground-health-close",
  "foreground-health-failed",
  "foreground-ready",
  "foreground-close",
  "foreground-bind-error",
  "record-once",
  "record-invalid",
  "record-missing-live",
  "record-missing-gone",
  "opening",
  "binding",
  "foreground-opening",
  "foreground-binding",
  "lookup-once",
  "lookup-unknown",
  "lookup-abort",
  "cleanup-success",
  "confirmed-exit",
  "cleanup",
  "read-error",
  "abort-before",
  "abort-wait",
  "abort-after",
  "death",
  "late",
  "running",
  "ok",
  "denied",
  "expired",
  "owner",
  "pending",
  "oversize",
  "count",
  "unknown",
]) {
  test("background approval " + mode, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-bg-")),
      dataDir = join(root, "home"),
      port = await freePort();
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "approval-driver.ts"),
        JSON.stringify({
          dataDir,
          project: "workshop",
          host: "127.0.0.1",
          port,
          approve: mode.endsWith("-plain")
            ? undefined
            : "https://example.org/sample",
          background: !mode.startsWith("foreground-"),
        }),
      ],
      {
        env: {
          ...process.env,
          HOME: root,
          FORGE_HOME: root,
          TEST_MODE: mode,
          FORGE_HARNESS: "codex",
        },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );
    const stdout = new Response(proc.stdout).text(),
      stderr = new Response(proc.stderr).text();
    try {
      const file = join(root, "observed");
      if (
        mode.startsWith("foreground-health") ||
        mode.endsWith("-plain") ||
        mode === "foreground-ready"
      ) {
        expect(await proc.exited).toBe(0);
        const result = JSON.parse(await stdout) as { message: string };
        const lines = await stderr;
        if (mode === "foreground-ready") {
          expect(lines).toContain("Forge ready");
          expect(result).toMatchObject({ ok: true });
          return;
        }
        expect(lines).not.toContain("Forge ready");
        expect(existsSync(join(root, "published"))).toBe(false);
        expect(existsSync(join(dataDir, "serve.log"))).toBe(false);
        const listener = createServer();
        await new Promise<void>((resolve, reject) =>
          listener
            .once("error", reject)
            .listen(port, "127.0.0.1", () => listener.close(() => resolve())),
        );
        if (
          mode === "foreground-health-close" ||
          mode === "foreground-health-failed"
        ) {
          expect(lines).toContain(
            "Warning: Could not close the Serve registry.",
          );
          expect(lines).toContain(
            "Warning: Could not close the server cleanly.",
          );
          expect(lines).not.toContain(root);
        }
        if (mode === "foreground-binding-close-plain") {
          expect(lines).toContain(
            "Warning: Could not close the server cleanly.",
          );
          expect(lines).not.toContain(root);
        }
        if (mode === "foreground-health-failed") {
          expect(result.message).toContain("Failed at health");
        } else if (mode.endsWith("-plain")) {
          expect(result.message).toMatch(/Start cancelled.*Retry: .*serve up/);
          expect(result.message).not.toContain("Could not close");
          if (mode !== "foreground-binding-close-plain")
            expect(lines).not.toContain("Could not close");
        } else {
          expect(result).toMatchObject({
            code: "HOME_START_REFUSED",
            message: "Approval cancelled. Run serve up --approve again.",
          });
          if (mode === "foreground-health-close")
            expect(lines).toContain("Could not close the server cleanly");
        }
        return;
      }
      if (mode === "running") {
        await proc.exited;
        expect(existsSync(file)).toBe(false);
        expect(await stdout).toContain("Home is already running");
        return;
      }
      for (
        let i = 0;
        i < 150 && !existsSync(file) && proc.exitCode === null;
        i++
      )
        await Bun.sleep(100);
      expect(existsSync(file)).toBe(true);
      const { pid, folder, background, leak, nonce } = JSON.parse(
        readFileSync(file, "utf8"),
      ) as {
        pid: number;
        nonce: string;
        folder: string;
        background: boolean;
        leak: boolean;
      };
      if (mode.startsWith("foreground-")) {
        await proc.exited;
        if (mode === "foreground-close" || mode === "foreground-bind-error") {
          const result = JSON.parse(await stdout) as { message: string };
          if (mode === "foreground-bind-error")
            expect(await stderr).not.toContain("Could not close");
          expect(result.message).toMatch(
            mode === "foreground-close"
              ? /Failed at stop.*Completed:.*listening.*Could not close/
              : /Failed at start.*Port already in use/,
          );
          return;
        }
        expect(existsSync(join(root, "injected"))).toBe(true);
        expect(existsSync(join(root, "listened"))).toBe(false);
        expect(JSON.parse(await stdout)).toMatchObject({
          code: "HOME_START_REFUSED",
          message: "Approval cancelled. Run serve up --approve again.",
        });
        return;
      }
      expect(background).toBe(true);
      expect(leak).toBe(false);
      if (mode.startsWith("abort") || mode === "death") {
        const marker = join(
          tmpdir(),
          folder,
          mode === "abort-wait" ? "approval" : "decision",
        );
        if (mode !== "abort-before") {
          for (let i = 0; i < 800 && !existsSync(marker); i++)
            await Bun.sleep(10);
          expect(existsSync(marker)).toBe(true);
        } else
          expect(existsSync(join(tmpdir(), folder, "approval"))).toBe(false);
        if (mode === "death") proc.kill();
        else writeFileSync(join(root, "cancel"), "");
      }
      if (mode === "pending") {
        const status = join(tmpdir(), folder, "approval");
        for (let i = 0; i < 50 && !existsSync(status); i++)
          await Bun.sleep(100);
        expect(readFileSync(status, "utf8")).not.toMatch(
          /BCDF-GHJK|device\?code/,
        );
        proc.kill();
      }
      await proc.exited;
      if (mode !== "pending" && mode !== "death") {
        const result = JSON.parse(await stdout) as {
          warnings: { message: string }[];
          elapsed: number;
          ok: boolean;
          code: string;
          message: string;
        };
        const lines = await stderr;
        if (mode.startsWith("record-")) {
          const tries = Number(readFileSync(join(root, "injected"), "utf8"));
          if (mode === "record-missing-gone") expect(tries).toBeGreaterThan(0);
          else expect(tries).toBe(mode === "record-once" ? 2 : 4);
        }
        if (mode.startsWith("abort")) {
          expect(result.code).toBe("HOME_START_REFUSED");
          expect(result.message).toBe(
            "Approval cancelled. Run serve up --approve again.",
          );
          expect(result.elapsed).toBeLessThan(800);
        } else if (mode === "opening" || mode === "binding") {
          expect(existsSync(join(root, "injected"))).toBe(true);
          expect(existsSync(join(root, "listened"))).toBe(false);
          if (mode === "opening")
            expect(existsSync(join(dataDir, "admin.token"))).toBe(false);
          expect(result.ok).not.toBe(true);
        } else if (
          mode === "confirmed-exit" ||
          mode === "record-missing-gone"
        ) {
          expect(result.code).toBe("UNAVAILABLE");
          expect(result.message).toContain("Home did not start");
        } else if (
          mode === "record-invalid" ||
          mode === "record-missing-live" ||
          mode === "lookup-unknown" ||
          mode === "lookup-abort"
        ) {
          expect(result.code).toBe("UNAVAILABLE");
          expect(result.message).toMatch(
            /confirmed.*could not.*forge serve status/i,
          );
          await control(dataDir, true);
        } else if (mode === "cleanup") {
          expect(result.message).toContain("denied");
        } else if (
          [
            "record-once",
            "ok",
            "read-error",
            "cleanup-success",
            "lookup-once",
          ].includes(mode)
        ) {
          if (mode === "cleanup-success") {
            expect(JSON.stringify(result.warnings)).toContain(
              "private startup folder",
            );
            expect(JSON.stringify(result.warnings)).not.toContain(folder);
          }
          if (mode === "read-error" || mode === "lookup-once")
            expect(existsSync(join(root, "injected"))).toBe(true);
          expect(result.ok).toBe(true);
          expect(lines.match(/Code: BCDF-GHJK/g)).toHaveLength(1);
          expect(lines).toMatch(
            /Machine:.*[\s\S]*background.*[\s\S]*device\?code=.*[\s\S]*Code:.*[\s\S]*Pinned Forge/,
          );
          expect(
            (await fetch("http://127.0.0.1:" + port + "/healthz")).ok,
          ).toBe(true);
          expect(readFileSync(join(dataDir, "serve.log"), "utf8")).not.toMatch(
            /BCDF-GHJK|device\?code|nonce|a{43}/,
          );
          expect(
            readFileSync(join(dataDir, "serve.log"), "utf8"),
          ).not.toContain(nonce);
          await control(dataDir, true);
        } else if (
          mode === "denied" ||
          mode === "expired" ||
          mode === "owner" ||
          mode === "late"
        ) {
          expect(result.code).toBe("HOME_START_REFUSED");
          expect(result.message).toContain(mode === "late" ? "owner" : mode);
        } else {
          expect(result.code).toBe("UNAVAILABLE");
          expect(result.message).toContain("Invalid approval message");
        }
      }
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < (mode === "death" ? 15 : 80) && alive(); i++)
        await Bun.sleep(100);
      expect(alive()).toBe(false);
      expect(existsSync(join(tmpdir(), folder))).toBe(false);
    } finally {
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
      if (existsSync(join(dataDir, "serve.log"))) await control(dataDir, true);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
