import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import * as adapter from "../../src/adapters/process/index.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { openWindowsJob } from "../../src/adapters/process/windows-job.ts";
import type * as assembly from "../../src/assembly/report-sender-launch.ts";

setDefaultTimeout(30_000);

const windows = process.platform === "win32";
const launchModule = new URL(
  "../../src/assembly/report-sender-launch.ts",
  import.meta.url,
);
const suppressorsModule = new URL(
  "../../src/assembly/report-suppressors.ts",
  import.meta.url,
);
const processAdapter = new URL(
  "../../src/adapters/process/index.ts",
  import.meta.url,
);

function fixture() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-sender-launch-")),
  );
  const bin = join(root, "dist", "bin");
  const senderModule = join(bin, "forge-report-sender.js");
  const host = pathToFileURL(
    join(root, "dist", "src", "adapters", "process", "report-sender-launch.js"),
  );
  const runtime = { execPath: process.execPath, versions: { node: "24.15.0" } };
  const device = join(root, "device");
  const unsafe = join(root, "unsafe");
  const weakParent = join(root, "weak-parent");
  const nested = join(weakParent, "nested");
  const junction = join(root, "junction");
  const missing = join(root, "missing");
  const native = windows ? windowsPrivateFiles() : undefined;
  const privateAcl = native && `D:P(A;OICI;FA;;;${native.sid})`;
  function protect(directory: string) {
    mkdirSync(directory, { mode: 0o700 });
    if (privateAcl) native?.protect(directory, privateAcl);
  }
  mkdirSync(bin, { recursive: true });
  const attempted = join(root, "sender-ran");
  writeFileSync(
    senderModule,
    `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(attempted)}, "started");`,
  );
  protect(device);
  protect(unsafe);
  protect(weakParent);
  protect(nested);
  if (native) {
    native.protect(unsafe, `${privateAcl}(A;OICI;FR;;;WD)`);
    native.protect(weakParent, `${privateAcl}(A;OICI;FA;;;WD)`);
  } else {
    chmodSync(unsafe, 0o755);
    chmodSync(weakParent, 0o777);
  }
  symlinkSync(device, junction, windows ? "junction" : "dir");
  const shims = join(root, "shims");
  mkdirSync(shims);
  const shimMarker = join(root, "shim-ran");
  const shim = join(shims, basename(process.execPath));
  writeFileSync(
    shim,
    `#!/bin/sh\nprintf started > ${JSON.stringify(shimMarker)}\n`,
    { mode: 0o700 },
  );
  writeFileSync(join(shims, "node.cmd"), `@echo started>"${shimMarker}"\r\n`);
  const env = Object.freeze({
    PATH: shims,
    PATHEXT: ".CMD",
    HOME: root,
    USERPROFILE: root,
    NODE_OPTIONS: "--require=runtime-option-marker",
    NODE_PATH: shims,
    FORGE_PROJECT_ROOT: root,
    GITHUB_TOKEN: "credential-fixture-marker",
    LANG: "en_US.UTF-8",
    LC_ALL: "C",
    systemroot: "system-root-fixture",
    WiNdIr: "windows-dir-fixture",
    DO_NOT_TRACK: "0",
    do_not_track: "yes",
    FORGE_REPORTS_DEBUG: "0",
    forge_reports_debug: "1",
  });
  const command = () =>
    (adapter as Partial<typeof adapter>).prepareReportSenderCommand?.(
      runtime,
      host,
    );
  return {
    root,
    runtime,
    host,
    device,
    unsafe,
    weakParent,
    nested,
    junction,
    missing,
    env,
    command,
    senderModule,
    attempted,
    shimMarker,
    protection: (path: string) =>
      native ? native.read(path) : lstatSync(path).mode & 0o7777,
    [Symbol.dispose]: () => rmSync(root, { force: true, recursive: true }),
  };
}

