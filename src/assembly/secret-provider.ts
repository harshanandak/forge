import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import type { Unavailable } from "../generated/types.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import { envValue } from "../adapters/process/env.ts";
import type { Platform } from "../adapters/process/platform.ts";
import { resolveOutside } from "./providers.ts";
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
const PLUGIN_TIMEOUT_MS = 10_000;
const PLUGIN_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

type Sealed = {
  readonly iv: string;
  readonly data: string;
  readonly tag: string;
};
type Reply = Readonly<Record<string, unknown>>;

const unavailable = (reason: string, remedy: string): Unavailable => ({
  kind: "unavailable",
  reason,
  remedy,
});

export const isUnavailable = (value: unknown): value is Unavailable =>
  isObject(value) && value.kind === "unavailable";

const invalid = (message: string) =>
  new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });

function settle<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(run());
  } catch (error) {
    return Promise.reject(error as Error);
  }
}

function checked(name: string, value?: string) {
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
  const damaged = unavailable(
    "The encrypted handle file is damaged",
    "Restore handles.json from a backup or remove it and sign in again",
  );
  const read = (): Record<string, Sealed> | Unavailable => {
    const text = files.read(HANDLE_FILE);
    if (text === undefined) return {};
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      return damaged;
    }
    return isObject(doc) && doc.schema === 1 && isObject(doc.handles)
      ? (doc.handles as Record<string, Sealed>)
      : damaged;
  };
  const mutate = (change: (handles: Record<string, Sealed>) => void) => {
    const lock = files.lock();
    try {
      const handles = read();
      if (isUnavailable(handles)) return handles;
      change(handles);
      const sorted = Object.fromEntries(
        Object.entries(handles).sort(([a], [b]) => a.localeCompare(b)),
      );
      files.write(HANDLE_FILE, JSON.stringify({ schema: 1, handles: sorted }));
      return true as const;
    } finally {
      lock.release();
    }
  };
  return {
    backend: "encryption-key",
    get: (name) =>
      settle(() => {
        checked(name);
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
        checked(name, value);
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
        checked(name);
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
    let reply: unknown;
    try {
      reply = JSON.parse(result.stdout);
    } catch {
      return failed(op);
    }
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
      checked(name);
      const reply = await call({ op: "get", name }, []);
      if (isUnavailable(reply)) return reply;
      return reply.missing === true ? undefined : valueOf(reply, "get");
    },
    set: (name, value) =>
      settle(() => {
        checked(name, value);
        return acknowledged({ op: "set", name, value }, [value]);
      }),
    delete: (name) =>
      settle(() => {
        checked(name);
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
  const defined = Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  return Object.fromEntries(
    PLUGIN_ENV.flatMap((name) => {
      const value = envValue(defined, name, platform);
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
  const plugin = input.environment.FORGE_SECRET_PLUGIN;
  if (plugin !== undefined) {
    let argv: unknown;
    try {
      argv = JSON.parse(plugin);
    } catch {
      argv = undefined;
    }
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
    let executable: ReturnType<ProcessPort["resolve"]>;
    try {
      executable = resolveOutside(
        input.processes,
        command!,
        childEnv,
        input.projectRoot,
        { rejectRepositories: true },
      );
    } catch {
      executable = unavailable("", "");
    }
    if (executable.kind === "unavailable")
      return unavailable(
        "FORGE_SECRET_PLUGIN does not resolve outside the project, repositories, temporary folders and node_modules/.bin",
        "Install the secret plugin in a system or home directory on an absolute PATH entry",
      );
    return pluginProvider(
      input.processes,
      executable,
      args,
      childEnv,
      input.home,
    );
  }
  const key = input.environment.FORGE_ENCRYPTION_KEY;
  if (key !== undefined) return encryptionKeyStore(input.files, key);
  return unavailable(
    "No Forge handle store is configured",
    "Set FORGE_SECRET_PLUGIN to your secret plugin or FORGE_ENCRYPTION_KEY to a 32-byte base64url key",
  );
}
