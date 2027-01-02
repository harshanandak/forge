import { createHash, createPublicKey } from "node:crypto";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import {
  MAX_PROJECT_FILE_BYTES,
  openProjectFileBytes,
  type ProjectFileBytes,
} from "../adapters/fs/clone-files.ts";
import { DEFAULT_PARSE_LIMITS } from "../contract/untrusted.ts";
import { escapeDisplayText } from "../contract/display-text.ts";
import { classify } from "../core/classify/classify.ts";
import type { ServiceScope } from "../core/runtime/index.ts";
import { refuse } from "../core/trust/index.ts";
import { BlobError, type ArtifactStore } from "../ports/artifact-store.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";
import { privateArtifactStore } from "./artifact-folder.ts";
import {
  approvedSince,
  offerSource,
  type Owner as BlockProject,
  type RunningBlock,
} from "./artifact-transfer/approval.ts";
import {
  fetchFromDevice,
  type DeviceConnection,
} from "./artifact-transfer/connect.ts";
import type { FetchedArtifact } from "./artifact-transfer/fetch.ts";
import {
  createArtifactOffers,
  deviceKey,
  type ArtifactOffer,
  type ArtifactOffers,
  type BlockOffers,
} from "./artifact-transfer/offers.ts";
import { readMeshNodeConfig } from "./mesh-config.ts";
import { scanLong } from "./mirror-filter-repeats.ts";
import type { FilesService } from "./providers.ts";
import type { LocalState } from "./state.ts";

export const MAX_ARTIFACT_BYTES: number = MAX_PROJECT_FILE_BYTES;
export const SHARE_EFFECT = "external:share-artifacts-with-devices";
export const FETCH_EFFECT = "external:fetch-artifacts-from-devices";

export interface ArtifactLimits {
  readonly maxBytes: number;
}
export interface ArtifactReadLimits extends ArtifactLimits {
  readonly expectedDigest: string;
}
export interface StoredArtifact {
  readonly digest: string;
  readonly size: number;
  readonly created: boolean;
  readonly scanned: boolean;
  readonly personalData: boolean;
}
export type SharedArtifact = Pick<
  ArtifactOffer,
  "digest" | "key" | "size" | "devices"
>;
export interface ArtifactStoreService {
  viewHtml(
    id: string,
    key: string,
    expectedDigest: string,
    personalData: boolean,
  ): Promise<string>;
  putFile(
    key: string,
    path: string,
    limits: ArtifactLimits,
  ): Promise<StoredArtifact>;
  getFile(
    key: string,
    path: string,
    limits: ArtifactReadLimits,
  ): Promise<{ size: number }>;
  stat(key: string): Promise<{ size: number } | undefined>;
  delete(key: string): Promise<boolean>;
  offer(
    key: string,
    digest: string,
    devices: readonly string[],
  ): Promise<SharedArtifact>;
  withdraw(digest: string, device?: string): Promise<boolean>;
  offers(): Promise<readonly SharedArtifact[]>;
  fetch(
    digest: string,
    device: string,
    limits: ArtifactLimits,
  ): Promise<FetchedArtifact>;
}

export type DeviceRecords = Pick<LocalState, "acquire">;
interface Owner {
  readonly deviceRoot: string;
  readonly namespace: string;
  readonly project: string | undefined;
  readonly state: DeviceRecords;
  readonly running?: RunningBlock;
  readonly connect?: DeviceConnection | undefined;
  openFiles(): Promise<OwnedHandle<Pick<FilesService, "roots">>>;
}

export function blockArtifactStore(
  deviceRoot: string,
  { namespace, project }: BlockProject,
): ArtifactStore {
  const folder = createHash("sha256")
    .update(JSON.stringify([namespace, project]))
    .digest("hex");
  return privateArtifactStore(join(deviceRoot, `artifact-store-${folder}`));
}

export function deviceArtifactOffers(
  deviceRoot: string,
  state: DeviceRecords,
): ArtifactOffers {
  return createArtifactOffers(
    state,
    (owner) => blockArtifactStore(deviceRoot, owner),
    {
      deviceKeys: () =>
        new Map(
          readMeshNodeConfig(deviceRoot).peers.map((peer) => [
            peer.nodeId,
            deviceKey(createPublicKey(peer.publicKeyPem)),
          ]),
        ),
      approvedSince: (owner, from, signal) =>
        approvedSince(deviceRoot, SHARE_EFFECT, owner, from, signal),
    },
  );
}

const shared = ({ digest, key, size, devices }: ArtifactOffer) => ({
  digest,
  key,
  size,
  devices,
});

const capped = (limits: ArtifactLimits) =>
  Math.min(limits.maxBytes, MAX_ARTIFACT_BYTES);

