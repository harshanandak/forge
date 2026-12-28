import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SHARE_EFFECT } from "../../src/assembly/artifact-store-service.ts";
import { blockCapture } from "../../src/assembly/capture.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { captureBlock } from "../../src/core/catalog/index.ts";

const TRUST = "forge/core-trust";
const actor = { kind: "human", id: "fixture" } as const;

export function sharingProject(
  root: string,
  { namespace, project }: { namespace: string; project: string },
) {
  const folder = join(root, "one");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(folder);
  const identify = (id: string) =>
    writeFileSync(
      join(root, ".forge/project.json"),
      JSON.stringify({ schema: 1, id }),
    );
  const configure = (blocks: object) =>
    writeFileSync(join(root, ".forge/config.yaml"), JSON.stringify({ blocks }));
  const block = { source: { path: "./one" } };
  const write = (file: string, value: unknown) =>
    writeFileSync(join(folder, file), JSON.stringify(value));
  const change = (version: string) =>
    write("forge.block.json", {
      schemaVersion: "forge.block/1",
      id: namespace,
      version,
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "entry.cjs",
      docs: "docs.json",
      requires: [{ slot: "store", interface: "forge.artifact-store@1" }],
      operations: {
        "one.share": {
          input: "any.json",
          output: "any.json",
          context: "project",
          idempotent: true,
          callers: ["human", "agent"],
          stability: "experimental",
          timeoutMs: 10_000,
          effects: [SHARE_EFFECT],
        },
      },
    });
  write("docs.json", {
    operations: { "one.share": { title: "Share", summary: "Offer bytes." } },
  });
  write("any.json", { type: "object" });
  writeFileSync(join(folder, "entry.cjs"), "module.exports = {};");
  identify(project);
  configure({ one: block });
  change("1.0.0");
  const digest = () => captureBlock(folder, blockCapture).digest;
  return {
    root,
    block,
    identify,
    configure,
    change,
    digest,
    running: { root, block: { digest: digest(), shipped: false } },
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

export async function setGrant(
  deviceRoot: string,
  digest: string,
  record?: { admitted: boolean; effects: readonly string[] },
  times = 1,
) {
  const state = LocalState.deviceTrust(deviceRoot);
  try {
    const trust = (await state.open(true))!;
    for (let count = 0; count < times; count++) {
      const expectRevision = trust.get(TRUST, digest)?.revision ?? 0;
      if (record) trust.put(TRUST, digest, record, actor, { expectRevision });
      else trust.delete(TRUST, digest, actor, { expectRevision });
    }
  } finally {
    await state.close();
  }
}
export const sharingGrant = { admitted: true, effects: [SHARE_EFFECT] };
