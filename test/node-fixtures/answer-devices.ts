import { answerDevices } from "../../src/assembly/mesh-commands.ts";

const { signal } = new AbortController();
const [deviceRoot = ""] = process.argv.slice(2);
const { port } = await answerDevices(deviceRoot, 0, signal);
process.stdout.write(`${port}\n`);
