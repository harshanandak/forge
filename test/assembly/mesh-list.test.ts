import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  folderEntryKind,
  folderPage,
} from "../../src/adapters/fs/durable-io.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import {
  answerList,
  gatherList,
  meshPath,
} from "../../src/assembly/mesh-list.ts";
import { devices } from "./mesh-devices.ts";
import { renderSkills } from "../../src/surface/skills.ts";
import { candidate } from "../surface/fixtures/catalog.ts";
import manifest from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import type { McpCandidate } from "../../src/contract/mcp.ts";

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
  const text = renderSkills(entries)[0]!.text;
  const [cli, human] = text.split("## Human only");
  expect(cli).toContain("`mesh.list`");
  expect(cli).toContain("CLI only");
  expect(cli).toContain("`mesh.get`");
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
