const [mode = "cold", ...rest] = process.argv.slice(2);
const split = rest.indexOf("--");
const options = split === -1 ? rest : rest.slice(0, split);
const forgeArgs = split === -1 ? [] : rest.slice(split + 1);
const callsAt = options.indexOf("--calls");
const calls = callsAt === -1 ? 10 : Number(options[callsAt + 1]);
if (!Number.isInteger(calls) || calls < 1)
  throw new Error("--calls needs a positive integer");
const singleFlight = options.includes("--single-flight");
const bootMs = performance.now();

const command = await import("../../dist/src/assembly/command.js");
const index = await import("../../dist/src/assembly/index.js");
const modulesDone = performance.now();

const realWrite = process.stdout.write.bind(process.stdout);
async function quiet(run) {
  process.stdout.write = () => true;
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
  realWrite(
    `${JSON.stringify({
      bootMs,
      modulesMs: modulesDone - bootMs,
      composeMs: composed - modulesDone,
      workMs: worked - composed,
      closeMs: closed - worked,
      exitCode,
    })}\n`,
  );
} else if (mode === "reuse" || mode === "recompose") {
  const perCallMs = [];
  const root = process.cwd();
  const timed = async (call, dispatch) => {
    const started = performance.now();
    const code = await quiet(dispatch);
    if (code !== 0)
      throw new Error(`forge ${forgeArgs.join(" ")} exited ${code}`);
    if (call > 0) perCallMs.push(performance.now() - started);
  };
  if (mode === "reuse") {
    const assembly = await index.createAssembly({
      root,
      deviceRoot,
      singleFlight,
    });
    try {
      for (let call = 0; call <= calls; call += 1)
        await timed(call, () =>
          command.dispatchLocalCommand(forgeArgs, assembly),
        );
    } finally {
      await assembly.close();
    }
  } else {
    for (let call = 0; call <= calls; call += 1)
      await timed(call, () =>
        index.withLocalCommandAssembly(singleFlight, (assembly) =>
          command.dispatchLocalCommand(forgeArgs, assembly),
        ),
      );
  }
  realWrite(`${JSON.stringify({ mode, singleFlight, perCallMs })}\n`);
} else throw new Error(`unknown mode ${mode}`);
