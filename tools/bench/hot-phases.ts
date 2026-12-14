import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

interface Phases {
  readonly bootMs: number;
  readonly modulesMs: number;
  readonly composeMs: number;
  readonly workMs: number;
  readonly closeMs: number;
  readonly exitCode: number;
}

interface WarmReport {
  readonly mode: "reuse" | "recompose";
  readonly oneShot: boolean;
  readonly perCallMs: readonly number[];
}

const [distArg, mode = "cold", ...rest] = process.argv.slice(2);
if (distArg === undefined)
  throw new Error(
    "usage: node tools/bench/hot-phases.ts <dist> cold|reuse|recompose [--calls N] [--one-shot] -- <forge args>",
  );
const split = rest.indexOf("--");
const options = split === -1 ? rest : rest.slice(0, split);
const forgeArgs = split === -1 ? [] : rest.slice(split + 1);
const calls = Number(options[options.indexOf("--calls") + 1] ?? 10);
const oneShot = options.includes("--one-shot");
const dist = resolve(distArg);
const bootMs = performance.now();

type Command = typeof import("../../src/assembly/command.ts");
type Index = typeof import("../../src/assembly/index.ts");

const command = (await import(
  pathToFileURL(resolve(dist, "src/assembly/command.js")).href
)) as Command;
const index = (await import(
  pathToFileURL(resolve(dist, "src/assembly/index.js")).href
)) as Index;
const modulesDone = performance.now();

const realWrite = process.stdout.write.bind(process.stdout);
async function quiet<T>(run: () => Promise<T>): Promise<T> {
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return await run();
  } finally {
    process.stdout.write = realWrite;
  }
}

const deviceRoot = process.env.FORGE_DEVICE_ROOT;
if (deviceRoot === undefined) throw new Error("FORGE_DEVICE_ROOT is required");

if (mode === "cold") {
  let composed = 0;
  let worked = 0;
  let exitCode = -1;
  await quiet(() =>
    index.withLocalCommandAssembly(true, async (assembly) => {
      composed = performance.now();
      exitCode = await command.dispatchLocalCommand(forgeArgs, assembly);
      worked = performance.now();
      return exitCode;
    }),
  );
  const closed = performance.now();
  const phases: Phases = {
    bootMs,
    modulesMs: modulesDone - bootMs,
    composeMs: composed - modulesDone,
    workMs: worked - composed,
    closeMs: closed - worked,
    exitCode,
  };
  realWrite(`${JSON.stringify(phases)}\n`);
} else if (mode === "reuse" || mode === "recompose") {
  const perCallMs: number[] = [];
  const root = process.cwd();
  if (mode === "reuse") {
    const assembly = await index.createAssembly({ root, deviceRoot, oneShot });
    try {
      for (let call = 0; call <= calls; call += 1) {
        const started = performance.now();
        const code = await quiet(() =>
          command.dispatchLocalCommand(forgeArgs, assembly),
        );
        if (code !== 0)
          throw new Error(`forge ${forgeArgs.join(" ")} exited ${code}`);
        if (call > 0) perCallMs.push(performance.now() - started);
      }
    } finally {
      await assembly.close();
    }
  } else {
    for (let call = 0; call <= calls; call += 1) {
      const started = performance.now();
      const code = await quiet(() =>
        index.withLocalCommandAssembly(oneShot, (assembly) =>
          command.dispatchLocalCommand(forgeArgs, assembly),
        ),
      );
      if (code !== 0)
        throw new Error(`forge ${forgeArgs.join(" ")} exited ${code}`);
      if (call > 0) perCallMs.push(performance.now() - started);
    }
  }
  const report: WarmReport = { mode, oneShot, perCallMs };
  realWrite(`${JSON.stringify(report)}\n`);
} else throw new Error(`unknown mode ${mode}`);
