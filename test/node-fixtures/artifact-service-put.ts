import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const [root, deviceRoot, key] = process.argv.slice(2) as [
  string,
  string,
  string,
];
fs.linkSync = () => {
  fs.writeSync(1, "staged");
  process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();

const { createArtifactStoreService } =
  await import("../../src/assembly/artifact-store-service.ts");
const { LocalState } = await import("../../src/assembly/state.ts");
const git = `${root}/.git`;
await createArtifactStoreService(
  {
    op: "probe.run",
    effects: ["artifact-store:write", "files:read"],
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    processContainment: "supervised",
  },
  {
    deviceRoot,
    namespace: "example.org/one",
    project: "project-one",
    state: LocalState.deviceRecords(deviceRoot),
    openFiles: () =>
      Promise.resolve({
        ownership: "owned" as const,
        value: { roots: { project: root, git, common: git } },
        close: () => Promise.resolve(),
      }),
  },
).putFile(key, "shot.png", { maxBytes: 100 });
fs.writeSync(1, " and stored");
