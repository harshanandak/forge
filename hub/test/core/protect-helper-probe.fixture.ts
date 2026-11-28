import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPathProtection } from "../../src/core/protect.ts";

export type Sample = {
  runtime: string;
  method: string;
  ms: number;
  result: boolean;
  launches: { operation: string; file: string; args: readonly string[] }[];
};

export async function coldStart(
  base: string,
  helper: string,
): Promise<Sample[]> {
  const runtime = process.versions.bun
    ? `bun ${process.versions.bun}`
    : `node ${process.version}`;
  const launches: Sample["launches"] = [];
  const guard = createPathProtection({
    helper,
    execute(file, args, options) {
      const input = typeof options.input === "string" ? options.input : "";
      const { operation } = JSON.parse(
        Buffer.from(input, "base64").toString("utf8"),
      ) as { operation: string };
      launches.push({
        operation,
        file: file === process.execPath ? "runtime" : file,
        args,
      });
      return spawnSync(file, args, options);
    },
  });
  const dir = join(base, "private-dir");
  const file = join(dir, "private-file");
  const steps: [string, () => boolean | Promise<boolean>][] = [
    ["createPrivateDirectory", () => guard.createPrivateDirectory(dir)],
    ["protectPath dir", () => guard.protectPath(dir, "dir")],
    ["protectDirectoryChain", () => guard.protectDirectoryChain(dir)],
    [
      "createPrivateFile",
      async () => {
        const handle = await guard.createPrivateFile(file);
        await handle?.close();
        return handle !== null;
      },
    ],
    ["protectPath file", () => guard.protectPath(file, "file")],
    [
      "createPrivateWindowsFile",
      () => guard.createPrivateWindowsFile(join(dir, "windows-file")),
    ],
  ];
  const samples: Sample[] = [];
  for (const [method, call] of steps) {
    const before = launches.length;
    const started = performance.now();
    const result = await call();
    const ms = Math.round(performance.now() - started);
    samples.push({
      runtime,
      method,
      ms,
      result,
      launches: launches.slice(before),
    });
  }
  return samples;
}

function systemRootProbe(path: string, value: string): unknown[] {
  if (value === "missing") delete process.env.SystemRoot;
  else if (value !== "kept") process.env.SystemRoot = value;
  let launches = 0;
  const guard = createPathProtection({
    execute() {
      launches++;
      return { status: 0, stdout: "private", stderr: "" };
    },
  });
  return [
    guard.protectPath(path, "dir"),
    guard.protectDirectoryChain(path),
    guard.createPrivateWindowsFile(join(path, "file")),
    launches,
  ];
}

export async function runProbe(args: readonly string[]) {
  const [mode = "", path = "", value = ""] = args;
  const output =
    mode === "cold"
      ? await coldStart(path, value)
      : systemRootProbe(path, value);
  process.stdout.write(JSON.stringify(output));
}
