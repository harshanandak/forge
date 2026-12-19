import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import type { Unavailable } from "../generated/types.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import { envValue } from "../adapters/process/env.ts";
import type { Platform } from "../adapters/process/platform.ts";
import { resolveOutside } from "./resolve-outside.ts";
import type { ProcessPort, ResolvedExecutable } from "../ports/process.ts";
import type {
  BlockSecret,
  BlockSecretResolver,
  ForgeHandleStore,
} from "../ports/secret-provider.ts";

const HANDLE_NAME =
  /^[a-z][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9.-]{0,127}){0,3}$/;
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const VARIABLE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PROTOCOL = "forge.secret/1";
const HANDLE_FILE = "handles.json";
const MAX_VALUE = 16_384;
const DEVICE_FILE_MAX = 1_048_576;
const PLUGIN_TIMEOUT_MS = 10_000;
const PLUGIN_ENV_NAMES =
  "PATH PATHEXT SystemRoot HOME USERPROFILE APPDATA LOCALAPPDATA XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS";
const PLUGIN_ENV = PLUGIN_ENV_NAMES.split(" ");

type Sealed = Readonly<Record<"iv" | "data" | "tag", string>>;
type Reply = Readonly<Record<string, unknown>>;

export const unavailable = (reason: string, remedy: string): Unavailable => ({
  kind: "unavailable",
  reason,
  remedy,
});

export const isUnavailable = (value: unknown): value is Unavailable =>
  isObject(value) && value.kind === "unavailable";

const invalid = (message: string) =>
  new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });

export function settledSync<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

const parsed = (text: string) => settledSync((): unknown => JSON.parse(text));

export const settle = <T>(run: () => T | Promise<T>): Promise<T> =>
  Promise.resolve().then(run);

export function checkHandle(name: string, value?: string): void {
  if (!HANDLE_NAME.test(name))
    throw invalid("Handle names are lowercase paths");
  if (value !== undefined && (value === "" || value.length > MAX_VALUE))
    throw invalid(`Handle values are 1 to ${MAX_VALUE} characters`);
}

export function blockSecret(reference: string, value: string): BlockSecret {
  return Object.freeze({
    reference,
    injectInto(childEnv: Record<string, string>, variable: string) {
      if (!VARIABLE.test(variable))
        throw invalid("Block secrets go only into an uppercase variable");
      childEnv[variable] = value;
    },
    toJSON: () => ({ reference }),
    [Symbol.for("nodejs.util.inspect.custom")]: () =>
      `BlockSecret(${reference})`,
  });
}

export function encryptionKeyStore(
  files: DeviceFiles,
  keyText: string,
): ForgeHandleStore | Unavailable {
  const key = Buffer.from(keyText, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== keyText)
    return unavailable(
      "FORGE_ENCRYPTION_KEY is not 32 bytes of base64url",
      "Set FORGE_ENCRYPTION_KEY to 32 random bytes encoded as base64url",
    );
  const aad = (name: string) =>
    Buffer.from(canonicalJson(["forge/handle/v1", name]));
  const unreachable = unavailable(
    "The encrypted handle file is damaged, unreadable, unwritable or full",
    "Check the Forge device directory is writable and unlocked, delete unused handles, or restore handles.json from a backup",
  );
  const read = (): Record<string, Sealed> | Unavailable => {
    const text = settledSync(() => files.read(HANDLE_FILE) ?? null);
    if (text === undefined) return unreachable;
    if (text === null) return {};
    const doc = parsed(text);
    return isObject(doc) && doc.schema === 1 && isObject(doc.handles)
      ? (doc.handles as Record<string, Sealed>)
      : unreachable;
  };
  const mutate = (change: (handles: Record<string, Sealed>) => void) =>
    settledSync(() => {
      const lock = files.lock();
      try {
        const handles = read();
        if (isUnavailable(handles)) return handles;
        change(handles);
        const text = JSON.stringify({ schema: 1, handles });
        if (text.length > DEVICE_FILE_MAX) return unreachable;
        files.write(HANDLE_FILE, text);
        return true as const;
      } finally {
        lock.release();
      }
    }) ?? unreachable;
  return {
    backend: "encryption-key",
    get: (name) =>
      settle(() => {
        checkHandle(name);
        const handles = read();
        if (isUnavailable(handles)) return handles;
        const sealed = Object.hasOwn(handles, name) ? handles[name] : undefined;
        if (sealed === undefined) return undefined;
        try {
          const decipher = createDecipheriv(
            "aes-256-gcm",
            key,
            Buffer.from(sealed.iv, "base64url"),
          );
          decipher.setAAD(aad(name));
          decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
          return Buffer.concat([
            decipher.update(Buffer.from(sealed.data, "base64url")),
            decipher.final(),
          ]).toString("utf8");
        } catch {
          return unavailable(
            "FORGE_ENCRYPTION_KEY does not open the saved handle",
            "Use the key the handle was saved with, or sign in again to replace it",
          );
        }
      }),
    set: (name, value) =>
      settle(() => {
        checkHandle(name, value);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(aad(name));
        const data = Buffer.concat([
          cipher.update(value, "utf8"),
          cipher.final(),
        ]);
        const sealed = {
          iv: iv.toString("base64url"),
          data: data.toString("base64url"),
          tag: cipher.getAuthTag().toString("base64url"),
        };
        return mutate((handles) => {
          handles[name] = sealed;
        });
      }),
    delete: (name) =>
      settle(() => {
        checkHandle(name);
        return mutate((handles) => {
          delete handles[name];
        });
      }),
  };
}

