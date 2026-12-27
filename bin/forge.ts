#!/usr/bin/env node
import type { DeviceCommand } from "../src/assembly/device-command.ts";
import type { EarlyExitGuard } from "../src/assembly/early-exit.ts";
import { buildIdentity, version } from "../src/version.ts";

const directRequests = new WeakSet<object>();
export function consumeDirectRequest(request: object): boolean {
  return import.meta.main && directRequests.delete(request);
}

let guard: EarlyExitGuard | undefined;

async function main(): Promise<void> {
  let argv = process.argv.slice(2);
  if (
    (argv[0] === "--version" || argv[0] === "-v") &&
    (argv.length === 1 || (argv.length === 2 && argv[1] === "--json"))
  ) {
    if (argv[1] === "--json")
      process.stdout.write(`${JSON.stringify(buildIdentity)}\n`);
    else process.stdout.write(`${version}\n`);
    process.exitCode = 0;
    return;
  }
  if (argv[0] !== "--mcp" && argv[0] !== "--hook")
    guard = (await import("../src/assembly/early-exit.ts")).guardEarlyExit(
      argv,
    );
  const device = argv.some((word) => word.startsWith("device"))
    ? (await import("../src/assembly/device-command.ts")).deviceCommand(argv)
    : undefined;
  if (argv.includes("-") || argv.includes("--input=-")) {
    const { inputStdinLimitMessage, substituteInputStdin } =
      await import("../src/surface/stdin-input.ts");
    const substituted = await substituteInputStdin(argv, process.stdin);
    if (substituted.kind === "limit") {
      await failedDevice(device);
      const { failure, respond } = await import("../src/surface/result.ts");
      const response = respond(
        failure("LIMIT_EXCEEDED", inputStdinLimitMessage()),
      );
      process.stdout.write(response.stdout);
      process.exitCode = response.exitCode;
      return;
    }
    argv = [...substituted.argv];
  }
  const daemonMode = process.env.FORGE_DAEMON;
  let launch = false;
  if (
    device === undefined &&
    daemonMode !== "0" &&
    !(
      (argv.includes("doctor") || argv.includes("doctor.run")) &&
      (await import("../src/assembly/doctor-command.ts")).isDoctorCommand(argv)
    ) &&
    !(
      (argv.includes("status") || argv.includes("project.status")) &&
      (await import("../src/assembly/up-command.ts")).isStatusCommand(argv)
    ) &&
    argv[0] !== "--mcp" &&
    argv[0] !== "--hook" &&
    !(
      (argv.includes("up") || argv.includes("project.up")) &&
      (await import("../src/assembly/up-command.ts")).isUpCommand(argv)
    )
  ) {
    const { daemonCliCall } = await import("../src/assembly/daemon-client.ts");
    const outcome = await daemonCliCall(argv, process.env, process.cwd());
    if (outcome.kind === "done") {
      process.stdout.write(outcome.stdout);
      if (outcome.exitCode !== 0 && outcome.stdout === "")
        process.stderr.write(
          `forge: the Forge daemon returned exit code ${outcome.exitCode} with an empty reply. Set FORGE_DAEMON=0 to run without the daemon.\n`,
        );
      process.exitCode = outcome.exitCode;
      return;
    }
    launch = outcome.kind === "absent" && daemonMode !== "existing";
  }
  // A command is a short, allocation-heavy start-up. Letting V8 grow its young generation to 16 MB
  // costs about 6 MB of resident memory for no speed a one-shot process can use; growth stays at
  // the initial size. The flag is read when the heap would grow, so setting it here takes effect.
  (await import("node:v8")).setFlagsFromString("--semi-space-growth-factor=1");
  if (launch)
    void (await import("../src/assembly/daemon-launch.ts")).launchDaemon(
      process.env,
    );
  const { runLocalCommand, dispatchLocalCommand, localCommandResult } =
    await import("../src/assembly/command.ts");
  if (argv[0] === "--mcp") {
    let outputFailureCode: number | undefined;
    const exitCode = await runLocalCommand(argv, (code) => {
      outputFailureCode = code;
      process.exitCode = code;
    });
    process.exitCode = outputFailureCode ?? exitCode;
    process.stdin.destroy();
    return;
  }
  const { deviceCommands } = await import("../src/assembly/device.ts");
  const { withLocalCommandAssembly } = await import("../src/assembly/index.ts");
  process.exitCode = await localCommandResult(argv, () =>
    withLocalCommandAssembly(true, async (assembly) => {
      let invokedDevice = false;
      const status = await dispatchLocalCommand(argv, assembly, {
        ...assembly.catalog,
        list: (op) =>
          device
            ? [...deviceCommands, ...assembly.catalog.list(op)]
            : assembly.catalog.list(op),
        invoke(request, signal, invoked) {
          if (deviceCommands.some((entry) => entry.op === request.op))
            invokedDevice = true;
          if (device?.runs || !invokedDevice) directRequests.add(request);
          guard?.invoking(request.op, () =>
            assembly.catalog
              .list(request.op)
              .some((entry) => entry.op === request.op),
          );
          return assembly.catalog.invoke(request, signal, invoked);
        },
      });
      if (status !== 0 && !invokedDevice) await failedDevice(device);
      return status;
    }),
  );
}

if (import.meta.main) void main().then(() => guard?.finish());

async function failedDevice(device: DeviceCommand | undefined) {
  if (!device?.runs) return;
  const { op } = device;
  const { deviceCall, deviceCommands, accessRoot } =
    await import("../src/assembly/device.ts");
  if (!deviceCommands.some((entry) => entry.op === op)) return;
  await deviceCall(
    {
      schemaVersion: "forge.invocation/1",
      requestId: "invalid",
      op,
      input: null,
      context: {},
      caller: "human",
    },
    true,
    accessRoot(),
    process.cwd(),
    () => Promise.resolve(undefined),
  );
}
