import type { CompiledSystemBundle, McpServer } from "./index.ts";
import {
  below,
  SECRET_REF,
  type ConfigProblem,
} from "../../contract/secrets.ts";

const PLACEHOLDER = /^!|\$\{|\{(?:env|file):/;

type Entry = Readonly<Record<string, unknown>>;
type Local = Extract<McpServer, { readonly command: unknown }>;
type Stdio = Omit<Local, "command" | "harnesses"> & {
  readonly command: string;
};
type Http = Extract<McpServer, { readonly url: string }>;

interface SecretHeader {
  readonly name: string;
  readonly prefix: string;
  readonly variable: string;
}

interface Remote {
  readonly url: string;
  readonly plain: Readonly<Record<string, string>>;
  readonly secrets: readonly SecretHeader[];
}

type SecretBlock = NonNullable<
  CompiledSystemBundle["manifest"]["profile"]["secretBlock"]
>;

interface SecretEnvironment {
  readonly name: string;
  readonly reference: string;
}

interface Provider {
  readonly login?: string;
  readonly experimental?: true;
  readonly flags: (
    block: SecretBlock,
    secrets: readonly SecretEnvironment[],
  ) => string[] | undefined;
}

export const SECRET_PROVIDERS: Readonly<
  Record<SecretBlock["provider"], Provider>
> = {
  doppler: {
    login: "DOPPLER_TOKEN",
    flags: ({ project, config }, secrets) =>
      project && config
        ? [
            "--project",
            project,
            "--config",
            config,
            "--only-secrets",
            secrets.map(({ name }) => name).join(","),
          ]
        : undefined,
  },
  deadbolt: {
    experimental: true,
    flags: (_, secrets) =>
      secrets.flatMap(({ name, reference }) => [
        "--env",
        `${name}=${reference.replace(/^secret:\/\//, "deadbolt://")}`,
      ]),
  },
};

function loginVariables({ command }: Stdio): string[] {
  const login = Object.entries(SECRET_PROVIDERS).find(
    ([name]) => name === command,
  )?.[1].login;
  return login ? [login] : [];
}

const PROVIDER_REQUIREMENTS =
  "Set secretBlock to doppler with a project and config, or deadbolt with experimental true, to start this server.";

interface Target {
  readonly path: string;
  readonly key: readonly string[];
  readonly stdio: (server: Stdio) => Entry;
  readonly http: (remote: Remote) => Entry | string;
}

function headers({ plain, secrets }: Remote, open: string): Entry {
  return Object.fromEntries([
    ...Object.entries(plain),
    ...secrets.map(({ name, prefix, variable }): [string, string] => [
      name,
      `${prefix}${open}${variable}}`,
    ]),
  ]);
}

function codexHttp({ url, plain, secrets }: Remote): Entry | string {
  const whole = secrets.filter(({ prefix }) => prefix === "");
  const [bearer, ...others] = secrets.filter(({ prefix }) => prefix !== "");
  const readable =
    others.length === 0 &&
    (!bearer ||
      (bearer.prefix === "Bearer " &&
        bearer.name.toLowerCase() === "authorization"));
  if (!readable)
    return "Codex reads a secret header as a whole value or as Authorization: Bearer.";
  return {
    url,
    http_headers: plain,
    env_http_headers: Object.fromEntries(
      whole.map(({ name, variable }) => [name, variable]),
    ),
    bearer_token_env_var: bearer?.variable,
  };
}

const TARGETS: Readonly<Record<string, Target>> = {
  claude: {
    path: ".claude.json",
    key: ["mcpServers"],
    stdio: (server) => ({ type: "stdio", ...server }),
    http: (remote) => ({
      type: "http",
      url: remote.url,
      headers: headers(remote, "${"),
    }),
  },
  codex: {
    path: ".codex/config.toml",
    key: ["mcp_servers"],
    stdio: (server) => ({
      ...server,
      env_vars: loginVariables(server),
    }),
    http: codexHttp,
  },
  opencode: {
    path: ".config/opencode/opencode.json",
    key: ["mcp", "servers"],
    stdio: ({ command, args = [], env }) => ({
      type: "local",
      command: [command, ...args],
      environment: env,
    }),
    http: (remote) => ({
      type: "remote",
      url: remote.url,
      headers: headers(remote, "{env:"),
    }),
  },
  antigravity: {
    path: ".gemini/config/mcp_config.json",
    key: ["mcpServers"],
    stdio: (server) => ({ ...server }),
    http: ({ url, plain, secrets }) =>
      secrets.length > 0
        ? "Antigravity does not document reading a header from the environment."
        : { serverUrl: url, headers: plain },
  },
  pi: {
    path: ".pi/agent/mcp.json",
    key: ["mcpServers"],
    stdio: (server) => ({ ...server }),
    http: (remote) => ({ url: remote.url, headers: headers(remote, "${") }),
  },
  hermes: {
    path: ".hermes/config.yaml",
    key: ["mcp_servers"],
    stdio: (server) => ({
      ...server,
      env: {
        ...Object.fromEntries(
          loginVariables(server).map((name) => [name, `\${${name}}`]),
        ),
        ...server.env,
      },
    }),
    http: (remote) => ({ url: remote.url, headers: headers(remote, "${") }),
  },
};

export interface RenderedServers {
  readonly harness: string;
  readonly path: string;
  readonly key: readonly string[];
  readonly servers: Readonly<Record<string, Entry>>;
}

export type McpRenderResult =
  | {
      readonly ok: true;
      readonly rendered: readonly RenderedServers[];
      readonly excluded?: readonly string[];
      readonly unsupported: readonly string[];
      readonly variables: readonly string[];
    }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] };

