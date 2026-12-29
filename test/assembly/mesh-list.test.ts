import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  folderEntryKind,
  folderPage,
} from "../../src/adapters/fs/durable-io.ts";
import {
  readMeshTools,
  writeMeshTools,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import {
  answerList,
  gatherList,
  meshPath,
} from "../../src/assembly/mesh-list.ts";
import { devices } from "./mesh-devices.ts";
import { renderSkills } from "../../src/surface/skills.ts";
import { candidate } from "../surface/fixtures/catalog.ts";
import manifest from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import { selectMcpTools, type McpCandidate } from "../../src/contract/mcp.ts";

test("a permission error survives the listing exchange", async () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    writeMeshNodeConfig(root, { v: 1, files: true });
    const handle = answerList(root, () => {
      throw Object.assign(new Error(), { code: "EACCES" });
    });
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: generateKeyPairSync("ed25519").publicKey,
    };
    const result = await gatherList(
      { exchange: async (request, signal) => handle(request, peer, signal) },
      new AbortController().signal,
      "~",
    );
    expect(result).toEqual({ error: "Permission denied on that device." });
    const revoke = answerList(root, () => {
      writeMeshNodeConfig(root, { v: 1, files: false });
      return Promise.resolve({
        entries: [{ name: "private", kind: "file" as const }],
      });
    });
    expect(
      await gatherList(
        { exchange: async (request, signal) => revoke(request, peer, signal) },
        new AbortController().signal,
        "~",
      ),
    ).toEqual({ error: "File listing is turned off on that device." });
  } finally {
    fleet.remove();
  }
}, 15000);

test("mesh reads are CLI only and attended commands stay human only", () => {
  const entries = Object.entries(manifest.operations).map(([op, d]) => ({
    ...candidate(op, d as McpCandidate["declaration"]),
    builtin: true,
    blockId: manifest.id,
  }));
  const previous = entries.filter(
    (entry) => !entry.op.startsWith("mesh.tools-"),
  );
  expect(entries.length - previous.length).toBe(3);
  expect(JSON.stringify(selectMcpTools(entries))).toBe(
    JSON.stringify(selectMcpTools(previous)),
  );
  const text = renderSkills(entries)[0]!.text;
  const long = renderSkills(
    entries.filter((c) => c.op === "mesh.list"),
    "x".repeat(60),
  );
  expect(long.map((file) => file.text).join("")).not.toContain(
    "- MCP: `catalog_call`",
  );
  const [cli, human] = text.split("## Human only");
  expect(cli).toContain("`mesh.list`");
  expect(cli).toContain("CLI only");
  expect(human).toContain("mesh.files");
  expect(human).toContain("mesh.trust");
  expect(human).not.toContain("mesh.list`");
}, 5000);

test.if(process.platform !== "win32" && process.getuid?.() !== 0)(
  "one entry that cannot be read does not hide the rest of the folder",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "forge-list-"));
    try {
      writeFileSync(join(folder, "a"), "abc");
      expect((await folderPage(folder, "", 10)).entries).toEqual([
        {
          name: "a",
          kind: "file",
          size: 3,
          modifiedMs: expect.any(Number) as number,
        },
      ]);
      chmodSync(folder, 0o400);
      expect(await folderPage(folder, "", 10)).toEqual({
        entries: [{ name: "a", kind: "file" }],
      });
    } finally {
      chmodSync(folder, 0o700);
      rmSync(folder, { recursive: true, force: true });
    }
  },
  5000,
);

test("repeated separators after tilde stay relative to home", () => {
  expect(meshPath("~//etc")).toBe(join(homedir(), "etc"));
}, 5000);

test("lstat supplies an unknown directory entry kind", () => {
  const unknown = {
    isFile: () => false,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
  const file = { ...unknown, isFile: () => true };
  expect(folderEntryKind(unknown, file)).toBe("file");
  expect(folderEntryKind(file)).toBe("file");
}, 5000);

test.if(process.platform === "linux")(
  "invalid bytes stay distinct across pages alongside a literal escape",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "forge-list-"));
    const paths = [128, 129].map((byte) =>
      Buffer.concat([Buffer.from(join(folder, "file-")), Buffer.from([byte])]),
    );
    try {
      for (const path of paths) writeFileSync(path, "odd");
      writeFileSync(join(folder, "file-\\x80"), "real");
      const first = await folderPage(folder, "", 2);
      expect(first.cursor).toBe(
        "file-\\x80 [invalid UTF-8 / Forge cannot open]",
      );
      const next = await folderPage(folder, first.cursor!, 2);
      expect([...first.entries, ...next.entries]).toEqual([
        {
          name: "file-\\x80",
          kind: "file",
          size: 4,
          modifiedMs: expect.any(Number) as number,
        },
        { name: first.cursor!, kind: "other" },
        {
          name: "file-\\x81 [invalid UTF-8 / Forge cannot open]",
          kind: "other",
        },
      ]);
      expect(next.cursor).toBeUndefined();
    } finally {
      for (const path of paths) rmSync(path, { force: true });
      rmSync(folder, { recursive: true, force: true });
    }
  },
  5000,
);

test("tool settings record the supplied clock and fail closed on damage", () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    const server = { name: "desk", program: process.execPath, args: [] };
    writeMeshTools(root, server, true, () => 0);
    expect(readMeshTools(root)).toEqual({
      ...server,
      enabled: true,
      since: "1970-01-01T00:00:00.000Z",
    });
    writeFileSync(
      join(root, "mesh-tools.json"),
      JSON.stringify({ ...server, enabled: true, since: "invalid" }),
    );
    expect(readMeshTools(root)).toBeUndefined();
  } finally {
    fleet.remove();
  }
}, 5000);
