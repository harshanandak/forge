import type { LocalNote, ResultEnvelope } from "../generated/types.ts";
import { boundWarnings } from "../contract/warnings.ts";
import { inspectCommands, openCommandOutbox } from "./command-outbox.ts";

type Home = {
  origin: string;
  project: string;
  tokenId?: string;
  device?: string;
};

function withoutClaims(value: unknown): Record<string, unknown> {
  const {
    lease: _lease,
    attempts: _attempts,
    participants: _participants,
    ...rest
  } = (value ?? {}) as Record<string, unknown>;
  return rest;
}

export function unavailableCopy(
  op: string,
  copy: { result: unknown; fetchedAt: number } | undefined,
  now: number,
  warnings: ResultEnvelope["warnings"] = [],
): ResultEnvelope {
  const minutes = copy ? Math.floor((now - copy.fetchedAt) / 60000) : 0;
  const age =
    minutes < 1
      ? "less than a minute"
      : minutes === 1
        ? "1 minute"
        : minutes + " minutes";
  const result = withoutClaims(copy?.result);
  if (op === "issue.list" && Array.isArray(result.items))
    result.items = result.items.map(withoutClaims);
  return {
    ok: false,
    op,
    status: "INCOMPLETE",
    error: {
      code: "UNAVAILABLE",
      retry: "safe",
      message:
        "Home is unreachable. " +
        (copy
          ? copy.fetchedAt === 0
            ? "Showing an older copy of unknown age."
            : "Showing the copy from " + age + " ago."
          : "This device has no copy."),
    },
    warnings,
    ...(copy ? { result } : {}),
  };
}

const issueNumber = (id: string) => /-(\d+)$/.exec(id)?.[1] ?? id;

export async function present(
  root: string,
  home: Home | undefined,
  op: string,
  input: unknown,
  answer: ResultEnvelope,
): Promise<ResultEnvelope> {
  if (!home) return answer;
  const local: LocalNote[] = [];
  try {
    const rows = (await inspectCommands(root, undefined, home)).filter(
      (row) =>
        (row.op === "issue.comment" || row.op === "issue.create") &&
        row.origin === home.origin &&
        row.project === home.project,
    );
    if (!rows.length) return answer;
    const list = op === "issue.list";
    const show = op === "issue.show";
    const shown = list
      ? ((answer.result as { items: { id: string }[] })?.items?.map(
          (i) => i.id,
        ) ?? [])
      : [(input as { id?: string })?.id ?? ""];
    const ids = new Map(shown.map((id) => [issueNumber(id), id]));
    const owns = (row: (typeof rows)[number]) =>
      row.tokenId === home.tokenId && row.session.device === home.device;
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (row.op === "issue.create") {
        if (list && row.state !== "sent") {
          if (!owns(row)) {
            local.push({ message: row.ref + " needs a decision." });
            continue;
          }
          const label = {
            waiting: "not created yet",
            attempting: "may have been created",
            blocked: "needs a decision",
          }[row.state];
          local.push({
            message:
              label +
              " (" +
              row.ref +
              "): " +
              (row.input as { title: string }).title,
          });
        }
        continue;
      }
      const saved = row.input as { id: string; body: string };
      const { body } = saved;
      const id = ids.get(issueNumber(saved.id));
      if (id === undefined || row.state === "sent") continue;
      if (!owns(row)) {
        local.push({ message: row.ref + " needs a decision." });
        continue;
      }
      if (op === "issue.comments" || (show && !answer.ok)) {
        const label = {
          waiting: "not sent yet",
          attempting: "may have arrived",
          blocked: "needs a decision",
        }[row.state];
        local.push({ id, message: label + " (" + row.ref + ")", body });
      }
      if (show || list) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const [id, n] of counts)
      local.push({
        id,
        message:
          n === 1
            ? "1 comment waits on this device"
            : n + " comments wait on this device",
      });
    const notices = rows.filter(
      (r) =>
        owns(r) && (r.state === "sent" || r.state === "blocked") && !r.notified,
    );
    if (notices.length) {
      const box = await openCommandOutbox(root);
      try {
        for (const row of notices) {
          const { ref, state } = row;
          if (box.notify(ref, state))
            local.push({
              message:
                ref +
                (state === "sent"
                  ? row.op === "issue.create"
                    ? " created " + row.permanentId + "."
                    : " sent."
                  : " needs a decision. Run `forge remote edits`."),
            });
        }
      } finally {
        await box.close();
      }
    }
  } catch {
    answer = {
      ...answer,
      warnings: boundWarnings([
        {
          code: "UNAVAILABLE",
          message: "Could not read waiting edits on this device.",
        },
        ...answer.warnings,
      ]),
    };
  }
  return local.length ? { ...answer, local } : answer;
}
