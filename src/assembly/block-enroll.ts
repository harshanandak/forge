import { isDeviceFolder } from "../core/catalog/device-folder.ts";
import type { CapturedBlock } from "../core/catalog/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { refuse } from "../core/trust/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { Actor, StateRecord } from "../generated/types.ts";
import {
  validateBlockId,
  validateSharedStateRecord,
} from "../generated/validators.ts";
const ENROLLMENTS = "forge/core-enrollments";
const VERSION = "forge.state-enrollment/1";
const UNBUILT =
  "end-to-end encryption of shared records is not built, and Forge will not share them unencrypted";

type Binding = Readonly<Record<"project" | "namespace" | "blockId", string>>;
export type StateEnrollment = Binding &
  Readonly<Record<"schemaVersion" | "approvedAt", string>>;

function interfaceReason(name: string): string {
  if (isDeviceFolder(name))
    return "it can read a folder on this device, which is never shared";
  if (name.startsWith("forge.state@2"))
    return "its asynchronous state calls are not supported here yet";
  if (name.startsWith("forge.project-state@"))
    return "it can read other projects on this device";
  return "only the block's own state is allowed";
}

export function requireSimpleStateBlock({ manifest }: CapturedBlock): void {
  const no = (reason: string): never =>
    refuse(
      "INPUT_INVALID",
      `Block ${manifest.id} cannot have its storage approved: ${reason}.`,
    );
  const requires = (manifest.requires ?? []).map((slot) => slot.interface);
  const folder = requires.find(isDeviceFolder);
  if (folder !== undefined)
    no(`it requires ${folder}; ${interfaceReason(folder)}`);
  const state = manifest.distribution?.state;
  if (state?.scope !== "project")
    return no("it does not declare distribution.state with scope project");
  if (state.containsSecrets) no(`it says its state holds secrets; ${UNBUILT}`);
  if (state.protection !== "standard") no(`it asks for e2ee; ${UNBUILT}`);
  for (const name of requires)
    if (name !== "forge.state@1")
      no(`it requires ${name}; ${interfaceReason(name)}`);
  for (const [op, { context, effects }] of Object.entries(
    manifest.operations,
  )) {
    if (context !== "project" && context !== "leased")
      no(`${op} uses context ${context}, not project state`);
    const own = ["read", "write"].map((verb) => `${op.split(".")[0]}:${verb}`);
    const outside = effects.find((effect) => !own.includes(effect));
    if (outside !== undefined)
      no(`${op} declares ${outside}, an effect beyond the block's own state`);
  }
}

const count = (value: number, noun: string) =>
  `${value} ${noun}${value === 1 ? "" : "s"}`;

export function measureStorage(
  records: readonly StateRecord[],
  limit = 65_536,
): { readonly summary: string; readonly over: boolean } {
  let bytes = 0;
  for (const { namespace, key, revision, value } of records) {
    const body = JSON.stringify(value);
    const schemaVersion = "forge.shared-record/1";
    const record = { schemaVersion, namespace, key, revision, body };
    if (!validateSharedStateRecord(record).ok)
      refuse("INTERNAL", "A stored record does not fit the shared shape");
    bytes += Buffer.byteLength(body, "utf8");
  }
  const over = bytes > limit;
  const size = `${count(records.length, "record")} and ${count(bytes, "inline byte")}`;
  const position = over ? `${count(bytes - limit, "byte")} over` : "within";
  return {
    summary: `${size}, ${position} the limit of ${count(limit, "byte")}`,
    over,
  };
}

const keyOf = (project: string, namespace: string) => `${project}:${namespace}`;

export function readEnrollment(
  owner: StateOwner | undefined,
  project: string,
  namespace: string,
): StateEnrollment | undefined {
  const stored = owner?.get(ENROLLMENTS, keyOf(project, namespace))?.value as
    Partial<StateEnrollment> | undefined;
  return stored?.schemaVersion === VERSION &&
    stored.project === project &&
    stored.namespace === namespace &&
    typeof stored.blockId === "string" &&
    typeof stored.approvedAt === "string"
    ? (stored as StateEnrollment)
    : undefined;
}

export function saveEnrollment(
  owner: StateOwner,
  binding: Binding,
  actor: Actor,
): StateEnrollment {
  const approvedAt = new Date().toISOString();
  const enrollment = { schemaVersion: VERSION, ...binding, approvedAt };
  const key = keyOf(binding.project, binding.namespace);
  owner.put(ENROLLMENTS, key, enrollment, actor, {
    expectRevision: owner.get(ENROLLMENTS, key)?.revision ?? 0,
  });
  return enrollment;
}

export async function approvedStorage(
  owner: StateOwner | undefined,
  readProject: () => Promise<string | undefined>,
): Promise<(namespace: string) => boolean> {
  if (!owner?.count(ENROLLMENTS, "")) return () => false;
  const project = await readProject().catch((error: unknown) => {
    if (error instanceof ForgeFailure) return undefined;
    throw error;
  });
  return (namespace) =>
    project !== undefined &&
    readEnrollment(owner, project, namespace) !== undefined;
}

export async function withdrawEnrollment(
  reader: StateOwner | undefined,
  project: string | undefined,
  id: string,
  actor: Actor,
  writable: () => Promise<StateOwner>,
): Promise<boolean> {
  if (!validateBlockId(id).ok)
    refuse("INPUT_INVALID", "Name the exact block id");
  if (!project || !reader) return false;
  const key = keyOf(project, id);
  if (!reader.get(ENROLLMENTS, key)) return false;
  const owner = await writable();
  const stored = owner.get(ENROLLMENTS, key);
  if (!stored) return false;
  const version = (stored.value as Partial<StateEnrollment> | null)
    ?.schemaVersion;
  if (
    typeof version === "string" &&
    /^forge\.state-enrollment\/\d+$/.test(version) &&
    version !== VERSION
  )
    refuse(
      "INPUT_INVALID",
      "Unsupported storage approval version. Update Forge before withdrawing it.",
    );
  owner.delete(ENROLLMENTS, key, actor, { expectRevision: stored.revision });
  return true;
}
