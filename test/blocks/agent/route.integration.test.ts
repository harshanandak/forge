import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  input: { role: string; project: string; size?: "small" | "normal" | "hard" };
  config: { adapters: never[] };
  services: {
    environment: {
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

function call(project: string, models = fixture, size?: "small") {
  return {
    input: {
      role: "build",
      project,
      ...(size === undefined ? {} : { size }),
    },
    config: { adapters: [] },
    services: {
      environment: {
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
  const expected = expectedPayload("small");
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

test("route.get matches mixed-case model overrides only on Windows", async () => {
  for (const platform of ["win32", "linux"] as const) {
    const request = call("alpha");
    let script: string | undefined;
    await operations["route.get"]!({
      ...request,
      services: {
        environment: {
          platform,
          select: () => ({ Forge_Models_Mjs: fixture }),
        },
        process: {
          resolve: () => ({ kind: "resolved" }),
          run: async (_node: unknown, args: string[]) => {
            script = args[0];
            return {
              signal: null,
              exitCode: 0,
              stdout: JSON.stringify(expectedPayload()),
              stderr: "",
            };
          },
        },
      },
    });
    expect(script).toBe(
      platform === "win32"
        ? fixture
        : "E:/Personal-Projects/tools/automation/models.mjs",
    );
  }
});
