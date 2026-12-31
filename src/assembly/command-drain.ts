import { ForgeFailure } from "../contract/failure.ts";
import { resolveCredential } from "./cloud-credential.ts";
import { createStoredEditClient } from "./cloud-state-client.ts";
import type { CommandOutbox } from "./command-outbox.ts";

type Entry = ReturnType<CommandOutbox["list"]>[number];
type Options = Parameters<typeof createStoredEditClient>[0] & {
  background?: boolean;
  enabled?: () => boolean;
  saved?: (id: string) => boolean;
  box: CommandOutbox;
  validate: (
    op: Entry["op"],
    side: "input" | "output",
    value: unknown,
  ) => boolean;
};
type State =
  | "complete"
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
type Report = { state: State; sent: number; blocked: number; entries: Row[] };
const batch = 25;
const windowMs = 86400000;

export async function drainCommands(options: Options): Promise<Report> {
  const { box, key, credentials, now, validate } = options;
  const entries: Row[] = [];
  function finish(state: State): Report {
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
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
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
      createStoredEditClient({ ...options, signal }).probe(),
      expired,
    ]);
    if (!probe) return finish("limit");
    if (signal.aborted) return finish(stop());
    if (probe.kind !== "supported") return finish(probe.kind);
    const home = probe.value;
    for (const entry of box.list(key)) {
      if (entry.state === "sent" || entry.state === "blocked") continue;
      if (signal.aborted) return finish(stop());
      const { ref, op, input, requestId, actor, session, epoch } = entry;
      const uncertain = entry.state === "attempting";
      const row: Row = { ref, state: entry.state };
      function block(reason: string) {
        box.block(ref, reason, uncertain);
        row.state = "blocked";
      }
      let current: Awaited<ReturnType<typeof resolveCredential>> | undefined;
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
      if (entry.tokenId !== current.id && options.saved?.(entry.tokenId))
        continue;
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
        case "refused":
          block("Home refused the command");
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
          return finish(signal.aborted ? stop() : answer.kind);
      }
    }
    return finish("complete");
  } catch {
    return finish("storage_error");
  } finally {
    lock.release();
  }
}
