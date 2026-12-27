import { spawn, type ChildProcess } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { setSystemTime } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { servesWarm } from "../../src/assembly/engine.ts";
import memory from "../../src/blocks/memory/forge.block.json" with { type: "json" };
import work from "../../src/blocks/work/forge.block.json" with { type: "json" };
import { mcpToolName } from "../../src/contract/naming.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import { rsaFixture } from "../cloud/clerk-mcp.fixture.ts";
import { guardFixture, probe } from "../cloud/v3-project.fixture.ts";

export type Actor = "first" | "second";
export type Group = "local" | "hosted";
export type Input = Readonly<Record<string, unknown>>;
export type Outcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface Surface {
  call(op: string, input: Input, actor: Actor): Promise<Outcome>;
  advance?(hours: number): void;
  tools?(): Promise<readonly string[]>;
  close(): Promise<void>;
}

const windows = process.platform === "win32";
const path = (relative: string): string =>
  fileURLToPath(new URL(`../../${relative}`, import.meta.url));
const FORGE = path("dist/bin/forge.js");
const DAEMON = path("dist/bin/forge-daemon.js");
const NATIVE = path(
  `native/client/target/release/forge-native${windows ? ".exe" : ""}`,
);
export const nativeBuilt = (): boolean => existsSync(NATIVE);

const block = (name: string) => ({
  source: { builtin: `forge/${name}` },
  enabled: true,
});
const CONFIG = JSON.stringify({
  schemaVersion: "forge.config/1",
  blocks: {
    work: block("work"),
    memory: {
      ...block("memory"),
      config: { decisions: { idPattern: "ADR-NNN" } },
    },
  },
  mcp: {
    expose: ["issue", "memory", "decision", "project.status"],
    budget: 100,
  },
});

function localProject() {
  const root = realpathSync(
    mkdtempSync(join(windows ? tmpdir() : "/tmp", "fs-")),
  );
  const device = join(root, "d");
  const project = join(root, "a");
  const empty = join(root, "e");
  if (!windows) mkdirSync(device, { mode: 0o700 });
  mkdirSync(empty);
  const sibling = join(root, "b");
  for (const folder of [project, sibling]) {
    mkdirSync(join(folder, ".forge"), { recursive: true });
    writeFileSync(join(folder, ".forge/config.yaml"), CONFIG);
  }
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("FORGE_")),
  );
  return {
    device,
    project,
    sibling,
    empty,
    env: (actor: Actor): NodeJS.ProcessEnv => ({
      ...inherited,
      FORGE_DEVICE_ROOT: device,
      FORGE_RUNTIME: "node",
      FORGE_SESSION: actor,
    }),
    remove: () =>
      rmSync(root, { recursive: true, force: true, maxRetries: 10 }),
  };
}

