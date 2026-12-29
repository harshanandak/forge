import { createAssemblyProviders } from "../../../dist/src/assembly/providers.js";

const { root, deviceRoot, project } = JSON.parse(process.argv[2]);
const service = createAssemblyProviders(root, { deviceRoot }).routingSource({
  op: "stub.record",
  effects: ["files:read"],
  deadline: Date.now() + 60_000,
  signal: new AbortController().signal,
  processContainment: "strict",
});
process.stdout.write(JSON.stringify(await service.read(project)));
