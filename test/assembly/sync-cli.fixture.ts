import { createInterface } from "node:readline";

const command = new URL("../../dist/src/assembly/command.js", import.meta.url);
const { runLocalCommand } = (await import(
  command.href
)) as typeof import("../../src/assembly/command.ts");
for await (const line of createInterface({ input: process.stdin })) {
  const status = await runLocalCommand(JSON.parse(line) as string[]);
  process.stdout.write("exit " + status + "\n");
}
