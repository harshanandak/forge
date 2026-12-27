import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssembly } from "../../src/assembly/index.ts";
import {
  TRACKER_INTERFACE,
  trackerOperations,
} from "../fixtures/tracker-provider.ts";

test("assembled block-to-block slots require the process-hook fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-slot-"));
  const json = (folder: string, file: string, value: unknown): void =>
    writeFileSync(join(folder, file), JSON.stringify(value));
  const operation = {
    input: "value.json",
    output: "value.json",
    context: "stateless",
    timeoutMs: 1000,
    effects: [],
    idempotent: true,
    callers: ["human", "agent"],
    stability: "experimental",
  };
  try {
    for (const name of ["consumer", "provider"]) {
      const path = join(root, name);
      const operations = {
        [`${name}.read`]: operation,
        ...(name === "provider" ? trackerOperations(name) : {}),
      };
      mkdirSync(path);
      json(path, "forge.block.json", {
        schemaVersion: "forge.block/1",
        id: `example.org/${name}`,
        version: "1.0.0",
        authorAbi: "forge.author/v1",
        profile: "trusted-action-sync/v1",
        entry: "entry.cjs",
        docs: "docs.json",
        ...(name === "consumer"
          ? { requires: [{ slot: "host", interface: "forge.tracker@1" }] }
          : {
              provides: [{ interface: TRACKER_INTERFACE, noun: "provider" }],
            }),
        operations,
      });
      writeFileSync(join(path, "value.json"), '{"type":"string"}');
      json(path, "docs.json", {
        operations: Object.fromEntries(
          Object.keys(operations).map((op) => [
            op,
            { title: "Read", summary: "Read a value." },
          ]),
        ),
      });
      writeFileSync(
        join(path, "entry.cjs"),
        name === "consumer"
          ? "module.exports={'consumer.read':({input,services})=>services.host.read(input)}"
          : "module.exports={'provider.read':({input})=>input}",
      );
    }
    mkdirSync(join(root, ".forge"));
    json(root, ".forge/config.yaml", {
      schemaVersion: "forge.config/1",
      blocks: {
        provider: { source: { path: "./provider" } },
        consumer: {
          source: { path: "./consumer" },
          bind: { host: "provider" },
        },
      },
    });
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
    });
    try {
      const unavailable = assembly.catalog.unavailable();
      expect(
        unavailable.find((item) => item.name === "provider"),
      ).toBeUndefined();
      const consumerError = unavailable.find(
        (item) => item.name === "consumer",
      )?.error;
      expect(consumerError?.code).toBe("PROVIDER_MISSING");
      expect(consumerError?.message).toContain("consumer.host");
      expect(consumerError?.message).toContain("forge.tracker@1");
      expect(consumerError?.message).toContain("provider");
      expect(consumerError?.message).toContain("not supported yet");
      expect(
        await assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: "slot-probe",
          op: "consumer.read",
          input: "hello",
          caller: "human",
          context: {},
        }),
      ).toMatchObject({ ok: false });
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("assembly surfaces composition repair from Catalog", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-repair-"));
  const json = (folder: string, file: string, value: unknown): void =>
    writeFileSync(join(folder, file), JSON.stringify(value));
  try {
    const path = join(root, "sample");
    mkdirSync(path);
    json(path, "forge.block.json", {
      schemaVersion: "forge.block/1",
      id: "example.org/sample",
      version: "1.0.0",
      authorAbi: "forge.author/v1",
      profile: "trusted-action-sync/v1",
      entry: "entry.cjs",
      docs: "docs.json",
      operations: {
        "sample.read": {
          input: "value.json",
          output: "value.json",
          context: "stateless",
          timeoutMs: 1000,
          effects: [],
          idempotent: true,
          callers: ["human", "agent"],
          stability: "experimental",
        },
      },
    });
    writeFileSync(join(path, "value.json"), '{"type":"string"}');
    json(path, "docs.json", {
      operations: {
        "sample.read": { title: "Read", summary: "Read a value." },
      },
    });
    writeFileSync(
      join(path, "entry.cjs"),
      "module.exports={'sample.read':({input})=>input}",
    );
    mkdirSync(join(root, ".forge"));
    json(root, ".forge/config.yaml", {
      schemaVersion: "forge.config/1",
      blocks: {
        sample: {
          source: { path: "./sample" },
          rename: { missing: "other" },
        },
      },
    });
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
    });
    try {
      const error = assembly.catalog
        .unavailable()
        .find((item) => item.name === "sample")?.error;
      expect(error?.code).toBe("INPUT_INVALID");
      expect(error?.repair).toContain("sample");
    } finally {
      await assembly.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
