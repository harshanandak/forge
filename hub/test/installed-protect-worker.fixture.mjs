import module from "node:module";
import { join } from "node:path";

const [mode, protect, base] = process.argv.slice(2);
const childProcess = module.createRequire(import.meta.url)(
  "node:child_process",
);
const launches = [[]];
for (const method of [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]) {
  const original = childProcess[method];
  childProcess[method] = function (file, ...rest) {
    const [args, options] = Array.isArray(rest[0]) ? rest : [[], rest[0]];
    const input = Buffer.from(String(options?.input ?? ""), "base64");
    const request = input.toString("utf8");
    launches.at(-1).push({
      method,
      file,
      args,
      operation: request.startsWith("{") ? JSON.parse(request).operation : null,
    });
    return Reflect.apply(original, this, [file, ...rest]);
  };
}
module.syncBuiltinESMExports();

const guard = await import(protect);
const dir = join(base, "private-dir");
const file = join(dir, "private-file");
const calls =
  mode === "healthy"
    ? [
        () => guard.createPrivateDirectory(dir),
        () => guard.protectPath(dir, "dir"),
        () => guard.protectDirectoryChain(dir),
        async () => {
          const handle = await guard.createPrivateFile(file);
          await handle?.close();
          return handle !== null;
        },
        () => guard.protectPath(file, "file"),
        () => guard.createPrivateWindowsFile(join(dir, "windows-file")),
      ]
    : [
        () => guard.protectPath(dir, "dir"),
        () => guard.createPrivateDirectory(join(base, `${mode}-dir`)),
      ];
const results = [];
for (const call of calls) {
  launches.push([]);
  results.push(await call());
}
process.stdout.write(
  JSON.stringify({ execPath: process.execPath, results, launches }),
);
