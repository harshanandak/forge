import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [root, deviceRoot, path, kill] = process.argv.slice(2) as [
  string,
  string,
  string,
  ("before" | "after")?,
];
if (kill !== undefined) {
  const link = fs.linkSync;
  const die = () => {
    fs.writeSync(1, "killed");
    process.kill(process.pid, "SIGKILL");
  };
  fs.linkSync = (from, to) => {
    const stored = String(to).includes("artifact-store-");
    if (stored && kill === "before") die();
    link(from, to);
    if (stored) die();
  };
  syncBuiltinESMExports();
}

const { createAssembly, localCall } =
  await import("../../src/assembly/index.ts");
const { runCli } = await import("../../src/surface/cli.ts");
const assembly = await createAssembly({ root, deviceRoot });
const reply = await runCli(
  assembly.catalog,
  ["artifact", "put", path],
  localCall(assembly, false),
);
await assembly.close();
process.stdout.write(JSON.stringify(reply.envelope));
