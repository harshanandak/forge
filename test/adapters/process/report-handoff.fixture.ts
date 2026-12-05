import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  fstatSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { createProcessHandoff } from "../../../src/adapters/process/handoff.ts";
import { createDesktopLauncher } from "../../../src/adapters/process/index.ts";
import { reportFixture } from "../../blocks/report/fixtures.ts";

export function waitForFile(root: string, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(5_000);
    const watcher = watch(root, { signal }, check);
    const missing = new Error(`Missing ${name}`);
    signal.addEventListener("abort", () => reject(missing), { once: true });
    watcher.on("error", reject);
    check();
    function check() {
      if (!existsSync(join(root, name))) return;
      watcher.close();
      resolve();
    }
  });
}

export async function releaseAndRecord(
  recorded: Promise<void>,
  release: () => void,
): Promise<void> {
  await Promise.all([recorded, Promise.resolve().then(release)]);
}

export async function recordAndLaunch(
  record: () => Promise<void>,
  launch: () => Promise<void>,
): Promise<void> {
  await record();
  await launch();
}

export async function session() {
  if (process.platform === "darwin") {
    const { default: native } = await import("koffi");
    const libc = native.load("/usr/lib/libSystem.B.dylib");
    const group = libc.func("int getpgid(int pid)")(0) as number;
    const id = libc.func("int getsid(int pid)")(0) as number;
    if (group <= 0 || id <= 0) {
      throw new Error("Could not read the fixture's process group and session");
    }
    return { pid: process.pid, group, session: String(id) };
  }
  const [group, session] = execFileSync(
    "/bin/ps",
    ["-o", "pgid=", "-o", "sid=", "-p", String(process.pid)],
    { encoding: "utf8", timeout: 2_000 },
  )
    .trim()
    .split(/\s+/);
  return { pid: process.pid, group: Number(group), session };
}

async function reportReply(root: string, mode: string) {
  let reports = 0;
  let starts = 0;
  let unrefs = 0;
  let rejected = false;
  using fixture = reportFixture();
  fixture.configure({});
  await fixture.withAssembly(async ({ cli }) => {
    const reply = await cli(["report", "create", "Handoff contract fixture"]);
    reports++;
    const signal = new AbortController();
    if (mode === "cancel") signal.abort();
    const handoff = createProcessHandoff(() => {
      starts++;
      if (mode === "throw") throw new Error("Synchronous spawn failure");
      const child = new EventEmitter();
      queueMicrotask(() => {
        if (mode === "error")
          child.emit("error", new Error("Asynchronous spawn failure"));
        else child.emit("spawn");
      });
      return Object.assign(child, { unref: () => unrefs++ });
    });
    await handoff
      .start({ kind: "resolved", path: process.execPath }, [], {
        cwd: root,
        env: {},
        signal: signal.signal,
      })
      .catch(() => {
        rejected = true;
      });
    process.stdout.write(reply.stdout);
    process.exitCode = reply.exitCode;
  });
  writeFileSync(
    join(root, mode),
    JSON.stringify({ reports, starts, unrefs, rejected }),
  );
}

if (import.meta.main) {
  const [, script, mode, root, ...argv] = process.argv;
  if (script === undefined || root === undefined || mode === undefined)
    throw new Error("Missing fixture arguments");
  if (mode === "parent") {
    await recordAndLaunch(
      async () => {
        writeSync(1, JSON.stringify(await session()));
      },
      () =>
        createDesktopLauncher().launch(
          { kind: "resolved", path: process.execPath },
          [script, "child", root, ...argv],
          { cwd: root, env: {} },
        ),
    );
  } else if (mode === "release-failure") {
    const { promise, reject } = Promise.withResolvers<void>();
    const releaseError = new Error("Injected release write failure");
    try {
      await releaseAndRecord(promise, () => {
        queueMicrotask(() => reject(new Error("Missing marker")));
        throw releaseError;
      });
      throw new Error("Expected the release write to fail");
    } catch (error) {
      if (error !== releaseError) throw error;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  } else if (mode === "child") {
    await waitForFile(root, "release");
    const devNull = statSync("/dev/null");
    const stdio = [0, 1, 2].map((fd) => {
      const actual = fstatSync(fd);
      return actual.isCharacterDevice() && actual.rdev === devNull.rdev;
    });
    writeFileSync(
      join(root, "writing"),
      JSON.stringify({ argv, stdio, ...(await session()) }),
    );
    renameSync(join(root, "writing"), join(root, "marker"));
  } else {
    await reportReply(root, mode);
  }
}
