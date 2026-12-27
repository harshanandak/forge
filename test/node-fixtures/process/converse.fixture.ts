import { spawnSync } from "node:child_process";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import type { ProcessInput } from "../../../src/ports/process.ts";

const port = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 5000,
    pollIntervalMs: 25,
    drainTimeoutMs: 2000,
    maxConcurrent: 1,
  },
});
const node = spawnSync("node", ["-p", "process.execPath"], {
  encoding: "utf8",
  windowsHide: true,
}).stdout.trim();
const env: Record<string, string> = process.env["SystemRoot"]
  ? { SystemRoot: process.env["SystemRoot"] }
  : {};
const echo =
  'process.stdin.on("data", (text) => process.stdout.write("<" + text + ">"))';
const outlivesParentInsideTree = process.platform === "win32";
const leaves = `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true, detached: ${outlivesParentInsideTree} }); child.unref(); process.stdout.write(child.pid + "\\n")`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function run(
  script: string,
  push: (text: string, input: ProcessInput) => void,
  extra: { stdin?: string } = {},
) {
  let input: ProcessInput | undefined;
  const result = await port.run(
    { kind: "resolved", path: node },
    ["-e", script],
    {
      cwd: process.cwd(),
      env,
      timeoutMs: 20_000,
      maxOutputBytes: 1000,
      ...extra,
      converse: (opened) => {
        input = opened;
        if (script === echo) opened.write("one");
        else if (script === "process.exit(0)")
          for (let sent = 0; sent < 64; sent++)
            opened.write("x".repeat(65_536));
      },
      observer: {
        push: (_stream, chunk) =>
          push(Buffer.from(chunk).toString("utf8"), input!),
      },
    },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    leftBehind: result.supervision?.leftBehind,
  };
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const talk = await run(echo, (text, input) => {
  if (text === "<one>") input.write("two");
  else input.end();
});
let left = 0;
const leftover = await run(leaves, (text) => {
  left ||= Number.parseInt(text, 10);
});
const refused = await run(echo, () => {
  throw new Error("the caller refused this output");
}).catch(message);
const unopened = await port
  .run({ kind: "resolved", path: node }, ["-e", echo], {
    cwd: process.cwd(),
    env,
    timeoutMs: 20_000,
    maxOutputBytes: 1000,
    converse: () => {
      throw new Error("the caller could not start");
    },
  })
  .then(() => "finished", message);
const deaf = await run("process.exit(0)", () => undefined).then(
  ({ exitCode }) => exitCode,
);
const both = await run(echo, () => undefined, { stdin: "text" }).catch(message);

process.stdout.write(
  JSON.stringify({
    talk,
    leftover,
    leftAlive: left > 0 && alive(left),
    refused,
    unopened,
    deaf,
    both,
  }),
);
