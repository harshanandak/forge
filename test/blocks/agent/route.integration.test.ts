import { hostNodeExecutable } from "../../../src/adapters/process/resolve.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isAbsolute, posix, resolve, win32 } from "node:path";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import {
  type JsonSchema,
  validateWithSchema,
} from "../../../src/contract/schema.ts";

setDefaultTimeout(30_000);

type Route = Record<string, unknown>;
type Refusal = Error & {
  code?: string;
  details?: { observed?: Record<string, unknown> };
};
type Handler = (call: {
  input: {
    role: string;
    project: string;
    size?: "small" | "normal" | "hard";
    explicit?: readonly string[];
  };
  config: { adapters: never[] };
  services: {
    environment: {
      nodeExecutable?: string;
      isAbsolute(path: string): boolean;
      platform?: NodeJS.Platform;
      select(names: readonly string[]): Readonly<Record<string, string>>;
    };
    process: unknown;
  };
}) => Promise<Route>;

const root = resolve(import.meta.dirname, "../../../src/blocks/agent");
const fixture = resolve(import.meta.dirname, "fixtures/models.mjs");
const missing = resolve(import.meta.dirname, "fixtures/missing-models.mjs");
let operations: Record<string, Handler>;
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
beforeAll(() => {
  globals.fail = (
    code: string,
    message: string,
    details?: { observed?: unknown },
  ) => {
    throw Object.assign(new Error(`${code}: ${message}`), { code, details });
  };
  operations = require(resolve(root, "entry.cts")) as typeof operations;
});
afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

const port = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 1000,
    pollIntervalMs: 25,
    drainTimeoutMs: 100,
    maxConcurrent: 1,
  },
});
const processService: ProcessPort & { readonly cwd: string } = {
  capability: port.capability,
  cwd: resolve(import.meta.dirname, "../../.."),
  resolve: (executable, env) => port.resolve(executable, env),
  run: (executable, args, options) => port.run(executable, args, options),
};
const environment: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  ),
);

function call(
  project: string,
  models = fixture,
  size?: "small",
  explicit?: readonly string[],
) {
  return {
    input: {
      role: "build",
      project,
      ...(size === undefined ? {} : { size }),
      ...(explicit === undefined ? {} : { explicit }),
    },
    config: { adapters: [] },
    services: {
      environment: {
        isAbsolute,
        nodeExecutable: hostNodeExecutable(environment)!,
        select(names: readonly string[]) {
          const selected: Record<string, string> = {
            ...environment,
            FORGE_MODELS_MJS: models,
          };
          return Object.fromEntries(
            names
              .filter((name) => selected[name] !== undefined)
              .map((name) => [name, selected[name]!]),
          );
        },
      },
      process: processService,
    },
  };
}

async function route(project: string, models = fixture, size?: "small") {
  return operations["route.get"]!(call(project, models, size));
}

async function refusal(project: string, models = fixture): Promise<Refusal> {
  try {
    await route(project, models);
  } catch (error) {
    return error as Refusal;
  }
  throw new Error("route.get unexpectedly succeeded");
}

function expectedPayload(size?: "small") {
  return {
    role: "build",
    providerInstanceId: "fixture-provider",
    model: "fixture-model",
    options: {
      effort: "high",
      project: "alpha",
      ...(size === undefined ? {} : { size }),
    },
    fallbacks: [
      {
        providerInstanceId: "fallback-provider",
        model: "fallback-model",
        options: { effort: "low" },
      },
    ],
    modelRules: [{ when: "fallback", use: "fallback-provider" }],
    policyHash: `sha256:${"1".repeat(64)}`,
    catalogHash: `sha256:${"2".repeat(64)}`,
  };
}

test("route.get passes the fixture catalog JSON through with byte-compatible key order", async () => {
  const expected = {
    ...expectedPayload("small"),
    chosenWithoutUsage: true,
    unknownCandidates: [
      { providerInstanceId: "fixture-provider", model: "fixture-model" },
      { providerInstanceId: "fallback-provider", model: "fallback-model" },
    ],
  };
  const result = await route("alpha", fixture, "small");
  expect(result).toEqual(expected);
  expect(Object.keys(result)).toEqual(Object.keys(expected));
});

