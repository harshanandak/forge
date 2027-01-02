import { onAbort } from "../contract/abort.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { resolveCredential } from "./cloud-credential.ts";
import { createStoredEditClient } from "./cloud-state-client.ts";
import { sendable, uncertainCreation } from "./command-wake.ts";
import type { CredentialStore } from "./cloud-profile.ts";
import type { CommandOutbox } from "./command-outbox.ts";

type Entry = ReturnType<CommandOutbox["list"]>[number];
type Options = Parameters<typeof createStoredEditClient>[0] & {
  credentials: Pick<CredentialStore, "renewalMayRecover">;
  background?: boolean;
  enabled?: () => boolean;
  saved?: (
    id: string,
    signal?: AbortSignal,
  ) => boolean | Promise<boolean | "defer">;
  box: CommandOutbox;
  validate: (
    op: Entry["op"],
    side: "input" | "output",
    value: unknown,
  ) => boolean;
};
type State =
  | "complete"
  | "waiting_for_sign_in"
  | "busy"
  | "unsupported"
  | "unavailable"
  | "sign_in_ended"
  | "epoch_changed"
  | "unknown"
  | "not_reached"
  | "storage_error"
  | "cancelled"
  | "limit";
type Row = { ref: Entry["ref"]; state: Entry["state"]; permanentId?: string };
type Report = {
  paused?: boolean;
  waiting?: Entry["ref"];
  state: State;
  sent: number;
  blocked: number;
  entries: Row[];
};
const batch = 25;
const windowMs = 86400000;

