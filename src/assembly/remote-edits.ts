import { resolveChangingCredential } from "./cloud-credential.ts";
import { enabled } from "./comment-admission.ts";
import { createCloudHttp } from "../adapters/http/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { captureShippedBlock, resolveConfiguredBlock } from "./capture.ts";
import { cloudCredentialStoreFor } from "./cloud-credential-store.ts";
import type { CloudLoginDeps } from "./cloud-login.ts";
import * as profile from "./cloud-profile.ts";
import { cloudCommandPolicy } from "./cloud-state-client.ts";
import { drainCommands } from "./command-drain.ts";
import * as outbox from "./command-outbox.ts";
import { connectionRoot } from "./remote-connect.ts";

type Entry = ReturnType<outbox.CommandOutbox["list"]>[number];
function refuse(message: string, code = "INPUT_INVALID"): never {
  throw new ForgeFailure({ code, message, retry: "never" });
}
type Row = Pick<Entry, "ref" | "op" | "origin" | "project" | "state"> & {
  createdAt: string;
  issue?: string;
  reason?: string;
  permanentId?: string;
};
function summary(e: Entry): Row {
  const { ref, op, origin, project, state, savedAt } = e;
  const issue =
    op === "issue.comment" ? (e.input as { id: string }).id : undefined;
  return {
    ref,
    op,
    origin,
    project,
    state,
    createdAt: new Date(savedAt).toISOString(),
    ...(issue ? { issue } : {}),
    ...(state === "blocked" ? { reason: e.reason } : {}),
    ...(state === "sent" ? { permanentId: e.permanentId } : {}),
  };
}
function describe(e: Row) {
  const detail = e.reason ?? e.permanentId;
  const label = [e.ref, e.op, e.issue, e.state, detail]
    .filter(Boolean)
    .join(" ");
  return `${label} ${e.createdAt} ${e.origin} ${e.project}`;
}

export async function saved(
  credentials: profile.CredentialStore,
  key: profile.CredentialKey,
  id: string,
  now: number,
  http?: ReturnType<typeof createCloudHttp>,
  signal?: AbortSignal,
): Promise<boolean | "defer"> {
  for (const k of credentials.boundForOrigin(key.origin)) {
    if (k.project !== key.project) continue;
    const lookup = () => credentials.lookup(k, now);
    if (lookup()?.id !== id) continue;
    try {
      const credential = await resolveChangingCredential(
        lookup,
        credentials.handles,
      );
      if (credential.id !== id) continue;
      if (
        http &&
        signal &&
        http.origin === key.origin &&
        http.project === key.project
      ) {
        const answer = await http.capabilities(
          credential.token,
          AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        );
        if (answer.kind === "refused" && answer.code === "AUTH_FORBIDDEN")
          return "defer";
      }
      return true;
    } catch (error) {
      if (!(
        error instanceof ForgeFailure && error.error.code === "AUTH_REQUIRED"
      ))
        throw error;
    }
  }
  return false;
}

