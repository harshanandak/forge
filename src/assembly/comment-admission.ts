import { setTimeout as delay } from "node:timers/promises";
import { isIntentRequest } from "../contract/retry-key.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { digestValue } from "../core/config/pointer.ts";
import type { InvocationRequest } from "../generated/types.ts";
import type { CloudHttp, HomeCapabilities } from "../ports/cloud-http.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { DeviceCredential } from "./cloud-profile.ts";
import type { CommandOutbox } from "./command-outbox.ts";
import { sendable, uncertainCreation } from "./command-wake.ts";

export { offlineViews as enabled } from "./cloud-profile.ts";

export async function destination(
  files: DeviceFiles,
  http: CloudHttp,
  credential: DeviceCredential,
  signal: AbortSignal,
): Promise<{ epoch: string; home?: HomeCapabilities } | undefined> {
  const { isCloudConnectionFailure, carriesToken } =
    await import("../adapters/http/index.ts");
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
      answer.kind === "refused" &&
      ["UNAVAILABLE", "RATE_LIMITED", "INTERNAL"].includes(answer.code)
    )
      return;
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

class Reconcile extends ForgeFailure {
  constructor(ref?: string) {
    super({
      code: "UNAVAILABLE",
      retry: "reconcile_first",
      message: ref
        ? `${ref} is still saved. Check Home for ${ref}, then send or discard it with \`forge remote edits\`.`
        : "Nothing was saved or sent. Cannot read the saved edits. Check Home and review `forge remote edits` before trying again.",
    });
  }
}

export async function unresolved(
  root: string,
  http: Pick<CloudHttp, "origin" | "project">,
  request: InvocationRequest,
  reuse?: { tokenId: string; epoch: string; device: string } | null,
  locked?: CommandOutbox,
  cursor?: { last?: number; matched?: boolean },
): Promise<ReturnType<CommandOutbox["list"]>[number] | undefined> {
  if (isIntentRequest(request.requestId)) return;
  const before = cursor?.last;
  let entries;
  try {
    entries = locked
      ? locked.list(http)
      : await (
          await import("./command-outbox.ts")
        ).inspectCommands(root, cursor);
  } catch {
    throw new Reconcile();
  }
  const { actor, session } = request.context;
  const key = digestValue([request.input, actor]);
  const old = entries.find(
    (e) =>
      e.origin === http.origin &&
      e.project === http.project &&
      e.op === request.op &&
      (!session || e.session.id === session.id) &&
      digestValue([e.input, e.actor]) === key,
  );
  if (cursor && old) cursor.matched = true;
  if (old?.state === "sent")
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      retry: "reconcile_first",
      message: `${old.ref} was already delivered. For another copy, include a new intent_id with the original fields in --input JSON.`,
    });
  if (
    reuse !== null &&
    old &&
    (!reuse ||
      old.tokenId !== reuse.tokenId ||
      old.epoch !== reuse.epoch ||
      old.state === "blocked" ||
      digestValue(old.session) !==
        digestValue({ ...session, device: reuse.device }))
  )
    throw new Reconcile(old.ref);
  if (
    before !== undefined &&
    cursor?.last !== undefined &&
    cursor.last - before >
      entries.filter((e) => Number(e.ref.slice(1)) > before).length
  ) {
    cursor.matched = true;
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      retry: "never",
      message:
        "Another command saved an edit meanwhile. Nothing was sent. Repeat this command.",
    });
  }
  return old;
}

export class SavedEdit extends ForgeFailure {
  readonly paused: boolean;
  constructor(error: ForgeFailure["error"], paused: boolean) {
    super(error);
    this.paused = paused;
  }
  automatic(): ForgeFailure["error"] {
    if (this.paused) return this.error;
    return {
      ...this.error,
      message: this.error.message.replace(
        "Run `forge remote edits --send`",
        "Forge will send it",
      ),
    };
  }
}

type Entry = ReturnType<CommandOutbox["list"]>[number];

type Edit = {
  context: InvocationRequest["context"];
  guard: { epoch: string; deadline: number };
  requestId: string;
  recovered: boolean;
  clear(): Promise<void>;
  finish(unknown: boolean, error?: unknown): void;
  close(): Promise<void>;
};

export async function admitEdit(
  ...args: Parameters<typeof reserveEdit>
): Promise<Edit> {
  const edit = await reserveEdit(...args);
  if (!edit) throw new Reconcile();
  return edit;
}

