import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as adapter from "../../../src/adapters/process/index.ts";

test("sender preparation selects the running executable and fixed installed artifact", () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-sender-command-")),
  );
  try {
    const bin = join(root, "dist", "bin");
    const senderModule = join(bin, "forge-report-sender.js");
    const host = (entry: string) =>
      pathToFileURL(
        join(
          root,
          entry,
          "src",
          "adapters",
          "process",
          "report-sender-launch.js",
        ),
      );
    const prepare = (adapter as Partial<typeof adapter>)
      .prepareReportSenderCommand;
    const runtime = {
      execPath: process.execPath,
      versions: { node: "24.15.0" },
    };
    expect(prepare?.(runtime, host("dist"))).toBeUndefined();
    mkdirSync(bin, { recursive: true });
    writeFileSync(senderModule, "");
    const executable = {
      kind: "resolved",
      path: realpathSync.native(process.execPath),
    } as const;
    expect(prepare?.(runtime, host("dist"))).toEqual({
      executable,
      senderModule,
    });
    expect(
      prepare?.({ ...runtime, versions: { node: "26.0.0" } }, host("dist")),
    ).toEqual({ executable, senderModule });
    for (const versions of [
      { node: "24.14.9" },
      { node: "25.9.0" },
      { node: "24.15.0", bun: "1.4.4" },
      { node: "26.0.0-pre" },
    ])
      expect(prepare?.({ ...runtime, versions }, host("dist"))).toBeUndefined();
    expect(
      prepare?.({ ...runtime, execPath: "relative-host" }, host("dist")),
    ).toBeUndefined();
    expect(prepare?.(runtime, host("source"))).toBeUndefined();
    expect(
      prepare?.(runtime, new URL("./report-sender-launch.ts", host("dist"))),
    ).toBeUndefined();
    expect(prepare?.()).toBeUndefined();
    if (process.platform !== "win32") {
      const linked = join(root, "host-link");
      symlinkSync(executable.path, linked);
      expect(prepare?.({ ...runtime, execPath: linked }, host("dist"))).toEqual(
        { executable, senderModule },
      );
      const outside = join(root, "outside.js");
      writeFileSync(outside, "");
      expect(
        prepare?.({ ...runtime, execPath: outside }, host("dist")),
      ).toBeUndefined();
      rmSync(senderModule);
      symlinkSync(outside, senderModule);
      expect(prepare?.(runtime, host("dist"))).toBeUndefined();
      rmSync(senderModule);
      const outsideBin = join(root, "outside-bin");
      mkdirSync(outsideBin);
      writeFileSync(join(outsideBin, "forge-report-sender.js"), "");
      rmSync(bin, { recursive: true });
      symlinkSync(outsideBin, bin);
      expect(prepare?.(runtime, host("dist"))).toBeUndefined();
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);