interface Envelope {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

const outcome = (envelope: Envelope): Outcome =>
  envelope.ok
    ? { ok: true, result: envelope.result }
    : {
        ok: false,
        code: envelope.error?.code ?? "",
        message: envelope.error?.message ?? "",
      };

async function run(
  command: string,
  argv: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): Promise<Outcome> {
  const child = spawn(command, argv, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  const [status] = (await once(child, "close")) as [number | null];
  let envelope: Envelope;
  try {
    envelope = JSON.parse(stdout) as Envelope;
  } catch {
    throw new Error(`${argv.join(" ")} exited ${status}: ${stderr || stdout}`);
  }
  if (envelope.ok !== (status === 0))
    throw new Error(`${argv.join(" ")} exited ${status} with ${stdout}`);
  return outcome(envelope);
}

const argvFor = (op: string, input: Input): string[] => [
  ...op.split("."),
  "--input",
  JSON.stringify(input),
  "--json",
];

async function ended(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.stdin?.end();
  await closed;
}

export function nodeCli(): Promise<Surface> {
  const local = localProject();
  return Promise.resolve({
    call: (op, input, actor) =>
      run("node", [FORGE, ...argvFor(op, input)], {
        cwd: local.project,
        env: { ...local.env(actor), FORGE_DAEMON: "0" },
      }),
    close: () => Promise.resolve(local.remove()),
  });
}

const declarations = {
  ...work.operations,
  ...memory.operations,
} as unknown as Readonly<Record<string, OperationDeclaration>>;

const published = (device: string): boolean =>
  existsSync(device) &&
  readdirSync(device).some((name) => /^daemon-[0-9a-f]+\.key$/.test(name));

const requireWarmRead = `import { registerHooks } from "node:module";
  registerHooks({ load(url, context, next) {
    if (url.endsWith("/assembly/command.js") || url.endsWith("/assembly/cli-command.js"))
      throw new Error("Node CLI fell back to local execution for a warm read");
    return next(url, context);
  } });`;
const warmReadArgs = [
  "--import",
  `data:text/javascript,${encodeURIComponent(requireWarmRead)}`,
];

export async function warmCli(runtime: "native" | "node"): Promise<Surface> {
  const local = localProject();
  let daemon: ChildProcess | undefined;
  const close = async () => {
    try {
      if (
        daemon?.pid !== undefined &&
        daemon.exitCode === null &&
        daemon.signalCode === null
      ) {
        const exited = once(daemon, "close");
        daemon.kill();
        await exited;
      }
    } finally {
      local.remove();
    }
  };
  try {
    const seed = await run(
      "node",
      [FORGE, ...argvFor("issue.create", { title: "First" })],
      {
        cwd: local.sibling,
        env: { ...local.env("first"), FORGE_DAEMON: "0" },
      },
    );
    if (!seed.ok) throw new Error(seed.message);
    daemon = spawn("node", [DAEMON], {
      env: local.env("first"),
      stdio: "ignore",
      windowsHide: true,
    });
    await once(daemon, "spawn");
    const deadline = performance.now() + 30_000;
    while (!published(local.device)) {
      if (
        daemon.exitCode !== null ||
        daemon.signalCode !== null ||
        performance.now() >= deadline
      )
        throw new Error("The warm daemon did not start");
      await setTimeout(20);
    }
    return {
      call: (op, input, actor) => {
        const warm = servesWarm(declarations[op]!);
        const argv = argvFor(op, input);
        const cwd = local.project;
        const env = local.env(actor);
        if (runtime === "node")
          return run("node", [...(warm ? warmReadArgs : []), FORGE, ...argv], {
            cwd,
            env: { ...env, FORGE_DAEMON: "1" },
          });
        return run(NATIVE, argv, {
          cwd,
          env: warm ? { ...env, PATH: local.empty, Path: local.empty } : env,
        });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

interface RpcReply {
  readonly id?: number;
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text: string }[];
    readonly tools?: readonly { readonly name: string }[];
  };
  readonly error?: { readonly message: string };
}

const rpc = (id: number, method: string, params: object): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

const resultOf = (reply: RpcReply): NonNullable<RpcReply["result"]> => {
  if (reply.result === undefined)
    throw new Error(reply.error?.message ?? "The MCP reply has no result");
  return reply.result;
};

const toolCall = (op: string, input: Input) => ({
  name: mcpToolName(op),
  arguments: input,
});

const toolNames = (reply: RpcReply): readonly string[] =>
  (resultOf(reply).tools ?? []).map((tool) => tool.name);

function stdioClient(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn("node", [FORGE, "--mcp"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const waiting = new Map<number, PromiseWithResolvers<RpcReply>>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = JSON.parse(line) as RpcReply;
    if (reply.id !== undefined) waiting.get(reply.id)?.resolve(reply);
  });
  child.once("close", () => {
    for (const reply of waiting.values())
      reply.reject(new Error("The MCP server exited"));
  });
  let last = 0;
  const send = (method: string, params: object): Promise<RpcReply> => {
    const id = ++last;
    const reply = Promise.withResolvers<RpcReply>();
    waiting.set(id, reply);
    child.stdin.write(`${rpc(id, method, params)}\n`);
    return reply.promise.finally(() => waiting.delete(id));
  };
  const opened = send("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "surface-parity", version: "1" },
  }).then(() => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
  });
  return {
    opened,
    send,
    close: () => ended(child),
  };
}

export async function stdioMcp(): Promise<Surface> {
  const local = localProject();
  const clients = {
    first: stdioClient(local.project, local.env("first")),
    second: stdioClient(local.project, local.env("second")),
  };
  const close = async () => {
    await Promise.all([clients.first.close(), clients.second.close()]);
    local.remove();
  };
  try {
    await Promise.all([clients.first.opened, clients.second.opened]);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    call: async (op, input, actor) =>
      outcome(
        resultOf(await clients[actor].send("tools/call", toolCall(op, input)))
          .structuredContent as Envelope,
      ),
    tools: async () => toolNames(await clients.first.send("tools/list", {})),
    close,
  };
}

export async function hostedMcp(): Promise<Surface> {
  if (!("timingSafeEqual" in crypto.subtle))
    Object.defineProperty(crypto.subtle, "timingSafeEqual", {
      value: timingSafeEqual,
    });
  const resource = "https://w.example/mcp";
  const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
  const { pem, sign } = await rsaFixture();
  const project = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a",
    FORGE_CLOUD_ID_PREFIX: "a",
  });
  await project.send(probe, {});
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: "https://clerk.example.com",
    CLERK_REDIRECT_URI: "https://w.example/callback",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (request: Request) => project.fetch(request) }),
    },
    DIRECTORY: project.env.DIRECTORY,
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const send = async (actor: Actor, method: string, params: object) => {
    const token = await sign({ aud: resource, sub: `user_${actor}` });
    const response = await worker.fetch(
      new Request(resource, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: rpc(1, method, params),
      }),
      env,
    );
    return (await response.json()) as RpcReply;
  };
  return {
    call: async (op, input, actor) => {
      const reply = resultOf(
        await send(actor, "tools/call", toolCall(op, input)),
      );
      if (reply.isError !== true)
        return { ok: true, result: reply.structuredContent };
      const text = reply.content?.[0]?.text ?? "";
      const split = text.indexOf(": ");
      return {
        ok: false,
        code: text.slice(0, split),
        message: text.slice(split + 2),
      };
    },
    advance: (hours) => {
      setSystemTime(Date.now() + hours * 3_600_000);
    },
    tools: async () => toolNames(await send("first", "tools/list", {})),
    close: () => {
      setSystemTime();
      project.db.close();
      return Promise.resolve();
    },
  };
}
