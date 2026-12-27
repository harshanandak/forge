import { runCli } from "../../src/surface/cli.ts";
import { candidate, fakeCatalog } from "../surface/fixtures/catalog.ts";
import { expect, test } from "bun:test";
import { readOnlyCatalog } from "../../src/assembly/engine.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import type { SurfaceCatalog } from "../../src/surface/catalog.ts";

const read = {
  effects: [],
  context: "project",
} as unknown as OperationDeclaration;
const write = {
  effects: ["issue:write"],
  context: "project",
} as unknown as OperationDeclaration;

function counted(): {
  catalog: SurfaceCatalog;
  lists: string[];
  runs: string[];
} {
  const lists: string[] = [];
  const runs: string[] = [];
  const entries = [
    { op: "issue.show", declaration: read },
    { op: "issue.create", declaration: write },
  ];
  const catalog = {
    list(requestedOp?: string) {
      lists.push(requestedOp ?? "");
      return entries.filter(
        (entry) => requestedOp === undefined || entry.op === requestedOp,
      );
    },
    invoke(request: { op: string }) {
      runs.push(request.op);
      return Promise.resolve({
        ok: true,
        op: request.op,
        status: "OK",
        result: null,
        warnings: [],
      });
    },
  } as unknown as SurfaceCatalog;
  return { catalog, lists, runs };
}

test("a read the caller already listed is invoked without listing the catalog again", async () => {
  const { catalog, lists, runs } = counted();
  const declined: string[] = [];
  const warm = readOnlyCatalog(catalog, (reason) => declined.push(reason));
  warm.list("issue.show");
  await warm.invoke({ op: "issue.show", input: {} } as never);
  expect(lists).toEqual(["issue.show"]);
  expect(runs).toEqual(["issue.show"]);
  expect(declined).toEqual([]);
}, 5_000);

test("a listed write is declined and never invoked", async () => {
  const { catalog, runs } = counted();
  const declined: string[] = [];
  const warm = readOnlyCatalog(catalog, (reason) => declined.push(reason));
  warm.list();
  await warm.invoke({ op: "issue.create", input: {} } as never);
  expect(runs).toEqual([]);
  expect(declined).toEqual(["writes:issue.create"]);
}, 5_000);

test("warm engine declines former names before execution so the client can warn", async () => {
  const catalog = fakeCatalog([
    {
      ...candidate("sample.echo", { formerly: ["sample.old"] }),
      outputSchema: { "x-cli-output": "value" },
    },
  ]);
  const declined: string[] = [];
  const warm = readOnlyCatalog(catalog, (reason) => declined.push(reason));
  await runCli(warm, ["sample", "old", "hello"]);
  expect(declined).toEqual(["former:sample.old"]);
  expect(catalog.calls).toHaveLength(0);
}, 5000);