export async function reserveEdit(
  root: string,
  target: { epoch: string; home?: HomeCapabilities } | undefined,
  http: Pick<CloudHttp, "origin" | "project">,
  credential: Pick<DeviceCredential, "id" | "device">,
  request: InvocationRequest,
  now: number,
  signal: AbortSignal,
  validate: (input: unknown) => boolean,
  seen?: Entry,
  reserve?: (enqueue: () => void) => Promise<boolean>,
): Promise<Edit | undefined> {
  const { actor, session } = request.context;
  const { origin, project } = http;

  const unavailable = new ForgeFailure({
    code: "UNAVAILABLE",
    retry: "never",
    message:
      "Nothing was saved or sent. Review waiting edits with `forge remote edits`.",
  });
  const { openCommandOutbox } = await import("./command-outbox.ts");
  const box = await openCommandOutbox(root).catch(() => {
    throw new Reconcile();
  });
  let lock;
  try {
    const until = performance.now() + 6000;
    while (!lock && performance.now() < until)
      lock = await box.lock().catch((error: unknown) => {
        if (!/locked|busy/i.test(String(error))) throw error;
        return delay(100, undefined, { signal });
      });
    lock ??= await box.lock().catch((error: unknown) => {
      if (error instanceof Error && /locked|busy/i.test(error.message))
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          retry: "never",
          message:
            "Another command is running. Nothing was saved or sent. Repeat this command when it finishes.",
        });
      throw error;
    });
    const snapshot = (row: Entry | undefined) => {
      if (!row) return null;
      const { notified: _notice, ...entry } = row;
      return digestValue(entry);
    };
    if (seen && snapshot(box.get(seen.ref)) !== snapshot(seen))
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        message: `${seen.ref} was probably delivered. Check \`${request.op === "issue.create" ? "forge issue list" : "forge issue comments --id <id>"}\` and \`forge remote edits\` before repeating.`,
      });
    if (
      !actor ||
      !session ||
      (request.op !== "issue.comment" && request.op !== "issue.create")
    )
      throw unavailable;
    const context = {
      actor,
      session: { ...session, device: credential.device },
    };
    const old = await unresolved(
      root,
      http,
      request,
      target
        ? {
            tokenId: credential.id,
            epoch: target.epoch,
            device: credential.device,
          }
        : undefined,
      box,
    );
    if (signal.aborted && old) throw new Reconcile(old.ref);
    signal.throwIfAborted();
    const requestId = old?.requestId ?? request.requestId;
    let queued = old?.ref;
    const op = request.op;
    const enqueue = () => {
      if (!target) throw unavailable;
      const { epoch } = target;
      queued ??= box.enqueue(
        {
          origin,
          project,
          epoch,
          tokenId: credential.id,
          requestId,
          savedAt: now,
          op,
          input: request.input,
          ...context,
        },
        (_, input) => validate(input),
      );
    };
    const tryEnqueue = () => {
      try {
        enqueue();
      } catch {
        queued = undefined;
      }
    };
    if (!old && reserve && (await reserve(tryEnqueue))) {
      if (queued) throw new Reconcile(queued);
      lock.release();
      await box.close();
      return;
    }
    if (!target) throw unavailable;
    const { epoch, home } = target;
    if (!reserve && !queued) enqueue();
    if (!queued) throw unavailable;
    const ref = queued;
    const queue = box.list(http).filter(sendable);
    const pausedAhead = queue
      .slice(
        0,
        queue.findIndex((entry) => entry.ref === ref),
      )
      .some(uncertainCreation);
    function saved(state: "waiting" | "attempting") {
      return new SavedEdit(
        {
          code: "UNAVAILABLE",
          retry: "reconcile_first",
          observed: { ref, state },
          message: `Saved on this device as ${ref}. ${state === "attempting" ? "It may have arrived. " : ""}Run \`forge remote edits --send\` when Home is reachable.`,
        },
        pausedAhead || uncertainCreation({ op, state }),
      );
    }
    const attempting = old?.state === "attempting";
    if (!home || queue[0]?.ref !== ref)
      throw saved(attempting ? "attempting" : "waiting");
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
      finish(unknown: boolean, error?: unknown) {
        if (unknown) throw saved("attempting");
        let status = "is still saved";
        try {
          if (!old) return box.discard(ref);
          const code = error instanceof ForgeFailure ? error.error.code : "";
          if (
            code !== "RATE_LIMITED" &&
            !(code.startsWith("AUTH_") && code !== "AUTH_FORBIDDEN")
          )
            box.block(ref, "Home refused the command", attempting);
        } catch {
          status = "could not be updated and may still be saved";
        }
        const failure =
          error instanceof ForgeFailure
            ? error.error
            : {
                code: "UNAVAILABLE" as const,
                message: "The command failed.",
              };
        throw new ForgeFailure({
          ...failure,
          retry: "reconcile_first",
          message: `${failure.message} ${ref} ${status}. Check Home and run \`forge remote edits\` before repeating.`,
        });
      },
      async close() {
        held.release();
        await box.close();
      },
    };
  } catch (error) {
    lock?.release();
    await box.close();
    if (error instanceof ForgeFailure) throw error;
    throw unavailable;
  }
}
