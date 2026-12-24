import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { powerShellArgs } from "../../powershell.ts";
import { killOwned } from "../../tools/owned-process.ts";

setDefaultTimeout(40_000);

const node = Bun.which("node")!;
const CHILD_LIFETIME_MS = 15_000;
const root = mkdtempSync(join(tmpdir(), "forge-handoff-output-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

const launcher = join(root, "launcher.mjs");
writeFileSync(
  launcher,
  `import { createProcessHandoff } from ${JSON.stringify(
    pathToFileURL(
      join(
        import.meta.dirname,
        "../../../dist/src/adapters/process/handoff.js",
      ),
    ).href,
  )};
import { processStartTime } from ${JSON.stringify(import.meta.resolve("../../tools/owned-process.ts"))};
await createProcessHandoff().start(
  { kind: "resolved", path: process.execPath },
  ["-e", "setTimeout(() => {}, ${CHILD_LIFETIME_MS})"],
  {
    cwd: ${JSON.stringify(tmpdir())},
    env: { SystemRoot: process.env.SystemRoot },
    onStarted: (pid) => process.stdout.write(JSON.stringify({ pid, started: processStartTime(pid) })),
  },
);
`,
);

test.skipIf(process.platform !== "win32").each([
  ["node", node, [launcher]],
  ["cmd", "cmd.exe", ["/d", "/c", "call", node, launcher]],
  ["PowerShell", "powershell.exe", powerShellArgs(`& "${node}" "${launcher}"`)],
])(
  "output captured through %s closes while the background process still runs",
  async (_, file, args) => {
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    await once(child, "close");
    const { pid, started } = JSON.parse(stdout || '{"pid":0}') as {
      pid: number;
      started?: string;
    };
    const stillRunning = killOwned(pid, started);
    expect(stderr).toBe("");
    expect(pid).toBeGreaterThan(0);
    expect(
      started,
      `start time unread, so PID ${pid} was left running`,
    ).toBeString();
    expect(stillRunning).toBe(true);
  },
);
