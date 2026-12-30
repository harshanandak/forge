import {
  isCloudConnectionFailure,
  carriesToken,
} from "../adapters/http/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { digestValue } from "../core/config/pointer.ts";
import type { InvocationRequest } from "../generated/types.ts";
import type { CloudHttp, HomeCapabilities } from "../ports/cloud-http.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { DeviceCredential } from "./cloud-profile.ts";
import { openCommandOutbox } from "./command-outbox.ts";

export function enabled(files: DeviceFiles): boolean {
  try {
    return (
      (
        JSON.parse(files.read("settings.json") ?? "{}") as {
          offlineEdits?: string;
        }
      )?.offlineEdits === "on"
    );
  } catch {
    return false;
  }
}

export async function destination(
  files: DeviceFiles,
  http: CloudHttp,
  credential: DeviceCredential,
  signal: AbortSignal,
): Promise<{ epoch: string; home?: HomeCapabilities } | undefined> {
  const name =
    "guard-" +
    digestValue([http.origin, http.project, credential.id])
      .slice(7)
      .replace(/\d/g, (d) => String.fromCharCode(103 + Number(d))) +
    ".json";
  const timeout = AbortSignal.timeout(3000);
  try {
    const answer = await http.capabilities(
      credential.token,
      AbortSignal.any([signal, timeout]),
    );
    if (
      answer.kind !== "supported" ||
      carriesToken(answer.value, credential.token)
    ) {
      files.remove(name);
      return;
    }
    files.write(name, JSON.stringify(answer.value.epoch));
    return { epoch: answer.value.epoch, home: answer.value };
  } catch (error) {
    if (
      signal.aborted ||
      (!timeout.aborted && !isCloudConnectionFailure(error))
    )
      return;
    const epoch: unknown = JSON.parse(files.read(name) ?? "null");
    if (typeof epoch === "string" && /^sha256:[a-f0-9]{64}$/.test(epoch))
      return { epoch };
  }
}

export class SavedComment extends ForgeFailure {}

export async function admitComment(
  root: string,
  target: { epoch: string; home?: HomeCapabilities },
  http: Pick<CloudHttp, "origin" | "project">,
  credential: Pick<DeviceCredential, "id" | "device">,
  request: InvocationRequest,
  now: number,
  signal: AbortSignal,
  validate: (input: unknown) => boolean,
): Promise<{
  context: InvocationRequest["context"];
  guard: { epoch: string; deadline: number };
  finish(unknown: boolean): void;
  close(): Promise<void>;
}> {
  const { actor, session } = request.context;
  const { origin, project } = http;
  const { epoch, home } = target;
  const unavailable = new ForgeFailure({
    code: "UNAVAILABLE",
    retry: "never",
    message:
      "Nothing was saved or sent. Review waiting edits with `forge remote edits`.",
  });
  const box = await openCommandOutbox(root).catch(() => {
    throw unavailable;
  });
  let lock;
  try {
    lock = await box.lock();
    signal.throwIfAborted();
    if (!actor || !session) throw unavailable;
    const context = {
      actor,
      session: { ...session, device: credential.device },
    };
    const ref = box.enqueue(
      {
        origin,
        project,
        epoch,
        tokenId: credential.id,
        requestId: request.requestId,
        savedAt: now,
        op: "issue.comment",
        input: request.input,
        ...context,
      },
      (_, input) => validate(input),
    );
    function saved(state: "waiting" | "attempting") {
      return new SavedComment({
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        observed: { ref, state },
        message: `Saved on this device as ${ref}. ${state === "attempting" ? "It may have arrived. " : ""}Run \`forge remote edits --send\` when Home is reachable.`,
      });
    }
    if (!home) throw saved("waiting");
    const deadline = Math.min(home.now + 86400000, home.expiresAt);
    try {
      box.attempt(ref, home.now, deadline);
    } catch {
      throw saved("waiting");
    }
    const held = lock;
    return {
      context,
      guard: { epoch, deadline },
      finish(unknown: boolean) {
        if (unknown) throw saved("attempting");
        box.discard(ref);
      },
      async close() {
        held.release();
        await box.close();
      },
    };
  } catch (error) {
    lock?.release();
    await box.close();
    if (error instanceof SavedComment) throw error;
    throw unavailable;
  }
}
