import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { meshFiles } from "../../src/assembly/mesh-file-access.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";

export function setupAccess(folder: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const root = join(folder, "owner");
  const { publicKey } = generateKeyPairSync("ed25519");
  const peer = { nodeId: "peer", role: "worker" as const, publicKey };
  const config = {
    v: 1,
    enabled: true,
    files: true,
    nodeId: "owner",
    role: "hub",
    peers: [
      {
        nodeId: "peer",
        role: "worker",
        publicKeyPem: publicKey
          .export({ type: "spki", format: "pem" })
          .toString(),
      },
    ],
  };
  writeMeshNodeConfig(root, config);
  const dir = join(folder, "work");
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, "data");
  const open = (copy = false) =>
    meshFiles(root, copy)(peer, new AbortController().signal);
  return { root, dir, path, config, open, peer };
}
