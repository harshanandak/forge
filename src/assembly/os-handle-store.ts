import type { Unavailable } from "../generated/types.ts";
import type { Platform } from "../adapters/process/platform.ts";
import {
  windowsCredentials,
  type WindowsCredentials,
} from "../adapters/process/windows-credentials.ts";
import type { ProcessPort, ResolvedExecutable } from "../ports/process.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import { resolveOutside } from "./resolve-outside.ts";
import {
  checkHandle,
  pluginEnvironment,
  selectHandleStore,
  settle,
  settledSync,
  unavailable,
} from "./secret-provider.ts";

const SERVICE = "forge";
const OS_TIMEOUT_MS = 10_000;
const MACOS_SECURITY = "/usr/bin/security";
const MACOS_NOT_FOUND = 44;

interface Commands {
  get(name: string): readonly string[];
  set(
    name: string,
    encoded: string,
  ): { args: readonly string[]; stdin: string };
  delete(name: string): readonly string[];
  missing(exitCode: number | null, stderr: string): boolean;
}

const MACOS: Commands = {
  get: (name) => ["find-generic-password", "-s", SERVICE, "-a", name, "-w"],
  set: (name, encoded) => ({
    args: ["-i"],
    stdin: `add-generic-password -U -s ${SERVICE} -a ${name} -w ${encoded}\n`,
  }),
  delete: (name) => ["delete-generic-password", "-s", SERVICE, "-a", name],
  missing: (exitCode) => exitCode === MACOS_NOT_FOUND,
};

const LINUX: Commands = {
  get: (name) => ["lookup", "service", SERVICE, "account", name],
  set: (name, encoded) => ({
    args: [
      "store",
      "--label",
      `Forge ${name}`,
      "service",
      SERVICE,
      "account",
      name,
    ],
    stdin: encoded,
  }),
  delete: (name) => ["clear", "service", SERVICE, "account", name],
  missing: (exitCode, stderr) => exitCode === 1 && stderr.trim() === "",
};

const refused = unavailable(
  "The OS credential store refused or could not complete the request",
  "Unlock your login keychain or credential store, or set FORGE_SECRET_PLUGIN or FORGE_ENCRYPTION_KEY",
);

const encode = (value: string) =>
  Buffer.from(value, "utf8").toString("base64url");

function decode(text: string): string | Unavailable {
  const bytes = Buffer.from(text.trim(), "base64url");
  return bytes.length > 0 && bytes.toString("base64url") === text.trim()
    ? bytes.toString("utf8")
    : refused;
}

function windowsStore(native: () => WindowsCredentials): ForgeHandleStore {
  const target = (name: string) => `${SERVICE}:${name}`;
  const run = (action: (store: WindowsCredentials) => void) =>
    settledSync(() => {
      action(native());
      return true as const;
    }) ?? refused;
  return {
    backend: "os",
    get: (name) =>
      settle(() => {
        checkHandle(name);
        const bytes = settledSync(() => native().read(target(name)) ?? null);
        if (bytes === undefined) return refused;
        return bytes === null ? undefined : Buffer.from(bytes).toString("utf8");
      }),
    set: (name, value) =>
      settle(() => {
        checkHandle(name, value);
        return run((store) =>
          store.write(target(name), Buffer.from(value, "utf8")),
        );
      }),
    delete: (name) =>
      settle(() => {
        checkHandle(name);
        return run((store) => store.remove(target(name)));
      }),
  };
}

function cliStore(
  processes: ProcessPort,
  executable: ResolvedExecutable,
  commands: Commands,
  env: Readonly<Record<string, string>>,
  home: string,
): ForgeHandleStore {
  const call = (
    args: readonly string[],
    secrets: readonly string[],
    stdin?: string,
  ) =>
    processes
      .run(executable, args, {
        cwd: home,
        env,
        timeoutMs: OS_TIMEOUT_MS,
        maxOutputBytes: 65_536,
        ...(stdin === undefined ? {} : { stdin }),
        sensitive: true,
        redact: secrets,
      })
      .then(
        (result) => (result.timedOut || result.truncated ? undefined : result),
        () => undefined,
      );
  let probe: Promise<boolean> | undefined;
  const noDefault = () =>
    (probe ??= call(["default-keychain"], []).then(
      (r) =>
        r?.exitCode === 1 &&
        r.signal === null &&
        r.supervision?.confirmed !== false &&
        r.stdout.trim() === "" &&
        r.stderr.trim() ===
          "security: SecKeychainCopyDefault: A default keychain could not be found.",
      () => false,
    ));
  const read = async (name: string) => {
    const result = await call(commands.get(name), []);
    if (result === undefined) return refused;
    if (result.exitCode === 0) return decode(result.stdout);
    return commands.missing(result.exitCode, result.stderr)
      ? undefined
      : refused;
  };
  return {
    backend: "os",
    get: (name) =>
      settle(() => {
        checkHandle(name);
        if (commands !== MACOS) return read(name);
        return noDefault().then(async (missing) => {
          const value = await read(name);
          return missing && value === undefined ? refused : value;
        });
      }),
    set: async (name, value) => {
      checkHandle(name, value);
      if (commands === MACOS && (await noDefault())) return refused;
      const encoded = encode(value);
      const { args, stdin } = commands.set(name, encoded);
      const result = await call(args, [encoded, value], stdin);
      if (result?.exitCode !== 0) return refused;
      return (await read(name)) === value ? true : refused;
    },
    delete: async (name) => {
      checkHandle(name);
      await call(commands.delete(name), []);
      return (await read(name)) === undefined ? true : refused;
    },
  };
}

type OsInput = {
  readonly platform: Platform;
  readonly processes: ProcessPort;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly projectRoot: string;
  readonly windows?: () => WindowsCredentials;
};

export function forgeHandleStore(
  input: OsInput & Parameters<typeof selectHandleStore>[0],
): ForgeHandleStore | Unavailable {
  const { FORGE_SECRET_PLUGIN, FORGE_ENCRYPTION_KEY } = input.environment;
  return FORGE_SECRET_PLUGIN === undefined && FORGE_ENCRYPTION_KEY === undefined
    ? osHandleStore(input)
    : selectHandleStore(input);
}

export function osHandleStore(input: OsInput): ForgeHandleStore | Unavailable {
  const { platform, processes, home } = input;
  if (platform === "win32") {
    let loaded: WindowsCredentials | undefined;
    const native = input.windows ?? (() => (loaded ??= windowsCredentials()));
    return windowsStore(native);
  }
  const env = pluginEnvironment(input.environment, platform);
  if (platform === "darwin")
    return cliStore(
      processes,
      { kind: "resolved", path: MACOS_SECURITY },
      MACOS,
      env,
      home,
    );
  const secretTool = settledSync(() =>
    resolveOutside(processes, "secret-tool", env, input.projectRoot, {
      rejectRepositories: true,
    }),
  );
  if (secretTool?.kind !== "resolved")
    return unavailable(
      "No OS credential store is available: secret-tool is not installed outside the project, repositories and temporary folders",
      "Install libsecret-tools in a system directory with a running Secret Service, or set FORGE_SECRET_PLUGIN or FORGE_ENCRYPTION_KEY",
    );
  return cliStore(processes, secretTool, LINUX, env, home);
}