export async function send(
  deps: CloudLoginDeps,
  key: profile.CloudBinding,
  box: outbox.CommandOutbox,
  background = false,
): ReturnType<typeof drainCommands> {
  const files = profile.openCloudFiles(
    { deviceRoot: deps.deviceRoot },
    deps.security,
  );
  const shipped = (builtin: string) =>
    captureShippedBlock(resolveConfiguredBlock(deps.root, { builtin }));
  const work = shipped("forge/work"),
    memory = shipped("forge/memory");
  const http = createCloudHttp({
    origin: key.origin,
    project: key.project,
    commandPolicy: cloudCommandPolicy,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const credentials = cloudCredentialStoreFor(files, deps);
  const report = await drainCommands({
    enabled: () => enabled(files),
    saved: (id, signal) =>
      saved(credentials, key, id, (deps.now ?? Date.now)(), http, signal),
    background,
    box,
    key,
    http,
    credentials,
    now: deps.now ?? Date.now,
    signal: deps.signal,
    validate(op, side, value) {
      const block = op === "memory.add" ? memory : work;
      const schema = block.manifest.operations[op]![side];
      return block.validate(schema, value);
    },
  });
  return report;
}

export async function remoteEdits(
  deps: CloudLoginDeps,
  value: unknown,
): Promise<{
  entries: Row[];
  lines: string[];
  offline?: string;
  delivery?: string;
  discarded?: string;
}> {
  type Flags = Partial<Record<"send" | "maybeSent" | "all", boolean>>;
  const {
    send: deliver,
    discard,
    maybeSent,
    all,
    offline,
  } = value as Flags & { discard?: Entry["ref"]; offline?: "on" | "off" };
  if (offline && (deliver || discard || maybeSent || all))
    refuse("Use --offline alone.");
  if ((deliver && (discard || all)) || (maybeSent && !discard))
    refuse("Use --send alone or --discard Q1 with optional --maybe-sent.");
  const unavailable =
    "Cannot read or update offline edits. Check the device outbox.";
  const { deviceRoot, security } = deps;
  try {
    const files = profile.openCloudFiles(
      { deviceRoot },
      security,
      offline ? undefined : {},
      !!offline,
    );
    const name = "settings.json";
    let warning: string | undefined;
    let config: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(
        files.read(name)?.replace(/^\uFEFF/, "") ?? "{}",
      );
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        config = { ...parsed };
      else throw new SyntaxError();
    } catch (error) {
      if (offline && !(error instanceof SyntaxError)) throw error;
      if (!offline) {
        warning = "Invalid settings.json. Run forge remote edits --offline on.";
        if (!(error instanceof SyntaxError)) {
          try {
            profile
              .openCloudFiles({ deviceRoot }, security, {}, true)
              .read(name);
            warning =
              "Settings are not private. Run forge remote edits --offline on.";
          } catch {
            warning =
              "Cannot read settings.json safely. Check that it is yours, private and at most 1 MiB.";
          }
        }
        if (deliver) refuse(warning);
      }
    }
    const state = offline ?? (config.offlineEdits === "on" ? "on" : "off");
    const status = "Offline edits are " + state + ".";
    if (offline) {
      files.write(name, JSON.stringify({ ...config, offlineEdits: offline }));
      const next =
        offline === "on"
          ? "Run forge remote edits --send to send saved edits."
          : "Saved edits are kept. Run forge remote edits to review them.";
      return { offline, entries: [], lines: [status, next] };
    }
    const key =
      all || discard
        ? undefined
        : profile.readBinding(connectionRoot(deps.root));
    let rows = await outbox.inspectCommands(deps.deviceRoot);
    let waiting: Entry["ref"] | undefined;
    let delivery: string | undefined;
    if (deliver || discard) {
      if (discard && !rows.some((e) => e.ref === discard))
        refuse("No such edit. Run forge remote edits --all.");
      if (deliver) {
        if (state !== "on")
          refuse("Sending is off. Run forge remote edits --offline on.");
        if (!key) refuse("Connect to Home before sending edits.");
      }
      const box = await outbox.openCommandOutbox(deps.deviceRoot);
      try {
        if (discard) {
          const lock = await box.lock();
          try {
            const e = box.get(discard);
            if (!e) refuse("No such edit. Run forge remote edits --all.");
            const row = summary(e);
            if (
              !maybeSent &&
              (e.state === "attempting" ||
                (e.state === "blocked" && e.maybeSent))
            )
              refuse(
                describe(row) +
                  ". Home may have received this edit. Add --maybe-sent to discard it.",
              );
            box.discard(discard);
            return {
              discarded: discard,
              entries: [row],
              lines: ["Discarded " + describe(row)],
            };
          } finally {
            lock.release();
          }
        }
        const report = await send(deps, key!, box);
        delivery = report.state;
        waiting = report.waiting;
        if (delivery === "storage_error") {
          const entries: Row[] = [];
          for (const { ref, permanentId } of report.entries) {
            if (!permanentId) continue;
            const edit = rows.find((e) => e.ref === ref) ?? box.get(ref);
            if (edit)
              entries.push({ ...summary(edit), state: "sent", permanentId });
          }
          if (!entries.length) refuse(unavailable, "UNAVAILABLE");
          const lines = entries.map(describe);
          lines.unshift(
            "These edits are at Home. This device could not record all results. Sending again is safe within the replay window.",
          );
          return { delivery, entries, lines };
        }
        rows = box.list(key!);
      } finally {
        await box.close();
      }
    }
    const entries = rows
      .filter(
        (e) => !key || (e.origin === key.origin && e.project === key.project),
      )
      .map(summary);
    const lines = entries.map(describe);
    if (!lines.length) lines.push("Nothing is waiting to be sent.");
    if (waiting)
      lines.unshift(
        `Edit ${waiting} is waiting for another sign-in. Run forge remote edits.`,
      );
    else if (delivery) lines.unshift("Sending: " + delivery);
    else lines.unshift(status, ...(warning ? [warning] : []));
    if (key && rows.length > entries.length)
      lines.push("Next: forge remote edits --all");
    return {
      offline: state,
      entries,
      lines,
      ...(delivery ? { delivery } : {}),
    };
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    refuse(unavailable, "UNAVAILABLE");
  }
}
