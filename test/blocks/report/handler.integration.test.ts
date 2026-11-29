import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { Catalog, captureBlock } from "../../../src/core/catalog/index.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import { admit, grant, TrustStore } from "../../fixtures/owner-approval.ts";
import { reportFixture } from "./fixtures.ts";

setDefaultTimeout(30_000);

const namespace = "forge/report";
const actor = { kind: "human", id: "report-fixture" } as const;
const message = "Show a short confirmation";
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const fingerprint =
  "fp1:" +
  sha256(JSON.stringify(["fp1", "unknown", "unknown", "bug", message]));

function runtime(device: string, now: number, granted = true) {
  const block = captureBlock(
    resolve(import.meta.dirname, "../../../dist/src/blocks/report"),
    blockCapture,
  );
  const catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { report: { source: { path: "./report" } } },
    },
    new Map([["report", block]]),
    undefined,
    ["forge.state@1.0.0", "forge.crypto@1.0.0"],
  );
  const trust = new TrustStore();
  admit(trust, block.digest);
  if (granted) grant(trust, block.digest, ["report:write"]);
  return new Runtime(catalog, trust, {
    isolation: nodeRunIsolation,
    services: async (_instance, context, scope) => {
      const store = LocalState.deviceRecords(device);
      const write = scope.effects.includes("report:write");
      try {
        const owner = await store.open(write);
        return {
          ownership: "owned",
          close: () => store.close(),
          value: {
            state: {
              ...createStateClient({
                owner,
                namespace,
                context,
                write,
                requestId: "report-fixture",
              }),
              host: {
                labels: [],
                context: { forgeVersion: "1.2.3", os: "linux", harness: "cli" },
                now: () => now,
              },
            },
            crypto: { sha256 },
          },
        };
      } catch (error) {
        await store.close();
        throw error;
      }
    },
  });
}

const request = {
  schemaVersion: "forge.invocation/1",
  requestId: "report-fixture",
  op: "report.create",
  input: { message },
  caller: "human",
  context: { actor, device: { id: "fixture-device" } },
} as const;

async function read(device: string) {
  const store = LocalState.deviceRecords(device);
  try {
    const owner = await store.open(false);
    return {
      row: owner?.get(namespace, fingerprint),
      rows: owner?.list(namespace) ?? [],
      events: owner?.events(namespace) ?? [],
    };
  } finally {
    await store.close();
  }
}

test("report.create persists the exact fingerprint row after the runtime closes", async () => {
  using f = reportFixture();
  const result = await runtime(f.device, Date.UTC(2026, 0, 1)).invoke(request);
  expect(result).toMatchObject({
    ok: true,
    result: { fingerprint, count: 1, promotion: "unpromoted" },
  });
  const { row } = await read(f.device);
  expect(
    row,
    "persisted report row for the exact returned fingerprint",
  ).toBeDefined();
  expect(row?.value).toMatchObject({ count: 1 });
});