export async function drainCommands(options: Options): Promise<Report> {
  const { box, key, credentials, now, validate } = options;
  const entries: Row[] = [];
  let offExpired = () => {};
  function finish(state: State): Report {
    offExpired();
    return {
      state,
      sent: entries.filter((e) => e.state === "sent").length,
      blocked: entries.filter((e) => e.state === "blocked").length,
      entries,
    };
  }
  const timeout = AbortSignal.timeout(options.background ? 5000 : 15000);
  const signal = options.signal
    ? AbortSignal.any([timeout, options.signal])
    : timeout;
  const stop = (): State => (timeout.aborted ? "limit" : "cancelled");
  const expired = new Promise<undefined>((resolve) => {
    offExpired = onAbort(signal, () => resolve(undefined));
  });
  type Credential = Awaited<ReturnType<typeof resolveCredential>>;
  let refused: Credential | undefined;
  let invalid = false;
  const refusedCredential = (value: Credential, code: string) => {
    invalid = code === "AUTH_INVALID";
    refused = value;
  };
  async function ended(): Promise<Report> {
    if (!refused) return finish("sign_in_ended");
    if (invalid && credentials.renewalMayRecover) {
      const recoverable = await Promise.race([
        expired,
        credentials
          .renewalMayRecover(key, refused.id, options.http, signal)
          .catch(() => true),
      ]);
      if (signal.aborted) return finish(stop());
      if (recoverable) return finish("unavailable");
    }
    const current = await Promise.race([
      expired,
      resolveCredential(credentials, key, now()).catch(() => undefined),
    ]);
    if (signal.aborted) return finish(stop());
    if (!current) return finish("unavailable");
    if (current.id === refused.id && current.token !== refused.token)
      return finish("unavailable");
    if (
      current.id === refused.id &&
      current.device === refused.device &&
      current.token === refused.token
    ) {
      for (const { ref, state, tokenId } of box.list(key)) {
        if (tokenId !== refused.id || !sendable({ state })) continue;
        if (signal.aborted) return finish(stop());
        if (options.background && options.enabled?.() === false)
          return finish("cancelled");
        const row = entries.find((entry) => entry.ref === ref);
        if (!row && entries.length >= batch) return finish("limit");
        box.block(
          ref,
          "Sign-in ended, check before sending again",
          state === "attempting",
        );
        if (row) row.state = "blocked";
        else entries.push({ ref, state: "blocked" });
      }
    }
    return finish("sign_in_ended");
  }
  const lock = await box
    .lock()
    .catch((error: unknown) =>
      error instanceof Error && /busy|locked/i.test(error.message)
        ? ("busy" as const)
        : undefined,
    );
  if (lock === "busy") return finish("busy");
  if (!lock) return finish("storage_error");
  try {
    if (signal.aborted) return finish(stop());
    const probe = await Promise.race([
      createStoredEditClient({ ...options, signal, refusedCredential }).probe(),
      expired,
    ]);
    if (!probe) return finish("limit");
    if (signal.aborted) return finish(stop());
    if (probe.kind === "sign_in_ended") return await ended();
    if (probe.kind !== "supported") return finish(probe.kind);
    const home = probe.value;
    const rows = box.list(key);
    const deferred = new Set<string>();
    let waitingRef: Entry["ref"] | undefined;
    let unavailable = false;
    for (const [index, entry] of rows.entries()) {
      if (deferred.has(entry.tokenId)) continue;
      if (entry.state === "sent" || entry.state === "blocked") continue;
      if (signal.aborted) return finish(stop());
      const { ref, op, input, requestId, actor, session, epoch } = entry;
      const uncertain = entry.state === "attempting";
      if (!["issue.create", "issue.comment", "memory.add"].includes(op))
        return finish("unsupported");
      const row: Row = { ref, state: entry.state };
      function block(reason: string) {
        box.block(ref, reason, uncertain);
        row.state = "blocked";
      }
      let current: Credential | undefined;
      try {
        current = await Promise.race([
          expired,
          resolveCredential(credentials, key, now()),
        ]);
      } catch (error) {
        if (signal.aborted) return finish(stop());
        const ended =
          error instanceof ForgeFailure && error.error.code.startsWith("AUTH_");
        return finish(ended ? "sign_in_ended" : "unavailable");
      }
      if (signal.aborted) return finish(stop());
      if (!current) return finish("sign_in_ended");
      if (entry.tokenId !== current.id && options.saved) {
        const waiting = await Promise.race([
          expired,
          Promise.resolve()
            .then(() =>
              options.saved!(
                entry.tokenId,
                rows
                  .slice(index + 1)
                  .some((item) => item.tokenId === current.id && sendable(item))
                  ? signal
                  : undefined,
              ),
            )
            .catch(() => undefined),
        ]);
        if (signal.aborted) return finish(stop());
        if (waiting === undefined || waiting === "defer") {
          deferred.add(entry.tokenId);
          unavailable ||= waiting === undefined;
          waitingRef ??= ref;
          continue;
        }
        if (waiting) return { ...finish("waiting_for_sign_in"), waiting: ref };
      }
      if (options.background && uncertainCreation(entry))
        return { ...finish("unknown"), paused: true };
      if (entries.length >= batch) return finish("limit");
      if (options.background && options.enabled?.() === false)
        return finish("cancelled");
      entries.push(row);
      if (entry.tokenId !== current.id || session.device !== current.device) {
        block("sign-in changed, check before sending again");
        continue;
      }
      if (epoch !== home.epoch) {
        block("Home was restored, check it before sending again");
        continue;
      }
      if (!validate(op, "input", input)) {
        block("invalid saved command");
        continue;
      }
      const deadline = uncertain
        ? entry.replayDeadline
        : Math.min(home.now + windowMs, home.expiresAt);
      if (entry.state === "waiting") {
        if (deadline <= home.now) return finish("sign_in_ended");
        box.attempt(ref, home.now, deadline);
        row.state = "attempting";
      }
      const client = createStoredEditClient({
        ...options,
        signal,
        refusedCredential,
        credentials: { lookup: () => current },
      });
      const field = op === "issue.comment" ? "commentId" : "id";
      const answer = await Promise.race([
        expired,
        client.send(
          { requestId, op, input, context: { actor, session } },
          { epoch, deadline },
          (value) =>
            validate(op, "output", value) &&
            typeof (value as Record<string, unknown>)[field] === "string",
        ),
      ]);
      if (!answer) return finish("limit");
      switch (answer.kind) {
        case "accepted": {
          const id = answer.result[field] as string;
          row.permanentId = id;
          box.sent(ref, id);
          row.state = "sent";
          break;
        }
        case "sign_in_ended":
          return await ended();
        case "refused":
          block(answer.reason ?? "Home refused the command");
          break;
        case "deadline_passed":
          block(
            uncertain
              ? "may have arrived, check before sending again"
              : "not delivered in time",
          );
          break;
        case "epoch_changed":
          block("Home was restored, check it before sending again");
          return finish(answer.kind);
        default:
          return {
            ...finish(signal.aborted ? stop() : answer.kind),
            ...(answer.kind === "unknown" && op === "issue.create"
              ? { paused: true }
              : {}),
          };
      }
    }
    if (unavailable) return finish("unavailable");
    if (waitingRef)
      return { ...finish("waiting_for_sign_in"), waiting: waitingRef };
    return finish("complete");
  } catch {
    return finish("storage_error");
  } finally {
    lock.release();
  }
}
