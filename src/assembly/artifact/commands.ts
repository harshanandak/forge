import { isUtf8 } from "node:buffer";
import { basename, join, resolve } from "node:path";
import { folderArtifactStore } from "../../adapters/fs/artifact-fs/index.ts";
import { readFileChunks } from "../../adapters/fs/index.ts";
import {
  artifactRecords,
  MAX_ARTIFACT_BYTES,
  type ArtifactRow,
} from "../../blocks/artifact/store.ts";
import { CLASSIFICATIONS } from "../../blocks/check/receipt-statement/rules.ts";
import { bindContext } from "../../contract/context.ts";
import { escapeDisplayText } from "../../contract/display-text.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { validateWithSchema } from "../../contract/schema.ts";
import { classify } from "../../core/classify/classify.ts";
import { refuse } from "../../core/trust/index.ts";
import type { Warning } from "../../generated/types.ts";
import { BlobError } from "../../ports/artifact-store.ts";
import { cloudBinding } from "../cloud-binding.ts";
import type { ForegroundHandler } from "../first-party.ts";
import { scanLong } from "../mirror-filter-repeats.ts";
import { readProjectManifest } from "../project-manifest.ts";
import { LocalState } from "../state.ts";

interface Call {
  readonly args: Readonly<Record<string, string>>;
  readonly records: <T>(
    use: (records: ReturnType<typeof artifactRecords>) => Promise<T>,
  ) => Promise<T>;
}

const handler =
  (execute: (call: Call) => Promise<object>): ForegroundHandler =>
  async ({ op, input, context, dryRun }, target, paths, signal) => {
    const { root, stateRoot, manifestRoot, deviceRoot, noteUpgrade } = paths;
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (
      bound.context.variant !== "project" ||
      bound.context.project.id !== root
    )
      refuse("INPUT_CONFLICT", "Artifact context belongs to another project.");
    if (dryRun) refuse("UNAVAILABLE", "Artifacts have no dry run.");
    if (validateWithSchema(target.inputSchema, input, "redacted").length > 0)
      refuse("INPUT_INVALID", "Invalid artifact arguments.");
    if (process.platform === "win32")
      refuse("UNAVAILABLE", "Artifacts are not supported on Windows yet.");
    if (cloudBinding(root, undefined, undefined, stateRoot).kind === "bound")
      refuse(
        "UNAVAILABLE",
        "This project is connected to Forge cloud. Artifacts stay on one device, so they work only in a local project.",
      );
    const project = readProjectManifest(manifestRoot)?.id;
    if (!project) refuse("CONTEXT_MISSING", "Initialize the Forge project.");
    const { actor } = bound.context;
    const warnings: Warning[] = [];
    const records: Call["records"] = async (use) => {
      const state = await LocalState.deviceRecords(
        deviceRoot,
        true,
        noteUpgrade,
      ).acquire(true, signal);
      try {
        const store = folderArtifactStore(join(deviceRoot, "artifacts"));
        const scope = { project, actor, signal };
        return await use(artifactRecords(state.value!, store, scope));
      } catch (error) {
        if (!(error instanceof BlobError)) throw error;
        if (/MISMATCH|TOO_LARGE/.test(error.code))
          refuse("VERIFY_FAILED", "The stored bytes do not match the record.");
        refuse(
          "UNAVAILABLE",
          "Forge could not use its private artifact folder on this device.",
        );
      } finally {
        await state.close().catch(() =>
          warnings.push({
            code: "ARTIFACT_STATE_CLOSE_FAILED",
            message: "Could not close the artifact records.",
          }),
        );
      }
    };
    const args = input as Record<string, string>;
    const result = await execute({ args, records });
    return { ok: true, op, status: "OK", result, warnings };
  };

const view = ({ id, descriptor, classification, createdAt }: ArtifactRow) => {
  const { annotations, ...file } = descriptor;
  const name = escapeDisplayText(annotations?.name ?? "", "fragment");
  return { id, name, ...file, classification, createdAt };
};

async function readInput(file: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of readFileChunks(file)) {
      size += chunk.length;
      if (size > MAX_ARTIFACT_BYTES) break;
      parts.push(chunk);
    }
  } catch {
    refuse("INPUT_INVALID", "Could not read the file to store.");
  }
  if (size > MAX_ARTIFACT_BYTES)
    refuse("LIMIT_EXCEEDED", "An artifact can be at most 32 MiB.");
  return Buffer.concat(parts);
}

function refuseSecrets(text: string): void {
  scanLong(text, (chunk) => {
    const { label, findings } = classify(chunk);
    if (label === "secret-denied")
      refuse(
        "SECRET_DENIED",
        `The file looks like it holds private data (${findings[0]?.rule}). Nothing was stored.`,
      );
  });
}

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  [
    "artifact.put",
    handler(async ({ args, records }) => {
      const classification = CLASSIFICATIONS.find(
        (known) => known === (args.classification ?? "internal"),
      );
      if (!classification)
        refuse("INPUT_INVALID", "Use public, team or internal.");
      if (classification === "secret-denied")
        refuse("SECRET_DENIED", "Forge does not store secret-denied files.");
      const file = resolve(args.file!);
      const bytes = await readInput(file);
      const name = basename(file).toWellFormed();
      const isText = isUtf8(bytes) && !bytes.includes(0);
      refuseSecrets(isText ? `${name}\n${bytes.toString()}` : name);
      const about = {
        name,
        mediaType: isText ? "text/plain" : "application/octet-stream",
        classification,
      };
      const { row, created } = await records((store) =>
        store.put(bytes, about),
      );
      const secretScan = isText ? "passed" : "not scanned: binary content";
      return { ...view(row), created, secretScan };
    }),
  ],
]);