test("route.get refuses a nonzero models.mjs exit with stderr in structured evidence", async () => {
  const error = await refusal("fail");
  expect(error.code).toBe("ROUTE_UNAVAILABLE");
  expect(error.message).toContain("did not complete successfully");
  expect(error.details?.observed?.exitCode).toBe(1);
  expect(String(error.details?.observed?.stderr)).toContain(
    "fixture policy failure",
  );
});

test("route.get refuses unparseable models.mjs stdout with stderr in structured evidence", async () => {
  const error = await refusal("garbage");
  expect(error.code).toBe("ROUTE_INVALID");
  expect(error.details?.observed?.stdout).toBe("not-json\n");
  expect(String(error.details?.observed?.stderr)).toContain(
    "fixture garbage stderr",
  );
});

test("route.get refuses a missing models.mjs instead of returning a default target", async () => {
  const error = await refusal("alpha", missing);
  expect(error.code).toBe("ROUTE_UNAVAILABLE");
  expect(String(error.details?.observed?.stderr)).toMatch(
    /missing-models|Cannot find module/,
  );
  expect(String(error.details?.observed?.stderr)).not.toContain(
    "missing-models.mjs",
  );
  expect(String(error.details?.observed?.stderr)).not.toContain(
    import.meta.dirname,
  );
  expect(error.details?.observed).not.toHaveProperty("model");
});

test("route.get retains unknown role choices", async () => {
  const request = call("alpha");
  request.input.role = "unknown";
  await expect(operations["route.get"]!(request)).rejects.toMatchObject({
    details: {
      observed: {
        stderr: 'Unknown role "unknown". Roles: build, ops. Aliases: edit\n',
      },
    },
  });
});

test("route.get redacts escaped paths in invalid JSON", async () => {
  const error = await refusal("invalid-path");
  expect(error.code).toBe("ROUTE_INVALID");
  expect(error.details?.observed?.stdout).toBe('invalid "[redacted]');
});

test("route.get error text never names routing.yaml", async () => {
  for (const error of [
    await refusal("fail"),
    await refusal("garbage"),
    await refusal("alpha", missing),
  ]) {
    const text = `${error.message}\n${JSON.stringify(error.details ?? {})}`;
    expect(text).not.toContain("routing.yaml");
    expect(text).not.toContain(".forge/routing");
  }
});

function schema(name: string): JsonSchema {
  return JSON.parse(
    readFileSync(resolve(root, `schemas/${name}.json`), "utf8"),
  ) as JsonSchema;
}

test("route input schema keeps roles runtime-defined and requires project", () => {
  const input = schema("route.input");
  expect(
    validateWithSchema(input, { role: "deploy", project: "alpha" }),
  ).toEqual([]);
  expect(
    validateWithSchema(input, {
      role: "build",
      project: "alpha",
      size: "hard",
    }),
  ).toEqual([]);
  for (const value of [
    { role: "build" },
    { project: "alpha" },
    { role: "build", project: "alpha", size: "huge" },
    { role: "build", project: "alpha", extra: true },
  ])
    expect(validateWithSchema(input, value)).not.toEqual([]);
});

test("route output schema accepts the fixture result", () => {
  expect(
    validateWithSchema(schema("route.output"), expectedPayload("small")),
  ).toEqual([]);
});

