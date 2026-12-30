import {
  isCloudConnectionFailure,
  carriesToken,
} from "../adapters/http/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { digestValue } from "../core/config/pointer.ts";
import type { InvocationRequest, Warning } from "../generated/types.ts";
import type { CloudHttp, HomeCapabilities } from "../ports/cloud-http.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { DeviceCredential } from "./cloud-profile.ts";
import { openCommandOutbox } from "./command-outbox.ts";

export function enabled(files: DeviceFiles, warnings?: Warning[]): boolean {
  try {
    const settings: unknown = JSON.parse(files.read("settings.json") ?? "{}");
    if (settings && typeof settings === "object" && !Array.isArray(settings)) {
      if (!("offlineEdits" in settings) || settings.offlineEdits === "off")
        return false;
      if (settings.offlineEdits === "on") return true;
    }
    throw new Error();
  } catch (error) {
    const reason =
      error instanceof ForgeFailure
        ? error.error.message
        : "The cloud/settings.json file is invalid.";
    warnings?.push({
      code: "UNAVAILABLE",
      message: "Offline saving is off. " + reason,
    });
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
    let epoch: unknown;
    try {
      epoch = JSON.parse(files.read(name) ?? "null");
    } catch {
      return;
    }
    if (typeof epoch === "string" && /^sha256:[a-f0-9]{64}$/.test(epoch))
      return { epoch };
  }
}

class ChangedSignIn extends ForgeFailure {}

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
  requestId: string;
  recovered: boolean;
  clear(): Promise<void>;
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
    const key = digestValue([request.input, actor, context.session]);
    const old = box
      .list(http)
      .find(
        (e) =>
          e.op === "issue.comment" &&
          e.state !== "sent" &&
          digestValue([e.input, e.actor, e.session]) === key,
      );
    if (old && old.tokenId !== credential.id)
      throw new ChangedSignIn({
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        message: `Your sign-in changed. Check Home for ${old.ref}, then send or discard it with \`forge remote edits\`.`,
      });
    if (old && (old.epoch !== epoch || old.state === "blocked"))
      throw unavailable;
    const requestId = old?.requestId ?? request.requestId;
    let queued = old?.ref;
    queued ??= box.enqueue(
      {
        origin,
        project,
        epoch,
        tokenId: credential.id,
        requestId,
        savedAt: now,
        op: "issue.comment",
        input: request.input,
        ...context,
      },
      (_, input) => validate(input),
    );
    const ref = queued;
    function saved(state: "waiting" | "attempting") {
      return new SavedComment({
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        observed: { ref, state },
        message: `Saved on this device as ${ref}. ${state === "attempting" ? "It may have arrived. " : ""}Run \`forge remote edits --send\` when Home is reachable.`,
      });
    }
    const attempting = old?.state === "attempting";
    if (!home) throw saved(attempting ? "attempting" : "waiting");
    const deadline = attempting
      ? old.replayDeadline
      : Math.min(home.now + 86400000, home.expiresAt);
    try {
      if (!attempting) box.attempt(ref, home.now, deadline);
    } catch {
      throw saved("waiting");
    }
    const held = lock;
    return {
      context,
      guard: { epoch, deadline },
      requestId,
      recovered: !!old,
      async clear() {
        const current = await openCommandOutbox(root);
        try {
          const held = await current.lock();
          try {
            const entry = current.get(ref);
            if (entry?.requestId === requestId && entry.state === "attempting")
              current.discard(ref);
          } finally {
            held.release();
          }
        } finally {
          await current.close();
        }
      },
      finish(unknown: boolean) {
        if (unknown || attempting) throw saved("attempting");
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
    if (error instanceof SavedComment || error instanceof ChangedSignIn)
      throw error;
    throw unavailable;
  }
}