export function pluginProvider(
  processes: ProcessPort,
  executable: ResolvedExecutable,
  args: readonly string[],
  childEnv: Readonly<Record<string, string>>,
  cwd: string,
): ForgeHandleStore & BlockSecretResolver {
  const failed = (op: string) =>
    unavailable(
      `The secret plugin did not answer ${op} under ${PROTOCOL}`,
      "Check the plugin named by FORGE_SECRET_PLUGIN",
    );
  const call = async (
    request: Reply,
    redact: readonly string[],
  ): Promise<Reply | Unavailable> => {
    const op = String(request.op);
    const result = await processes
      .run(executable, args, {
        cwd,
        env: childEnv,
        timeoutMs: PLUGIN_TIMEOUT_MS,
        maxOutputBytes: 65_536,
        stdin: JSON.stringify({ protocol: PROTOCOL, ...request }),
        sensitive: true,
        redact,
      })
      .catch(() => undefined);
    if (
      result === undefined ||
      result.exitCode !== 0 ||
      result.timedOut ||
      result.truncated
    )
      return failed(op);
    const reply = parsed(result.stdout);
    return isObject(reply) && reply.protocol === PROTOCOL && !("kind" in reply)
      ? reply
      : failed(op);
  };
  const valueOf = (reply: Reply, op: string) =>
    typeof reply.value === "string" &&
    reply.value !== "" &&
    reply.value.length <= MAX_VALUE
      ? reply.value
      : failed(op);
  const acknowledged = async (request: Reply, redact: readonly string[]) => {
    const reply = await call(request, redact);
    if (isUnavailable(reply)) return reply;
    return reply.ok === true ? (true as const) : failed(String(request.op));
  };
  return {
    backend: "plugin",
    async get(name) {
      checkHandle(name);
      const reply = await call({ op: "get", name }, []);
      if (isUnavailable(reply)) return reply;
      return reply.missing === true ? undefined : valueOf(reply, "get");
    },
    set: (name, value) =>
      settle(() => {
        checkHandle(name, value);
        return acknowledged({ op: "set", name, value }, [value]);
      }),
    delete: (name) =>
      settle(() => {
        checkHandle(name);
        return acknowledged({ op: "delete", name }, []);
      }),
    async resolve(reference) {
      if (!REFERENCE.test(reference))
        throw invalid("Block secret references are plain provider paths");
      const reply = await call({ op: "resolve", reference }, []);
      if (isUnavailable(reply)) return reply;
      const value = valueOf(reply, "resolve");
      return isUnavailable(value) ? value : blockSecret(reference, value);
    },
  };
}

export function pluginEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  platform: Platform = process.platform,
): Record<string, string> {
  return Object.fromEntries(
    PLUGIN_ENV.flatMap((name) => {
      const value = envValue(
        environment as Record<string, string>,
        name,
        platform,
      );
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

export function selectHandleStore(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly processes: ProcessPort;
  readonly files: DeviceFiles;
  readonly projectRoot: string;
  readonly home: string;
}): ForgeHandleStore | Unavailable {
  const { processes, projectRoot, home } = input;
  const plugin = input.environment.FORGE_SECRET_PLUGIN;
  if (plugin !== undefined) {
    const argv = parsed(plugin);
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((part) => typeof part === "string" && part !== "")
    )
      return unavailable(
        "FORGE_SECRET_PLUGIN is not a JSON array of strings",
        'Set FORGE_SECRET_PLUGIN to a JSON argument array such as ["my-plugin"]',
      );
    const [command, ...args] = argv as string[];
    const childEnv = pluginEnvironment(input.environment);
    const executable = settledSync(() =>
      resolveOutside(processes, command!, childEnv, projectRoot, {
        rejectRepositories: true,
      }),
    );
    if (executable?.kind !== "resolved")
      return unavailable(
        "FORGE_SECRET_PLUGIN does not resolve outside the project, repositories, temporary folders and node_modules/.bin",
        "Install the secret plugin in a system or home directory on an absolute PATH entry",
      );
    return pluginProvider(processes, executable, args, childEnv, home);
  }
  const key = input.environment.FORGE_ENCRYPTION_KEY;
  if (key !== undefined) return encryptionKeyStore(input.files, key);
  return unavailable(
    "No Forge handle store is configured",
    "Set FORGE_SECRET_PLUGIN to your secret plugin or FORGE_ENCRYPTION_KEY to a 32-byte base64url key",
  );
}
