#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { EarlyExitGuard } from "../src/assembly/early-exit.ts";
import {
  buildIdentity,
  version,
  supportsNode,
  nodeRemedy,
} from "../src/version.ts";

const isMain =
  import.meta.main ??
  (process.argv[1] !== undefined &&
    pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
const directRequests = new WeakSet<object>();
export function consumeDirectRequest(request: object): boolean {
  return isMain && directRequests.delete(request);
}

let guard: EarlyExitGuard | undefined;

async function main(): Promise<void> {
  let argv = process.argv.slice(2);
  const words = argv[0] === "help" ? argv.slice(1) : argv;
  const rest: string[] = [];
  let hasInput = false;
  for (let i = 0; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === "--") {
      rest.push(...words.slice(i));
      break;
    }
    if (["--json", "--text", "--help", "-h", "--dry-run"].includes(arg))
      continue;
    if (arg === "--input" || arg.startsWith("--input=")) {
      hasInput = true;
      if (arg === "--input") i++;
    } else rest.push(arg);
  }
  const command = rest[0] === "mesh" ? "mesh." + rest[1] : rest[0];
  const joining = command === "join" || command === "mesh.join";
  const pairing = joining || command === "mesh.invite";
  const options =
    /^(?: --port[= ][0-9]{1,5}| --address[= ](?:[0-9]{1,3}\.){3}[0-9]{1,3})*$/;
  const tail = joining ? rest.slice(rest[0] === "mesh" ? 2 : 1) : [];
  if (
    joining &&
    (hasInput || (tail.length && !options.test(" " + tail.join(" "))))
  ) {
    process.stderr.write("Run forge join and paste the line when asked.\n");
    process.exitCode = 1;
    return;
  }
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
  if (
    !supportsNode(process.versions.node) &&
    !(await import("../src/assembly/doctor-command.ts")).isDoctorCommand(argv)
  ) {
    const message = `Running Node ${process.versions.node}. ${nodeRemedy} See https://nodejs.org/.`;
    const { failure, respond } = await import("../src/surface/result.ts");
    const response = respond(failure("UNAVAILABLE", message));
    if (argv.includes("--json") && argv[0] !== "--mcp")
      process.stdout.write(response.stdout);
    else process.stderr.write(message + "\n");
    process.exitCode = response.exitCode;
    return;
  }
  if (argv[0] !== "--mcp" && argv[0] !== "--hook")
    guard = (await import("../src/assembly/early-exit.ts")).guardEarlyExit(
      argv,
    );
  if (argv.includes("-") || argv.includes("--input=-")) {
    const { inputStdinLimitMessage, substituteInputStdin } =
      await import("../src/surface/stdin-input.ts");
    const substituted = await substituteInputStdin(argv, process.stdin);
    if (substituted.kind === "limit") {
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
    !pairing &&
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
  const { withLocalCommandAssembly } = await import("../src/assembly/index.ts");
  process.exitCode = await localCommandResult(argv, () =>
    withLocalCommandAssembly(true, (assembly) =>
      dispatchLocalCommand(argv, assembly, {
        ...assembly.catalog,
        invoke(request, signal, invoked) {
          directRequests.add(request);
          guard?.invoking(request.op, () =>
            assembly.catalog
              .list(request.op)
              .some((entry) => entry.op === request.op),
          );
          return assembly.catalog.invoke(request, signal, invoked);
        },
      }),
    ),
  );
}

if (isMain) void main().then(() => guard?.finish());