test("handoff_refuses_untrusted_paths_and_filters_environment", async () => {
  using f = fixture();
  const api = existsSync(launchModule)
    ? ((await import(launchModule.href)) as typeof assembly)
    : undefined;
  const requests: unknown[] = [];
  const launcher = api?.createReportSenderLauncher(f.command, {
    start: (...request) => {
      requests.push(request);
      return Promise.resolve();
    },
  });
  const before = [f.protection(f.unsafe), f.protection(f.weakParent)];
  for (const root of [
    f.unsafe,
    f.nested,
    f.junction,
    f.missing,
    "relative-device",
  ]) {
    expect(launcher?.prepare(root, f.env)).toBeUndefined();
    expect((await launcher?.launch(root, f.env)) ?? false).toBe(false);
  }
  expect([f.protection(f.unsafe), f.protection(f.weakParent)]).toEqual(before);
  expect(existsSync(f.missing)).toBe(false);
  expect(existsSync(join(f.device, "records.sqlite"))).toBe(false);
  expect(requests).toEqual([]);

  const prepared = launcher?.prepare(f.device, f.env);
  try {
    expect(prepared?.executable).toEqual({
      kind: "resolved",
      path: realpathSync.native(process.execPath),
    });
    expect(prepared?.argv).toEqual([f.senderModule, f.device]);
    expect(prepared?.options).toEqual({
      cwd: f.device,
      env: windows
        ? {
            SystemRoot: "system-root-fixture",
            WINDIR: "windows-dir-fixture",
            DO_NOT_TRACK: "1",
            FORGE_REPORTS_DEBUG: "1",
          }
        : {
            LANG: "en_US.UTF-8",
            LC_ALL: "C",
            DO_NOT_TRACK: "0",
            FORGE_REPORTS_DEBUG: "0",
          },
    });
  } finally {
    prepared?.close();
  }
  const helper = (await import(
    suppressorsModule.href
  )) as typeof import("../../src/assembly/report-suppressors.ts");
  expect(helper.reportSuppressors(f.env, "win32")).toEqual({
    DO_NOT_TRACK: "1",
    FORGE_REPORTS_DEBUG: "1",
  });
  for (const suppressor of ["DO_NOT_TRACK", "FORGE_REPORTS_DEBUG"] as const)
    expect(
      await launcher?.launch(f.device, { ...f.env, [suppressor]: "1" }),
    ).toBe(false);
  expect(requests).toEqual([]);
  expect(await launcher?.launch(f.device, f.env)).toBe(!windows);
  expect(requests).toEqual(
    windows ? [] : [[prepared?.executable, prepared?.argv, prepared?.options]],
  );
  expect(existsSync(f.attempted)).toBe(false);
  expect(existsSync(f.shimMarker)).toBe(false);
}, 30_000);

test.skipIf(!windows)(
  "handoff_windows_report_path_stays_disabled_in_enclosing_job",
  async () => {
    using f = fixture();
    const script = `
      const {existsSync} = await import("node:fs");
      const {fileURLToPath} = await import("node:url");
      process.stdin.resume();
      await new Promise(resolve => process.stdin.once("end", resolve));
      const adapter = await import(${JSON.stringify(processAdapter.href)});
      const url = ${JSON.stringify(launchModule.href)};
      const assembly = existsSync(fileURLToPath(url)) ? await import(url) : undefined;
      const command = () => adapter.prepareReportSenderCommand?.(${JSON.stringify(f.runtime)}, new URL(${JSON.stringify(f.host.href)}));
      let launches = 0;
      const launcher = assembly?.createReportSenderLauncher(command, {start() { launches++; return Promise.resolve(); }});
      const device = ${JSON.stringify(f.device)};
      const prepared = launcher?.prepare(device, {});
      prepared?.close();
      const started = (await launcher?.launch(device, {})) ?? false;
      process.stdout.write(JSON.stringify({prepared: prepared?.argv ?? null, started, launches}));
    `;
    const job = openWindowsJob({ cleanupTimeoutMs: 5_000, pollIntervalMs: 10 });
    try {
      const child = spawn(process.execPath, ["--eval", script], {
        windowsHide: true,
      });
      try {
        const closed = once(child, "close");
        const stdout = Bun.readableStreamToText(Readable.toWeb(child.stdout));
        const stderr = Bun.readableStreamToText(Readable.toWeb(child.stderr));
        job.attach(child.pid!);
        expect(job.members()).toContain(child.pid!);
        child.stdin.end();
        expect(await closed, await stderr).toEqual([0, null]);
        expect(JSON.parse(await stdout)).toEqual({
          prepared: [f.senderModule, f.device],
          started: false,
          launches: 0,
        });
        expect(existsSync(f.attempted)).toBe(false);
      } finally {
        child.kill();
      }
    } finally {
      job.close();
    }
  },
  30_000,
);