function utf8Text(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function classified(text: string, action: string) {
  try {
    return classify(text);
  } catch {
    return refuse(
      "UNAVAILABLE",
      `This file could not be checked for secrets, so it was not ${action}`,
    );
  }
}

export async function refuseSecrets(
  bytes: Uint8Array,
  checkActive: () => void,
  action = "stored",
): Promise<{ scanned: boolean; personalData: boolean }> {
  const text = utf8Text(bytes);
  if (text === undefined) return { scanned: false, personalData: false };
  return scanText(text, checkActive, action);
}
async function scanText(text: string, checkActive: () => void, action: string) {
  let personalData = false;
  const windows: string[] = [];
  scanLong(text, (window) => windows.push(window));
  for (const window of windows) {
    checkActive();
    const { label, hasNonPiiFinding } = classified(window, action);
    if (label === "secret-denied") {
      if (hasNonPiiFinding)
        refuse(
          "SECRET_FOUND",
          `This file looks like it contains a secret, so it was not ${action}`,
        );
      personalData = true;
    }
    await turn();
  }
  checkActive();
  return { scanned: true, personalData };
}

function translate(error: unknown): never {
  if (!(error instanceof BlobError)) throw error;
  switch (error.code) {
    case "BLOB_MISSING":
      return refuse("NOT_FOUND", "Artifact bytes not found");
    case "BLOB_TOO_LARGE":
      return refuse("LIMIT_EXCEEDED", "Artifact is larger than its size limit");
    case "BLOB_DIGEST_MISMATCH":
      return refuse(
        "VERIFY_FAILED",
        "Artifact bytes do not match their digest",
      );
    default:
      return refuse("UNAVAILABLE", "The artifact store on this device failed");
  }
}

export function createArtifactStoreService(
  scope: ServiceScope,
  owner: Owner,
): ArtifactStoreService {
  const { deviceRoot, namespace, project } = owner;
  const checkActive = () => {
    if (scope.signal.aborted)
      refuse("SERVICE_EXPIRED", "Invocation was cancelled");
    if ((scope.deadlineNow ?? Date.now)() >= scope.deadline)
      refuse("INVOCATION_TIMEOUT", "Invocation deadline exceeded");
  };
  const allow = (effect: string): BlockProject => {
    checkActive();
    if (!scope.effects.includes(effect))
      refuse(
        "EFFECT_UNDECLARED",
        `This artifact store method requires ${effect}`,
      );
    if (!project)
      refuse("CONTEXT_MISSING", "The artifact store needs a Forge project");
    return { namespace, project };
  };
  const open = (access: "read" | "write") =>
    blockArtifactStore(deviceRoot, allow(`artifact-store:${access}`));
  const withOffers = async <T>(
    effect: string,
    use: (offers: BlockOffers) => Promise<T>,
    changed: () => boolean = () => false,
  ): Promise<T> => {
    const offers = deviceArtifactOffers(deviceRoot, owner.state);
    try {
      return await use(
        offers.forBlock(
          allow(effect),
          scope.signal,
          owner.running && offerSource(owner.running),
          checkActive,
        ),
      );
    } catch (error) {
      if (!changed()) checkActive();
      throw error;
    }
  };
  const withFiles = async <T>(
    use: (files: ProjectFileBytes) => T | Promise<T>,
  ): Promise<T> => {
    const lease = await owner.openFiles();
    try {
      const { project: root, git, common } = lease.value.roots;
      const files = openProjectFileBytes(
        {
          projectRoot: root,
          gitDirectory: git,
          commonDirectory: common,
          read: scope.effects.includes("files:read"),
          write: scope.effects.includes("files:write"),
          signal: scope.signal,
          get deadline() {
            return scope.deadline;
          },
          ...(scope.deadlineNow && { deadlineNow: scope.deadlineNow }),
        },
        [deviceRoot],
      );
      return await use(files);
    } catch (error) {
      checkActive();
      return translate(error);
    } finally {
      await lease.close();
    }
  };
  return {
    async putFile(key, path, limits) {
      const store = open("write");
      return await withFiles(async (files) => {
        const maxBytes = capped(limits);
        const bytes = files.read(path, maxBytes);
        if (!bytes) refuse("NOT_FOUND", "Project file not found");
        const checked = await refuseSecrets(bytes, checkActive);
        const expectedDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const { signal } = scope;
        const options = {
          expectedDigest,
          maxBytes,
          signal,
          beforePublish: checkActive,
        };
        return { ...(await store.put(key, bytes, options)), ...checked };
      });
    },
    async viewHtml(id, key, expectedDigest, personalData) {
      if (!scope.attended || scope.op !== "artifact.view")
        refuse("GRANT_REQUIRED", "Viewing requires a person at a terminal");
      const store = open("read");
      if (
        typeof expectedDigest !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(expectedDigest)
      )
        refuse("INPUT_INVALID", "Viewing requires a sha256 digest");
      const get = `Use forge artifact get ${id} <output>.`;
      const { body } = await store
        .get(key, {
          expectedDigest,
          maxBytes: 256 * 1024,
          signal: scope.signal,
        })
        .catch((error: unknown) => {
          if (error instanceof BlobError && error.code === "BLOB_TOO_LARGE")
            refuse(
              "LIMIT_EXCEEDED",
              `HTML is at least 262145 bytes. The limit is 262144 bytes. ${get}`,
            );
          return translate(error);
        });
      checkActive();
      const html = utf8Text(body);
      if (html === undefined)
        refuse("INPUT_INVALID", "Viewing requires UTF-8 text");
      const action = `shown. ${get}`;
      const raw = await refuseSecrets(body, checkActive, action);
      const { htmlText } = await import("../adapters/html-text/index.ts");
      checkActive();
      try {
        const { text, omitted, stylesIgnored, merged } = htmlText(html);
        const expanded = text.replaceAll("\t", "    ");
        const limit = DEFAULT_PARSE_LIMITS.maxStringLength;
        const bounded = (value: string) => {
          if (value.length > limit)
            refuse(
              "LIMIT_EXCEEDED",
              `Page text is ${value.length} characters. The limit is ${limit} characters. ${get}`,
            );
          return value;
        };
        const shown = await scanText(bounded(expanded), checkActive, action);
        personalData ||= raw.personalData || shown.personalData;
        const lines = ["Simplified HTML view"];
        if (personalData)
          lines.push("Notice: this artifact contains personal data.");
        if (stylesIgnored)
          lines.push(
            "Styles are ignored except for inline hiding rules. Hidden text may be shown.",
          );
        if (merged)
          lines.push("Some table cells are merged. Columns may not line up.");
        const position = lines.length;
        lines.push("", "Elements left out: " + omitted);
        if (omitted)
          lines.push(
            "Hidden elements and unsupported content such as scripts, styles, forms and images are skipped.",
          );
        checkActive();
        lines[position] =
          "| " + escapeDisplayText(expanded).replaceAll("\n", "\n| ");
        return bounded(lines.join("\n"));
      } catch (error) {
        if (error instanceof RangeError)
          refuse("LIMIT_EXCEEDED", "HTML exceeds the node or depth limit");
        throw error;
      }
    },
    async getFile(key, path, limits) {
      const store = open("read");
      const { expectedDigest } = limits;
      if (!/^sha256:[a-f0-9]{64}$/.test(expectedDigest))
        refuse("INPUT_INVALID", "An artifact copy needs its sha256 digest");
      return await withFiles(async (files) => {
        const { signal } = scope;
        const options = { expectedDigest, maxBytes: capped(limits), signal };
        const { size, body } = await store.get(key, options);
        files.create(path, body);
        return { size };
      });
    },
    async stat(key) {
      const found = await open("read").stat(key).catch(translate);
      return found && { size: found.size };
    },
    async delete(key) {
      const store = open("write");
      let started = false;
      const start = () => {
        if (!started) checkActive();
        started = true;
      };
      return await withOffers(
        "artifact-store:write",
        (offers) =>
          offers.whileHeld(async (withdrawKey) => {
            const withdrew = withdrawKey(key, start);
            const removed = await store.delete(key, start).then(
              (deleted) => ({ deleted }),
              (error: unknown) => ({ error }),
            );
            const withdrewLate = started && withdrawKey(key);
            if ("deleted" in removed) return removed.deleted;
            if (withdrew || withdrewLate)
              refuse(
                "UNAVAILABLE",
                "The artifact could not be deleted and may still be on this device. It is no longer offered to other devices. Offer it again to keep sharing it",
              );
            return translate(removed.error);
          }),
        () => started,
      );
    },
    async offer(key, digest, devices) {
      return await withOffers(SHARE_EFFECT, async (offers) => {
        return shared(await offers.offer(digest, key, devices));
      });
    },
    async withdraw(digest, device) {
      return await withOffers(SHARE_EFFECT, (offers) =>
        offers.withdraw(digest, device),
      );
    },
    async offers() {
      return await withOffers(SHARE_EFFECT, async (offers) =>
        (await offers.list()).map(shared),
      );
    },
    async fetch(digest, device, { maxBytes }) {
      const { connect } = owner;
      const asked = allow(FETCH_EFFECT);
      const store = open("write");
      if (!connect)
        refuse(
          "UNAVAILABLE",
          "Device connections are off on this device, so nothing was fetched",
        );
      return await fetchFromDevice(
        connect,
        device,
        {
          ...asked,
          digest,
          maxBytes,
          store: {
            put: (key, body, options) =>
              store.put(key, body, { ...options, beforePublish: checkActive }),
            delete: (key) => store.delete(key),
          },
          refuseSecrets,
        },
        scope.signal,
        checkActive,
        scope.onCleanup,
      );
    },
  };
}
