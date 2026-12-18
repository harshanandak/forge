import type { CompiledSystemBundle, McpServer } from "./index.ts";
import { below, SECRET_REF, type ConfigProblem } from "./secrets.ts";

const PLACEHOLDER = /^!|\$\{|\{(?:env|file):/;

type Entry = Readonly<Record<string, unknown>>;
type Stdio = Extract<McpServer, { readonly command: string }>;
type Http = Extract<McpServer, { readonly url: string }>;

const LOGIN_VARIABLE = "DOPPLER_TOKEN";
const usesDoppler = ({ command }: Stdio): boolean => command === "doppler";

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

interface SecretServer {
  readonly command: string;
  readonly args: readonly string[];
  readonly plain: Readonly<Record<string, string>>;
  readonly secrets: readonly SecretEnvironment[];
}

type SecretWrapper = (
  block: SecretBlock,
  server: SecretServer,
) => Stdio | undefined;

const PROVIDER_REQUIREMENTS =
  "Set secretBlock to doppler with a project and config, or deadbolt with experimental true, to start this server.";

const SECRET_PROVIDERS: Readonly<
  Record<SecretBlock["provider"], SecretWrapper>
> = {
  doppler: ({ project, config }, { command, args, plain, secrets }) => {
    if (!project || !config) return undefined;
    const scope = ["--project", project, "--config", config];
    const only = ["--only-secrets", secrets.map(({ name }) => name).join(",")];
    return {
      command: "doppler",
      args: ["run", ...scope, ...only, "--", command, ...args],
      env: plain,
    };
  },
  deadbolt: (_block, { command, args, plain, secrets }) => ({
    command: "deadbolt",
    args: [
      "run",
      ...secrets.flatMap(({ name, reference }) => [
        "--env",
        `${name}=${reference.replace(/^secret:\/\//, "deadbolt://")}`,
      ]),
      "--",
      command,
      ...args,
    ],
    env: plain,
  }),
};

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
      env_vars: usesDoppler(server) ? [LOGIN_VARIABLE] : [],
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
        ...(usesDoppler(server) && {
          [LOGIN_VARIABLE]: `\${${LOGIN_VARIABLE}}`,
        }),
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

export function renderMcp(bundle: CompiledSystemBundle): McpRenderResult {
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

  const prepareStdio = (server: Stdio, at: string): Stdio => {
    const { command, args = [], env = {} } = server;
    for (const [index, value] of [command, ...args].entries()) {
      const place = index === 0 ? `${at}/command` : `${at}/args/${index - 1}`;
      if (secretIn(value, place) !== undefined)
        refuse(
          "SECRET_IN_ARGUMENT",
          place,
          "Other programs can read a command line; pass this secret in env.",
        );
    }
    const plain: Record<string, string> = {};
    const secrets: SecretEnvironment[] = [];
    for (const [name, value] of Object.entries(env)) {
      const place = below(`${at}/env`, name);
      if (secretIn(value, place) === undefined) plain[name] = value;
      else if (secretVariables[name] === value)
        secrets.push({ name, reference: value });
      else undeclared(place);
    }
    if (secrets.length === 0) return server;
    secrets.sort(({ name: left }, { name: right }) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const wrapped = secretBlock
      ? SECRET_PROVIDERS[secretBlock.provider](secretBlock, {
          command,
          args,
          plain,
          secrets,
        })
      : undefined;
    if (!wrapped) {
      refuse("SECRET_PROVIDER", at, PROVIDER_REQUIREMENTS);
      return server;
    }
    return wrapped;
  };

  const prepareHttp = (server: Http, at: string): Remote => {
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
        variables.add(variable);
        secrets.push({ name, prefix: value.slice(0, -ref.length), variable });
      }
    }
    return { url: server.url, plain, secrets };
  };

  const prepared = Object.entries(mcpServers).map(([name, server]) => {
    const at = `/mcpServers/${name}`;
    if ("command" in server) {
      const stdio = prepareStdio(server, at);
      return { name, at, entry: (target: Target) => target.stdio(stdio) };
    }
    const remote = prepareHttp(server, at);
    return { name, at, entry: (target: Target) => target.http(remote) };
  });
  const rendered = harnesses.flatMap((harness): RenderedServers[] => {
    const target = TARGETS[harness];
    if (!target || prepared.length === 0) return [];
    const servers: Record<string, Entry> = {};
    for (const { name, at, entry } of prepared) {
      const value = entry(target);
      if (typeof value === "string")
        refuse("SECRET_HEADER_UNSUPPORTED", at, value);
      else servers[name] = withoutEmpty(value);
    }
    const { path, key } = target;
    return [{ harness, path, key, servers }];
  });
  if (problems.length > 0) return { ok: false, problems };
  const unsupported = harnesses.filter((name) => !TARGETS[name]);
  return {
    ok: true,
    rendered,
    unsupported: prepared.length > 0 ? unsupported : [],
    variables: [...variables].sort(),
  };
}