function withoutEmpty(entry: Entry): Entry {
  return Object.fromEntries(
    Object.entries(entry).filter(
      ([, value]) =>
        value !== undefined && Object.keys(value as object).length > 0,
    ),
  );
}

const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function renderedHttpVariables(
  rendered: readonly RenderedServers[],
): readonly string[] {
  const found = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value !== "string") return;
    for (const match of value.matchAll(ENV_REFERENCE)) {
      const name = match[1];
      if (name !== undefined) found.add(name);
    }
  };
  const scanHeaders = (value: unknown): void => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return;
    for (const [name, header] of Object.entries(value)) {
      scan(name);
      scan(header);
    }
  };
  for (const { servers } of rendered) {
    for (const server of Object.values(servers)) {
      const remote =
        typeof server.url === "string" ||
        typeof server.serverUrl === "string" ||
        server.type === "http" ||
        server.type === "remote";
      if (!remote) continue;
      scan(server.url);
      scan(server.serverUrl);
      scanHeaders(server.headers);
      scanHeaders(server.http_headers);
    }
  }
  return [...found].sort();
}

export function renderMcp(
  bundle: CompiledSystemBundle,
  platform: string,
): McpRenderResult {
  const { manifest, mcpServers, secretVariables } = bundle;
  const { harnesses, mcp = "", secretBlock } = manifest.profile;
  const problems: ConfigProblem[] = [];
  const variables = new Set<string>();
  const refuse = (code: string, at: string, message: string) =>
    problems.push({ code, path: mcp, at, message });
  const secretIn = (value: string, at: string): string | undefined => {
    if (PLACEHOLDER.test(value))
      refuse(
        "VALUE_EXPANDS",
        at,
        "Agents expand this placeholder differently; use a plain value or a secret reference.",
      );
    return SECRET_REF.exec(value)?.[1];
  };
  const undeclared = (at: string) =>
    refuse(
      "SECRET_UNDECLARED",
      at,
      "Declare this variable and reference in secrets/schema.json.",
    );

  const prepareStdio = (
    server: Local,
    name: string,
    at: string,
    active: boolean,
  ): Stdio | undefined => {
    const { harnesses: _selection, ...settings } = server;
    const { command, args = [], env = {} } = settings;
    const checkArgument = (value: string, place: string) => {
      if (secretIn(value, place) !== undefined)
        refuse(
          "SECRET_IN_ARGUMENT",
          place,
          "Other programs can read a command line; pass this secret in env.",
        );
    };
    if (typeof command === "string") checkArgument(command, `${at}/command`);
    else
      for (const [os, value] of Object.entries(command))
        checkArgument(value, `${at}/command/${os}`);
    for (const [index, value] of args.entries())
      checkArgument(value, `${at}/args/${index}`);
    const plain: Record<string, string> = {};
    const secrets: SecretEnvironment[] = [];
    for (const [name, value] of Object.entries(env)) {
      const place = below(`${at}/env`, name);
      if (secretIn(value, place) === undefined) plain[name] = value;
      else if (secretVariables[name] === value)
        secrets.push({ name, reference: value });
      else undeclared(place);
    }
    if (!active) return;
    const executable =
      typeof command === "string"
        ? command
        : Object.hasOwn(command, platform)
          ? command[platform as keyof typeof command]
          : undefined;
    if (executable === undefined) {
      refuse(
        "MCP_COMMAND_MISSING",
        `${at}/command/${platform}`,
        `Server ${name} needs a command for ${platform}.`,
      );
      return;
    }
    if (secrets.length === 0) return { ...settings, command: executable };
    secrets.sort(({ name: left }, { name: right }) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const flags =
      secretBlock &&
      SECRET_PROVIDERS[secretBlock.provider].flags(secretBlock, secrets);
    if (!secretBlock || !flags) {
      refuse("SECRET_PROVIDER", at, PROVIDER_REQUIREMENTS);
      return;
    }
    return {
      command: secretBlock.provider,
      args: ["run", ...flags, "--", executable, ...args],
      env: plain,
    };
  };

  const prepareHttp = (server: Http, at: string, active: boolean): Remote => {
    secretIn(server.url, `${at}/url`);
    const plain: Record<string, string> = {};
    const secrets: SecretHeader[] = [];
    for (const [name, value] of Object.entries(server.headers ?? {})) {
      const place = below(`${at}/headers`, name);
      const ref = secretIn(value, place);
      const variable = Object.keys(secretVariables).find(
        (candidate) => secretVariables[candidate] === ref,
      );
      if (ref === undefined) plain[name] = value;
      else if (variable === undefined) undeclared(place);
      else {
        if (active) variables.add(variable);
        secrets.push({ name, prefix: value.slice(0, -ref.length), variable });
      }
    }
    return { url: server.url, plain, secrets };
  };

  const excluded: string[] = [];
  const unsupported = new Set<string>();
  const prepared: {
    name: string;
    at: string;
    destinations: readonly string[];
    entry: (target: Target) => Entry | string;
  }[] = [];
  for (const [name, server] of Object.entries(mcpServers)) {
    const at = `/mcpServers/${name}`;
    const destinations = harnesses.filter(
      (h) => !server.harnesses || server.harnesses.includes(h),
    );
    if (server.harnesses && destinations.length === 0) excluded.push(name);
    for (const h of destinations) if (!TARGETS[h]) unsupported.add(h);
    const legacy =
      !server.harnesses &&
      (!("command" in server) || typeof server.command === "string");
    const active = legacy || destinations.some((h) => TARGETS[h]);
    if ("command" in server) {
      const stdio = prepareStdio(server, name, at, active);
      if (stdio)
        prepared.push({
          name,
          at,
          destinations,
          entry: (target) => target.stdio(stdio),
        });
    } else {
      const remote = prepareHttp(server, at, active);
      if (active)
        prepared.push({
          name,
          at,
          destinations,
          entry: (target) => target.http(remote),
        });
    }
  }
  const rendered = harnesses.flatMap((harness): RenderedServers[] => {
    const target = TARGETS[harness];
    if (!target) return [];
    const servers: Record<string, Entry> = {};
    for (const { name, at, entry, destinations } of prepared) {
      if (!destinations.includes(harness)) continue;
      const value = entry(target);
      if (typeof value === "string")
        refuse("SECRET_HEADER_UNSUPPORTED", at, value);
      else servers[name] = withoutEmpty(value);
    }
    if (Object.keys(servers).length === 0) return [];
    const { path, key } = target;
    return [{ harness, path, key, servers }];
  });
  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    rendered,
    unsupported: harnesses.filter((h) => unsupported.has(h)),
    ...(excluded.length ? { excluded } : {}),
    variables: [...variables].sort(),
  };
}
