const builtAssembly = new URL("../dist/src/assembly/index.js", import.meta.url)
  .href;
const builtCli = new URL("../dist/src/surface/cli.js", import.meta.url).href;

export interface LocalCliResult {
  readonly stdout: string;
  readonly status: number;
}

type Assembly = {
  catalog: unknown;
  close: () => Promise<void>;
  root: string;
  deviceRoot: string;
};

async function loadModules() {
  const { createAssembly, localContext } = (await import(builtAssembly)) as {
    createAssembly: (options: Record<string, unknown>) => Promise<Assembly>;
    localContext: (
      assembly: { root: string; deviceRoot: string },
      actor: { kind: string; id: string },
    ) => Record<string, unknown>;
  };
  const { runCli } = (await import(builtCli)) as {
    runCli: (
      catalog: unknown,
      argv: readonly string[],
      options: Record<string, unknown>,
    ) => Promise<{ stdout: string; exitCode: number }>;
  };
  return { createAssembly, localContext, runCli };
}

let modulePromise: ReturnType<typeof loadModules> | undefined;
function modules() {
  if (modulePromise === undefined) {
    const loading = loadModules();
    modulePromise = loading;
    return loading.catch((error: unknown) => {
      if (modulePromise === loading) modulePromise = undefined;
      throw error;
    });
  }
  return modulePromise;
}

export async function openLocalCli(
  root: string,
  deviceRoot: string,
  env: Readonly<Record<string, string | undefined>> = {},
) {
  const { createAssembly, localContext, runCli } = await modules();
  const assembly = await createAssembly({
    root,
    deviceRoot,
    singleFlight: true,
    providers: { env },
  });
  return {
    async run(args: readonly string[]): Promise<LocalCliResult> {
      const context = localContext(assembly, {
        kind: "human",
        id: "local-cli",
      });
      const response = await runCli(assembly.catalog, args, {
        caller: "human",
        context,
      });
      return { stdout: response.stdout, status: response.exitCode };
    },
    close: () => assembly.close(),
  };
}

export async function runLocalCli(
  root: string,
  deviceRoot: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<LocalCliResult> {
  const session = await openLocalCli(root, deviceRoot, env);
  try {
    return await session.run(args);
  } finally {
    await session.close();
  }
}
