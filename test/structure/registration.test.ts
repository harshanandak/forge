import { blockImports, importEdges } from "./lib/imports.ts";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  registrationEntries,
  registrationPath,
} from "../../tools/ci/registration.ts";

const source = readFileSync(
  "test/structure/fixtures/registration.txt",
  "utf8",
).replaceAll("\r\n", "\n");
const groups =
  source
    .replace(
      "\nfunction registration",
      "class MissingRegistration extends ForgeFailure {}\n\nfunction registration",
    )
    .replace("throw new ForgeFailure", "throw new MissingRegistration") +
  `
import type { JsonSchema } from "./contract/schema.ts";
const cloud = registration<{ loginSchema: JsonSchema }>(
  "forge/cloud", new URL("./blocks/cloud/host.ts", import.meta.url),
);
export function requireLoginSchema(): JsonSchema { return cloud().loginSchema; }
export function reportAvailable() {
  try { requireReport(); return true; }
  catch (error) { if (error instanceof MissingRegistration) return false; throw error; }
}
`;
const work =
  groups +
  `
import type * as Work from "./blocks/work/read-host.ts";
export type ContextIndex = Work.context.ContextIndex;
export const requireWork = registration("forge/work", new URL("./blocks/work/read-host.ts", import.meta.url));
`;
const paths = ["./blocks/check/host.ts", "./blocks/cloud/host.ts"];
test("private generic registrations and helper functions preserve every entry", async () => {
  expect(await registrationEntries(groups)).toEqual(paths);
  expect(await registrationEntries(work)).toEqual([
    ...paths,
    "./blocks/work/read-host.ts",
  ]);
  expect(
    await registrationEntries(
      work +
        `export function adapterRegistration() {
 return registration<{ adapterSchema: JsonSchema }>("forge/agent", new URL("./blocks/agent/host.ts", import.meta.url));
 }`,
    ),
  ).toEqual([...paths, "./blocks/work/read-host.ts", "./blocks/agent/host.ts"]);
}, 15000);

for (const [name, text] of Object.entries({
  computed: groups.replace('"./blocks/cloud/host.ts"', "path"),
  outside: groups.replace("./blocks/cloud", "./other/cloud"),
  root: groups.replace(
    '"./blocks/cloud/host.ts", import.meta.url',
    '"host.ts", root',
  ),
  alias: groups + "const renamed = registration;",
  callback: groups + "pass(registration);",
  factory: groups + "createRequire(import.meta.url);",
  loader: groups.replace("load(resolved)", "load(path)"),
  require: groups + "function other() { require(path); }",
  eval: groups + "eval(code);",
  builtin: groups + "process.getBuiltinModule(name);",
  requireKey: groups + 'other["require"](path);',
  factoryKey: groups + 'other["createRequire"](path);',
  shadow: groups + "const URL = other;",
  parameter: groups + "function helper(URL: unknown) {}",
  meta: groups + "const meta = import.meta;",
  dynamic: groups + "import(path);",
  id: groups.replace('"forge/cloud"', "id"),
}))
  test(
    "registration refuses " + name,
    async () => {
      expect(await registrationEntries(text)).toBeUndefined();
    },
    5000,
  );

for (const folder of ["core", "surface"]) {
  for (const forwarded of [true, false]) {
    test(
      folder + " refuses registration with forwarding " + forwarded,
      async () => {
        const files = [
          {
            path: "src/" + folder + "/entry.ts",
            text: forwarded
              ? 'import "../bridge.ts";'
              : 'import "../registration.ts";',
          },
          { path: "src/bridge.ts", text: 'export * from "./registration.ts";' },
          { path: registrationPath, text: source },
        ];
        const edges = await importEdges(files);
        expect(() => blockImports(edges(files))).toThrow(
          "cannot import registration",
        );
      },
      5000,
    );
  }
}

if (existsSync(registrationPath))
  test("the shipped registration uses the reviewed loader and literal entries", async () => {
    expect(
      await registrationEntries(readFileSync(registrationPath, "utf8")),
    ).toBeDefined();
  }, 5000);
