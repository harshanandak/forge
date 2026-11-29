import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as contract from "../../src/contract/hooks.ts";
import { HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import { base, inTemp, key, loopback } from "./hook-client-fixture.ts";
import { denied, fail, ok } from "./mcp-wire.ts";

setDefaultTimeout(5_000);
const dir = new URL("../../src/hooks/", import.meta.url);
const shared = new URL("shared.ts", dir);
type Library = {
  HOOK_PATHS: unknown;
  HOOK_READ_TOOLS: unknown;
  HOOK_TIMEOUT_MS: unknown;
  hookForgeToolNames(name: string): readonly string[];
  call(route: string, id: string): Promise<{ value?: unknown; error?: string }>;
};
const baseUrl = "http://127.0.0.1:4321/base";
const success = () => Response.json(ok("hub.hook-mode", {}));

const spyFetch = () => spyOn(globalThis, "fetch");
type Call = (route?: string) => ReturnType<Library["call"]> | undefined;
type Config = (url?: string, file?: string) => void;

type Control = {
  call: Call;
  path: string;
  config: Config;
  spy: typeof spyFetch;
};
type Check = (f: Control) => Promise<void>;
const transport = (run: Check) =>
  inTemp(async (root) => {
    const path = join(root, "host");
    const keys = ["FORGE_HUB_URL", "FORGE_HUB_HOST_KEY_FILE"] as const;
    const saved = keys.map((name) => process.env[name]);
    const config = (url?: string, file?: string) => {
      for (const [index, name] of keys.entries()) {
        const value = [url, file][index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    let fetcher: ReturnType<typeof spyFetch> | undefined;
    const spy = () => (fetcher = spyFetch());
    try {
      const library = (await Bun.file(shared).exists())
        ? await load()
        : undefined;
      await writeFile(path, key);
      config(baseUrl, path);
      const call: Call = (route = "mode") =>
        library?.call(route, base.hostSessionId);
      await run({ call, path, config, spy });
    } finally {
      fetcher?.mockRestore();
      config(saved[0], saved[1]);
    }
  });
const load = async () => (await import(shared.href)) as Library;
const error = (code: string) => ({ error: code });

test.each(["session", "mode"])(
  "H23 hook failures follow client policy for %s",
  async (route: string) =>
    transport(async ({ call, spy }) => {
      const op = "hub.hook-" + route;
      const refusal = (code: string, status: number) =>
        Response.json(denied(fail(code, "private text"), op), { status });
      const cases = [
        [refusal("BLOCK_DISABLED", 503), "BLOCK_DISABLED"],
        [refusal("UNAUTHENTICATED", 401), "UNAUTHENTICATED"],
        [new Response("bad JSON"), "INVALID_RESPONSE"],
        [Response.json({ ...ok(op, {}), status: "FAIL" }), "INVALID_RESPONSE"],
      ] as const;
      const fetcher = spy();
      for (const [response, expected] of cases) {
        fetcher.mockResolvedValue(response);
        expect(await call(route)).toEqual(error(expected));
      }
      fetcher.mockRejectedValue(new Error("private socket information"));
      expect(await call(route)).toEqual(error("HUB_UNREACHABLE"));
    }),
);

const transportTest = (name: string, run: Check) =>
  test(name, () => transport(run));

transportTest(
  "H23 hook transport validates base and key before fetch",
  async ({ call, path, config, spy }) => {
    const fetcher = spy();
    const unsafe =
      "nonsense http://example.invalid http://localhost:4321 https://user:pass@example.invalid";
    const suffixes = ["?", "#", "/", "/mcp"].map((suffix) => baseUrl + suffix);
    for (const url of [undefined, ...unsafe.split(" "), ...suffixes]) {
      config(url, path);
      expect(await call()).toEqual(error("HUB_URL_INVALID"));
    }
    await writeFile(path, "malformed");
    for (const file of [undefined, path + "-missing", join(path, ".."), path]) {
      config(baseUrl, file);
      expect(await call()).toEqual(error("HOST_KEY_UNAVAILABLE"));
    }
    expect(fetcher.mock.calls).toHaveLength(0);
    await writeFile(path, key);
    const controls = [
      baseUrl,
      "https://example.invalid/base",
      "http://[::1]:4321/base",
    ];
    for (const url of controls) {
      fetcher.mockResolvedValue(success());
      config(url, path);
      expect(await call()).toEqual({ value: {} });
      expect(fetcher.mock.calls.at(-1)?.[0]).toBe(url + "/hook/mode");
    }
  },
);

transportTest(
  "H23 hooks never forward redirects",
  async ({ call, path, config }) => {
    let first = 0;
    let received = 0;
    const sink = loopback(() => {
      received++;
      return new Response();
    });
    const redirect = loopback(() => {
      first++;
      return Response.redirect(sink.url, 307);
    });
    try {
      config(redirect.url, path);
      expect(await call()).toEqual(error("HUB_UNREACHABLE"));
      expect([first, received]).toEqual([1, 0]);
    } finally {
      await Promise.all([redirect.close(), sink.close()]);
    }
  },
);

transportTest(
  "H23 hooks use fresh key and configured names",
  async ({ call, path, spy }) => {
    const fetcher = spy();
    for (const secret of [key, HOST_KEY_PREFIX + "b".repeat(43)]) {
      await writeFile(path, secret + "\n");
      fetcher.mockResolvedValue(success());
      expect(await call()).toEqual({ value: {} });
      const [url, init] = fetcher.mock.calls.at(-1) ?? [];
      const bearer = new Headers(init?.headers).get("authorization");
      expect(bearer === "Bearer " + secret).toBe(true);
      expect([url, init?.body]).toEqual([
        baseUrl + "/hook/mode",
        JSON.stringify(base),
      ]);
    }
    expect(fetcher.mock.calls).toHaveLength(2);
    expect((await load()).hookForgeToolNames("custom")).toEqual(
      contract.hookForgeToolNames("custom"),
    );
  },
);

test("H23 hook libraries are quiet and standalone", async () => {
  const names = await readdir(dir).catch(() => []);
  const libraries = ["pre-tool.ts", "session-start.ts", "shared.ts"];
  expect(names.sort()).toEqual(libraries);
  const library = await load();
  const { session, mode } = contract.HOOK_PATHS;
  expect(library.HOOK_PATHS).toEqual({ session, mode });
  expect(library.HOOK_READ_TOOLS).toEqual(contract.HOOK_READ_TOOLS);
  expect(library.HOOK_TIMEOUT_MS).toEqual(contract.HOOK_TIMEOUT_MS);
  for (const name of names) {
    const source = await Bun.file(new URL(name, dir)).text();
    const imports = [
      ...source.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g),
    ];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, name] of imports)
      expect(name).toMatch(/^(?:node:|\.\/shared\.(?:ts|js)$)/);
  }
});
