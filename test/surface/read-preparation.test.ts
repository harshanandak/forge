import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import {
  listedCatalog,
  type SurfaceCatalog,
} from "../../src/surface/catalog.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

test("a CLI read prepares discovery once for parsing and dispatch", async () => {
  let preparations = 0;
  const catalog: SurfaceCatalog = {
    list() {
      preparations++;
      return discoveryOperations;
    },
    invoke() {
      return Promise.reject(
        new Error("Discovery must not activate a provider"),
      );
    },
  };
  const response = await runCli(catalog, [
    "catalog",
    "describe",
    "catalog.list",
  ]);
  expect(response.exitCode).toBe(0);
  expect(preparations).toBe(1);
}, 1000);

test("the next CLI read discovers changed declarations again", async () => {
  let name = "sample.first";
  let preparations = 0;
  const source = fakeCatalog();
  const catalog: SurfaceCatalog = {
    ...source,
    list() {
      preparations++;
      return [candidate(name)];
    },
  };
  for (const op of ["sample.first", "sample.second"]) {
    name = op;
    const response = await runCli(catalog, [op, "hello"]);
    expect(response.exitCode).toBe(0);
    expect(JSON.parse(response.stdout)).toMatchObject({
      op,
      result: { value: "hello" },
    });
  }
  expect(preparations).toBe(2);
  expect(source.calls.map((call) => call.op)).toEqual([
    "sample.first",
    "sample.second",
  ]);
}, 1000);

type CatalogEntries = readonly ReturnType<typeof candidate>[];

class ClassCatalog implements SurfaceCatalog {
  #preparations = 0;
  #admitted: string[] = [];
  #calls: string[] = [];
  #entries: CatalogEntries;

  constructor(entries: CatalogEntries) {
    this.#entries = entries;
  }

  get preparations() {
    return this.#preparations;
  }

  get admitted() {
    return this.#admitted;
  }

  get calls() {
    return this.#calls;
  }

  list(requestedOp?: string) {
    this.#preparations++;
    return requestedOp === undefined
      ? this.#entries
      : this.#entries.filter((entry) => entry.op === requestedOp);
  }

  admit(blockId: string, op: string) {
    this.#admitted.push(`${blockId}:${op}`);
  }

  invoke(request: Parameters<SurfaceCatalog["invoke"]>[0]) {
    this.#calls.push(request.op);
    return Promise.resolve({
      ok: true as const,
      op: request.op,
      status: "OK" as const,
      result: request.input,
      warnings: [],
    });
  }
}

test("a CLI write on a class catalog keeps prototype methods and lists once", async () => {
  const entry = {
    ...candidate("sample.write", { effects: ["project:write"] }),
    blockId: "example.org/sample",
    declaredOp: "sample.write",
  };
  const catalog = new ClassCatalog([entry]);
  const response = await runCli(catalog, ["sample", "write", "hello"]);
  expect(response.exitCode).toBe(0);
  expect(JSON.parse(response.stdout)).toMatchObject({
    ok: true,
    op: "sample.write",
    result: { value: "hello" },
  });
  expect(catalog.preparations).toBe(1);
  expect(catalog.admitted).toEqual(["example.org/sample:sample.write"]);
  expect(catalog.calls).toEqual(["sample.write"]);
}, 1000);

test("a block disabled after listing keeps its hint without another list", async () => {
  let lists = 0;
  const hint =
    "Enable the forge/sample block in .forge/config.yaml to use sample.";
  const catalog: SurfaceCatalog = {
    ...fakeCatalog([], {
      ok: false,
      status: "FAIL",
      error: {
        code: "UNKNOWN_COMMAND",
        message: "Operation is not assembled",
        retry: "never",
      },
      warnings: [],
    }),
    list() {
      lists++;
      return lists === 1
        ? [candidate("sample.write", { effects: ["project:write"] })]
        : [];
    },
    disabledBlockHint(noun) {
      return noun === "sample" ? hint : undefined;
    },
  };
  const response = await runCli(catalog, ["sample", "write", "hello"]);
  expect(JSON.parse(response.stdout)).toMatchObject({
    error: { code: "UNKNOWN_COMMAND", hint },
  });
  expect(lists).toBe(1);
}, 1000);

test("a catalog read forwards prototype foreground checks with their receiver", () => {
  class ForegroundCatalog extends ClassCatalog {
    #foreground = "sample.echo";
    isForegroundOnly(op: string) {
      return op === this.#foreground;
    }
  }
  const catalog = new ForegroundCatalog([candidate()]);
  const view = listedCatalog(catalog, catalog.list());
  expect(view.isForegroundOnly("sample.echo")).toBe(true);
  expect(catalog.preparations).toBe(1);
}, 1000);
