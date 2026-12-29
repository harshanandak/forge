import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import { createProcessHandoff } from "../../../src/adapters/process/handoff.ts";
import { processStartTime } from "../../tools/owned-process.ts";

const [role, root, mode] = process.argv.slice(2) as [string, string, string];
const file = import.meta.filename;
const executable = { kind: "resolved", path: process.execPath } as const;
const options = {
  cwd: import.meta.dirname,
  env: { SystemRoot: process.env.SystemRoot ?? "" },
};
if (role === "parent") {
  const port = createProcessPort({
    supervision: {
      cleanupTimeoutMs: 1000,
      pollIntervalMs: 20,
      drainTimeoutMs: 100,
      maxConcurrent: 1,
    },
  });
  if (mode !== "SIGKILL") {
    await createProcessHandoff().start(
      executable,
      [file, "daemon", root],
      options,
    );
    void port.run(executable, [file, "child", root], {
      ...options,
      timeoutMs: 20000,
      maxOutputBytes: 1024,
    });
  }
  void port.run(executable, [file, process.argv[5] ?? "tunnel", root], {
    ...options,
    ...(process.argv[5] ? { toolServer: true } : { tunnel: true }),
    timeoutMs: 20000,
    maxOutputBytes: 1024,
  });
  const ready =
    mode === "SIGKILL"
      ? [process.argv[5] ?? "tunnel"]
      : ["daemon", "grandchild", "tunnel"];
  const timer = setInterval(() => {
    if (!ready.every((name) => existsSync(join(root, name)))) return;
    clearInterval(timer);
    if (mode === "exit") process.exit(23);
    if (mode === "throw") throw new Error("fixture failure");
    process.kill(process.pid, mode);
  }, 20);
} else {
  writeFileSync(
    join(root, role + ".tmp"),
    JSON.stringify([process.pid, processStartTime(process.pid)]),
  );
  renameSync(join(root, role + ".tmp"), join(root, role));
  if (role === "child")
    spawn(process.execPath, [file, "grandchild", root], {
      windowsHide: true,
      stdio: "ignore",
    });
  setTimeout(() => {}, 30000);
}