test("route.get refuses when FORGE_MODELS_MJS is unset before launch", async () => {
  const request = call("alpha");
  for (const platform of ["win32", "linux"] as const) {
    let launched = false;
    await expect(
      operations["route.get"]!({
        ...request,
        services: {
          environment: {
            ...request.services.environment,
            platform,
            isAbsolute:
              platform === "win32" ? win32.isAbsolute : posix.isAbsolute,
            select: () => ({}),
          },
          process: {
            run() {
              launched = true;
            },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "ROUTE_UNAVAILABLE",
      message:
        "ROUTE_UNAVAILABLE: Set FORGE_MODELS_MJS to the absolute path of a routing script",
    });
    expect(launched).toBe(false);
  }
});

test("route.get refuses relative and empty POSIX overrides before launch", async () => {
  for (const models of ["relative/models.mjs", "", "E:/catalog.mjs"]) {
    const request = call("alpha", models);
    let launched = false;
    await expect(
      operations["route.get"]!({
        ...request,
        services: {
          environment: {
            ...request.services.environment,
            platform: "linux",
            isAbsolute: posix.isAbsolute,
          },
          process: {
            run() {
              launched = true;
            },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "ROUTE_UNAVAILABLE",
      message:
        "ROUTE_UNAVAILABLE: Catalog path must be an absolute path for this platform",
    });
    expect(launched).toBe(false);
  }
});

test("route.get forwards each explicit id and relays the catalog quota block", async () => {
  const request = call("alpha", fixture, undefined, ["canary", "fable-2"]);
  const launches: string[][] = [];
  const quota = {
    snapshotAt: "2030-01-01T00:00:00Z",
    size: "normal",
    candidates: [
      { model: "fable-2", state: "surplus", action: "promoted" },
      { model: "fallback-model", state: "unknown", action: "kept" },
      { model: "fixture-model", state: "normal", action: "kept" },
    ],
  };
  const result = await operations["route.get"]!({
    ...request,
    services: {
      environment: request.services.environment,
      process: {
        run(_node: unknown, args: string[]) {
          launches.push(args);
          return {
            signal: null,
            exitCode: 0,
            timedOut: false,
            truncated: false,
            stdout: JSON.stringify({ ...expectedPayload(), quota }),
            stderr: "",
          };
        },
      },
    },
  });
  expect(launches).toEqual([
    [
      fixture,
      "route",
      "build",
      "--project",
      "alpha",
      "--explicit",
      "canary",
      "--explicit",
      "fable-2",
      "--json",
    ],
  ]);
  expect(result).toEqual({
    ...expectedPayload(),
    quota,
    chosenWithoutUsage: false,
    unknownCandidates: [
      { providerInstanceId: "fallback-provider", model: "fallback-model" },
    ],
  });
});

for (const [name, provider, second, unknown] of [
  ["two accounts share one usage row", "claude", "claude", 2],
  ["the providers differ", "claude", "codex", 1],
] as const) {
  test(`route.get reports unknown usage when ${name}`, async () => {
    const request = call("alpha");
    const targets = [
      { providerInstanceId: "one", provider, model: "shared" },
      { providerInstanceId: "two", provider: second, model: "shared" },
    ];
    const result = (await operations["route.get"]!({
      ...request,
      services: {
        environment: request.services.environment,
        process: {
          run: () => ({
            signal: null,
            exitCode: 0,
            timedOut: false,
            truncated: false,
            stdout: JSON.stringify({
              ...expectedPayload(),
              ...targets[0],
              fallbacks: [targets[1]],
              quota: {
                candidates: [{ provider, model: "shared", state: "normal" }],
              },
            }),
            stderr: "",
          }),
        },
      },
    })) as { chosenWithoutUsage: boolean; unknownCandidates: unknown[] };
    expect(result.unknownCandidates).toHaveLength(unknown);
    expect(result.chosenWithoutUsage).toBe(unknown === 2);
  });
}

test("route.get uses the host executable even when PATH offers a shim", async () => {
  const request = call("alpha");
  const nodeExecutable = "C:/trusted/node.exe";
  for (const platform of ["win32", "linux"] as const) {
    const launches: unknown[] = [];
    const result = operations["route.get"]!({
      ...request,
      services: {
        environment: {
          platform,
          nodeExecutable,
          isAbsolute:
            platform === "win32" ? win32.isAbsolute : posix.isAbsolute,
          select: () => ({
            Forge_Models_Mjs: "C:/catalog.mjs",
            PATH: "C:/planted",
          }),
        },
        process: {
          resolve: () => ({ kind: "resolved", path: "C:/planted/node.cmd" }),
          run: (node: unknown, args: string[]) => {
            launches.push([node, args[0]]);
            return { signal: null, exitCode: 0, stdout: "{}", stderr: "" };
          },
        },
      },
    });
    if (platform === "linux") {
      await expect(result).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
      expect(launches).toEqual([]);
    } else {
      await result;
      expect(launches).toEqual([
        [{ kind: "resolved", path: nodeExecutable }, "C:/catalog.mjs"],
      ]);
    }
  }
});
