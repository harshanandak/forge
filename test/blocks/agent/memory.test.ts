import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
  type JsonSchema,
  validateWithSchema,
} from "../../../src/contract/schema.ts";

const module = { exports: {} };
runInNewContext(
  new Bun.Transpiler({ loader: "ts" }).transformSync(
    readFileSync(
      resolve(import.meta.dirname, "../../../src/blocks/agent/entry.cts"),
      "utf8",
    ),
  ),
  {
    module,
    fail: (code: string, message: string) => {
      throw new Error(`${code}: ${message}`);
    },
  },
);
const entry = module.exports as Record<
  string,
  (call: unknown) => {
    file?: string;
    instruction: string;
    config?: {
      hooks: Record<
        string,
        {
          matcher?: string;
          hooks: { type: string; command: string; timeout?: number }[];
        }[]
      >;
    };
  }
>;
const adapter = {
  id: "custom",
  detect: ["CUSTOM"],
  memory: { kind: "hook", file: "~/custom/hooks.json", start: "CustomStart" },
};
const bothAdapter = {
  id: "custom",
  detect: ["CUSTOM"],
  memory: { kind: "hook", file: "~/custom/hooks.json", start: "SessionStart" },
  guard: {
    kind: "hook",
    file: "~/custom/hooks.json",
    stop: "Stop",
    command: "PreToolUse",
  },
};
const call = (
  input = {},
  adapters = [adapter],
  env: Record<string, string> = { CUSTOM: "1" },
) => ({
  input,
  config: { adapters },
  services: {
    environment: {
      packageRoot: "C:\\Forge install",
      platform: "win32",
      select: (names: readonly string[]) =>
        Object.fromEntries(
          names
            .filter((name) => env[name] !== undefined)
            .map((name) => [name, env[name]!]),
        ),
    },
  },
});

test("guard operation exists and renders a data-driven SessionStart hook without a matcher", () => {
  expect(typeof entry["agent.guard"]).toBe("function");
  for (const input of [{}, { id: "custom" }]) {
    const result = entry["agent.guard"]!(call(input));
    expect(result.file).toBe("~/custom/hooks.json");
    expect(result.instruction).toMatch(/merge.*preserv/i);
    expect(result.config).toEqual({
      hooks: {
        CustomStart: [
          {
            hooks: [
              {
                type: "command",
                command:
                  'node "C:/Forge install/templates/delivery/harness/memory-start.mjs"',
                timeout: 20,
              },
            ],
          },
        ],
      },
    });
  }
}, 30_000);

test("memory capability is schema-declared and rejects incomplete hooks and extra fields", () => {
  const schema = JSON.parse(
    readFileSync(
      resolve(
        import.meta.dirname,
        "../../../src/blocks/agent/schemas/adapter.json",
      ),
      "utf8",
    ),
  ) as JsonSchema;
  expect(validateWithSchema(schema, adapter)).toEqual([]);
  for (const memory of [
    { kind: "hook", file: "x" },
    { kind: "hook", file: "x", start: "Start", extra: true },
    { kind: "none", file: "x" },
  ])
    expect(validateWithSchema(schema, { ...adapter, memory })).not.toEqual([]);
}, 30_000);

test("guard gives nonhook adapters an underlying-harness pointer and a no-guard warning", () => {
  expect(typeof entry["agent.guard"]).toBe("function");
  const plain = { id: "plain", detect: [] };
  const result = entry["agent.guard"]!({
    ...call({ id: "plain" }),
    config: { adapters: [plain] },
  });
  expect(result.config).toBeUndefined();
  expect(result.instruction).toMatch(/underlying harness/i);
  expect(result.instruction).toMatch(/no done-claim guard/i);
  expect(result.instruction).toContain("no command guard");
  expect(result.instruction).not.toContain("\n");
}, 30_000);

test("guard renders guard and memory hooks together when one adapter declares both in one file", () => {
  const result = entry["agent.guard"]!(call({ id: "custom" }, [bothAdapter]));
  expect(result.file).toBe("~/custom/hooks.json");
  expect(result.instruction).toMatch(/merge.*preserv/i);
  expect(result.config).toEqual({
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command:
                'node "C:/Forge install/templates/delivery/skills/forge-build/done-claim.mjs"',
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command:
                'node "C:/Forge install/templates/delivery/harness/guard.mjs"',
            },
          ],
        },
      ],
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command:
                'node "C:/Forge install/templates/delivery/harness/memory-start.mjs"',
              timeout: 20,
            },
          ],
        },
      ],
    },
  });
}, 30_000);

test("guard appends a memory hook whose event collides with the guard stop event", () => {
  const colliding = {
    ...bothAdapter,
    memory: {
      kind: "hook",
      file: "~/custom/hooks.json",
      start: "Stop",
    },
  };
  const result = entry["agent.guard"]!(call({ id: "custom" }, [colliding]));
  const stop = result.config!.hooks.Stop!;
  expect(stop).toHaveLength(2);
  expect(stop[0]!.hooks[0]!.command).toContain("done-claim.mjs");
  expect(stop[1]!.hooks[0]).toEqual({
    type: "command",
    command:
      'node "C:/Forge install/templates/delivery/harness/memory-start.mjs"',
    timeout: 20,
  });
}, 30_000);

test("guard rejects adapters whose memory and guard hooks target different files without naming their paths", () => {
  const split = {
    ...bothAdapter,
    memory: {
      kind: "hook",
      file: "~/custom/other.json",
      start: "SessionStart",
    },
  };
  let message = "";
  try {
    entry["agent.guard"]!(call({ id: "custom" }, [split]));
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("INPUT_INVALID");
  expect(message).toContain("memory.file");
  expect(message).toContain("guard.file");
  expect(message).not.toContain("~/custom/hooks.json");
  expect(message).not.toContain("~/custom/other.json");
  expect(message).not.toContain("other.json");
}, 30_000);

test("detected T3 inherits the memory hook from the first matched over adapter", () => {
  expect(typeof entry["agent.guard"]).toBe("function");
  const t3 = { id: "t3", detect: ["T3"], over: ["custom"] };
  const detectedResult = entry["agent.guard"]!({
    ...call({}, [adapter], { CUSTOM: "1", T3: "1" }),
    config: { adapters: [t3, adapter] },
  });
  expect(detectedResult.file).toBe("~/custom/hooks.json");
  expect(detectedResult.config?.hooks.CustomStart).toHaveLength(1);
  const namedResult = entry["agent.guard"]!({
    ...call({ id: "t3" }, [adapter], { CUSTOM: "1", T3: "1" }),
    config: { adapters: [t3, adapter] },
  });
  expect(namedResult.config).toBeUndefined();
  expect(namedResult.instruction).toMatch(/underlying harness/i);
}, 30_000);

test("guard rejects unknown adapters and unsafe installed companion paths", () => {
  expect(typeof entry["agent.guard"]).toBe("function");
  expect(() => entry["agent.guard"]!(call({ id: "unknown" }))).toThrow(
    "INPUT_INVALID: Unknown agent unknown",
  );
  for (const character of ["$", "`", '"', "'", "%", "!", "\n", "\r", "\0"]) {
    const fixture = call();
    fixture.services.environment.packageRoot = `C:/Forge ${character} install`;
    expect(() => entry["agent.guard"]!(fixture)).toThrow("INPUT_INVALID");
  }
}, 30_000);
