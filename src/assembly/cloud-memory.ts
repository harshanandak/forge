import { createHash } from "node:crypto";
import type { BoundProject } from "../blocks/work/bound-lane-state.ts";
import { ForgeFailure, NO_DRY_RUN } from "../contract/failure.ts";
import { isObject } from "../core/config/pointer.ts";
import type { StateOwner } from "../core/state/index.ts";
import type {
  ForgeError,
  ResultEnvelope,
  Warning,
} from "../generated/types.ts";
import type { OwnedHandle } from "../ports/lifetime.ts";

import { CLOUD_REPLY_FRESH_MS } from "./cloud-reply-reads.ts";

export const MEMORY_BLOCK = "forge/memory";
export type OpenLocalState = () => Promise<OwnedHandle<StateOwner | undefined>>;

type Json = Record<string, unknown>;
const SERVED: Readonly<Record<string, readonly string[]>> = {
  "decision.list": ["level", "status", "after"],
  "decision.propose": [
    "level",
    "title",
    "text",
    "consequences",
    "premises",
    "assumptions",
    "evidence",
    "rejectedAlternatives",
    "revisitTrigger",
    "rawTrail",
  ],
  "memory.show": ["id", "source"],
  "memory.propose-forget": ["id", "source", "withdraw"],
  "memory.add": [
    "text",
    "level",
    "kind",
    "date",
    "scope",
    "tags",
    "links",
    "rawTrail",
    "coexistsWith",
    "reason",
  ],
  "memory.search": ["query", "level", "scope", "tag", "limit"],
};
const NOTE_FIELDS = [
  "kind",
  "date",
  "scope",
  "tags",
  "rawTrail",
  "proposedForget",
  "createdAt",
  "updatedAt",
  "score",
];
const UNCONFIRMED = [
  "UNAVAILABLE",
  "INVOCATION_CANCELLED",
  "INVOCATION_TIMEOUT",
];
const MAX_REASON_LENGTH = 1000;
const OLDER_SERVER_REFUSAL =
  "input must be { text, kind?, date?, scope?, tags?, links?, rawTrail? } with a valid note";
export const NOTE_UNCHECKED: Warning = {
  code: "SHARED_NOTES_UNCHECKED",
  message:
    "This server does not check for similar shared notes, so the note was sent without that check and without any coexistsWith or reason. Search level=project for similar notes.",
};
export const isOlderNoteServer = (declared: string, error: unknown): boolean =>
  declared === "memory.add" &&
  error instanceof ForgeFailure &&
  error.error.code === "INPUT_INVALID" &&
  error.error.message === OLDER_SERVER_REFUSAL;
export const NOTE_PREVIEW = {
  connected: true,
  status: "preview",
  notice:
    "Preview only: the server accepts this note and nothing was saved. Run the command without --dry-run to save it.",
};
const OWNER_TAGS = ["rule", "preference", "decision"];

const refused = (message: string, code = "INPUT_INVALID") =>
  new ForgeFailure({ code, message, retry: "never" });

const projectKey = (identity: string) =>
  identity.replaceAll("-", "").slice(0, 16);

export async function checkSharedForget(
  commandsFor: (declaredOp: string) => readonly string[],
  id: unknown,
  binding: () => Promise<import("./cloud-binding.ts").CloudBindingState>,
  show: (id: string) => Promise<ResultEnvelope>,
): Promise<void> {
  if (typeof id !== "string" || !id.startsWith("project/")) return;
  const bound = await binding();
  if (
    bound.kind !== "bound" ||
    !id.startsWith(`project/${projectKey(bound.identity)}/`)
  )
    return;
  const shared = await show(id);
  if (shared.ok)
    throw refused(
      `This note is shared. Run ${commandsFor("memory.propose-forget")[0] ?? "forge memory propose-forget"} ${id} --source shared. Nothing was changed.`,
    );
  if (shared.error.code !== "NOT_FOUND") throw new ForgeFailure(shared.error);
}

export function memoryRoute(
  declared: string,
  input: unknown,
): "local" | "cloud" | ForgeFailure {
  const { id, level } = isObject(input) ? input : ({} as Json);
  if (
    (declared === "memory.show" || declared === "memory.propose-forget") &&
    isObject(input) &&
    input.source === "shared"
  )
    return "cloud";
  if (declared === "decision.adopt")
    return refused("Adoption is not supported yet for shared decisions.");
  if (declared === "decision.propose")
    return level === "project"
      ? "cloud"
      : refused(
          "Use level=project to share a decision on this connected project. Nothing was sent or saved.",
          "LEVEL_REQUIRED",
        );
  if (declared === "memory.search" || declared === "decision.list")
    return level === "project" ? "cloud" : "local";
  if (declared !== "memory.add" || level === "device") return "local";
  if (id !== undefined)
    return level === undefined &&
      !(typeof id === "string" && id.startsWith("project/"))
      ? "local"
      : refused(
          "Editing a project note by id is not supported on a connected project yet. Nothing was sent or changed.",
        );
  return level === undefined
    ? refused(
        "This project is connected, so say where the note goes: level=project shares it with everyone who can open the project, level=device keeps it on this device. Nothing was sent or saved.",
        "LEVEL_REQUIRED",
      )
    : "cloud";
}

function admitFields(
  declared: string,
  input: Json,
  config: unknown,
  prefix: string,
): void {
  const extra = Object.keys(input).filter(
    (key) => !SERVED[declared]!.includes(key),
  );
  if (extra.length > 0)
    throw refused(
      `${declared} at level=project does not support ${extra.join(", ")} on a connected project yet. Nothing was sent; leave it out and try again.`,
    );
  const { approval } = (config ?? {}) as {
    approval?: { ownerTags?: readonly string[] };
  };
  const ownerTags = approval?.ownerTags ?? OWNER_TAGS;
  const {
    tags = [],
    links = [],
    coexistsWith = [],
    reason = "",
  } = input as {
    tags?: readonly string[];
    links?: readonly string[];
    coexistsWith?: readonly string[];
    reason?: string;
  };
  const owned = tags.find((tag) => ownerTags.includes(tag));
  if (owned !== undefined)
    throw refused(
      `The tag ${owned} needs the owner's review, which shared notes do not have yet. Nothing was sent; use level=device or another tag.`,
    );
  if (links.some((link) => !link.startsWith(prefix)))
    throw refused(
      `A shared note's links may only name notes in this connected project (${prefix}N). Nothing was sent; remove the other links.`,
    );
  if (coexistsWith.some((id) => !id.startsWith(prefix)))
    throw refused(
      `A shared note's coexistsWith may only name notes in this connected project (${prefix}N). Nothing was sent; remove the other ids.`,
    );
  if ([...reason].length > MAX_REASON_LENGTH)
    throw refused(
      `A shared note's reason can have at most ${MAX_REASON_LENGTH} characters. Nothing was sent; shorten it.`,
    );
}

export function memoryCall(
  declared: string,
  input: unknown,
  config: unknown,
  { identity, project: name }: Pick<BoundProject, "identity" | "project">,
  checked = true,
  preview = false,
): {
  readonly input: unknown;
  readonly emptyDecisionPage?: boolean;
  answer(value: unknown): Json;
  failed(error: unknown): unknown;
} {
  const project = { id: projectKey(identity), name };
  const own = `project/${project.id}/`;
  const { level: _level, ...search } = input as Json;
  admitFields(declared, input as Json, config, `${own}note-`);
  if (declared === "decision.list" || declared === "decision.propose") {
    const format = isObject(config) ? config.decisions : undefined;
    if (
      isObject(format) &&
      ((format.idPattern ?? "ADR-NNN") !== "ADR-NNN" ||
        (format.highest ?? 0) !== 0 ||
        (format.count ?? 0) !== 0)
    )
      throw refused(
        "Shared decisions start at ADR-001. Use decisions.idPattern ADR-NNN with highest and count zero only if that matches your project. Otherwise keep reading local decisions without --level.",
      );
    return {
      input: search,
      emptyDecisionPage:
        declared === "decision.list" && search.status === "superseded",
      answer(value) {
        if (!isObject(value)) throw refused("Invalid shared decision reply.");
        if (declared === "decision.propose") {
          const { id, status, revision } = value;
          if (status !== "proposed" || !id || !revision)
            throw refused("Invalid shared decision proposal reply.");
          return { id, status, revision };
        }
        if (!Array.isArray(value.decisions))
          throw refused("Invalid shared decision list.");
        return {
          ...value,
          decisions: value.decisions.map((row: unknown) => {
            if (!isObject(row) || typeof row.id !== "string")
              throw refused("Invalid shared decision.");
            const id = row.id;
            const fence = (text: unknown) => ({
              kind: "untrusted",
              source: `decision:${id}`,
              receivedAt: row.updatedAt,
              text:
                typeof text === "string"
                  ? text.replaceAll("\u27e6", "(").replaceAll("\u27e7", ")")
                  : text,
            });
            return {
              ...row,
              title: fence(row.title),
              text: fence(row.text),
              ...(row.consequences === undefined
                ? {}
                : { consequences: fence(row.consequences) }),
            };
          }),
        };
      },
      failed(error) {
        if (
          declared !== "decision.propose" ||
          !(error instanceof ForgeFailure) ||
          ![
            "UNAVAILABLE",
            "INVOCATION_CANCELLED",
            "INVOCATION_TIMEOUT",
          ].includes(error.error.code)
        )
          return error;
        return new ForgeFailure({
          ...error.error,
          retry: "reconcile_first",
          repair:
            "The decision may have been saved. Check decision list --level project or repeat the same proposal with its original intent_id.",
        });
      },
    };
  }
  const { coexistsWith, reason, ...plain } = input as Json;
  const added = !checked
    ? plain
    : {
        ...plain,
        checkVersion: 1,
        ...(reason === undefined ? {} : { reason }),
        ...(coexistsWith === undefined
          ? {}
          : {
              coexistsWith: (coexistsWith as string[]).map((id) =>
                id.slice(own.length),
              ),
            }),
      };
  const byId =
    declared === "memory.show" || declared === "memory.propose-forget";
  const { id, withdraw } = search;
  if (byId && (typeof id !== "string" || !id.startsWith(own)))
    throw refused(
      "Use a shared note id from this connected project. Nothing was sent.",
    );
  const note = (raw: Json): Json => {
    const id = own + (raw.id as string);
    return {
      ...Object.fromEntries(
        NOTE_FIELDS.filter((key) => raw[key] !== undefined).map((key) => [
          key,
          raw[key],
        ]),
      ),
      id,
      level: "project",
      origin: { level: "project", project },
      links: (raw.links as string[]).map((link) => own + link),
      text: {
        kind: "untrusted",
        source: `memory:${id}`,
        receivedAt: raw.updatedAt,
        text: (raw.text as string).replaceAll("⟦", "(").replaceAll("⟧", ")"),
      },
    };
  };
  return {
    input: byId
      ? {
          id: (id as string).slice(own.length),
          ...(withdraw === undefined ? {} : { withdraw }),
        }
      : declared === "memory.search"
        ? search
        : added,
    answer(value: unknown): Json {
      const raw = value as Json;
      if (declared === "memory.search")
        return {
          connected: true,
          hits: (raw.hits as Json[]).map(note),
          truncated: raw.truncated,
        };
      if (declared === "memory.show")
        return { connected: true, status: "found", note: note(raw) };
      if (byId)
        return {
          connected: true,
          status: raw.status,
          id,
          ...(raw.note === undefined ? {} : { note: note(raw.note as Json) }),
        };
      const added = note(raw);
      return { connected: true, status: "added", id: added.id, note: added };
    },
    failed(error: unknown): unknown {
      if (preview && error instanceof ForgeFailure) {
        if (
          error.error.message === NO_DRY_RUN ||
          isOlderNoteServer(declared, error)
        )
          return refused(
            "This server cannot preview notes. Nothing was saved.",
            "UNAVAILABLE",
          );
        if (UNCONFIRMED.includes(error.error.code))
          return new ForgeFailure({
            ...error.error,
            retry: "safe",
            repair: "This was only a preview, so nothing was saved. Try again.",
          });
      }
      if (
        declared === "memory.add" &&
        error instanceof ForgeFailure &&
        error.error.code === "INPUT_INVALID"
      )
        return new ForgeFailure({
          ...error.error,
          message: error.error.message.replaceAll(
            /(?<![\w/-])note-\d{1,9}/g,
            (id) => own + id,
          ),
        });
      if (
        declared === "memory.propose-forget" &&
        error instanceof ForgeFailure &&
        ["UNAVAILABLE", "INVOCATION_CANCELLED", "INVOCATION_TIMEOUT"].includes(
          error.error.code,
        )
      )
        return new ForgeFailure({
          ...error.error,
          retry: "reconcile_first",
          message: withdraw
            ? "The server did not confirm the withdrawal."
            : "The server did not confirm the proposal.",
          repair:
            "Open the shared note with memory show --source shared and check whether it is marked for forgetting before trying again.",
        });
      if (
        declared === "memory.show" &&
        error instanceof ForgeFailure &&
        error.error.code === "UNAVAILABLE"
      )
        return new ForgeFailure({
          ...error.error,
          message:
            "The shared note server is unavailable. Retry memory show with source=shared when connected.",
        });
      if (
        declared !== "memory.add" ||
        !(error instanceof ForgeFailure) ||
        !UNCONFIRMED.includes(error.error.code) ||
        error.error.repair !== undefined
      )
        return error;
      return new ForgeFailure({
        ...error.error,
        retry: "reconcile_first",
        repair:
          "The note may have been saved on the server; nothing was saved on this device. If the call had an intent_id and this device still uses the same credential, repeat it unchanged with the same intent_id. Otherwise search level=project for the note before adding it again.",
      });
    },
  };
}

type CommandsFor = (op: string) => readonly string[];
const OLDER_NOTES = {
  answer: {
    found: () =>
      "This device also holds older project notes that were never shared. They are still here, are not in this answer, and can be read with memory list level=project.",
    unknown:
      "The server answered, but this device's older project notes could not be checked.",
  },
  connect: {
    found: (commandsFor?: CommandsFor) =>
      `This device holds project notes saved before this connection. They stay only on this device and were not sent to the server. Read them with ${commandsFor?.("memory.list")[0] ?? "forge memory list"} --level project; export them with ${commandsFor?.("memory.export")[0] ?? "forge memory export"} --level project.`,
    unknown:
      "The project is connected, but this device could not be checked for project notes saved earlier. If there are any, they were not sent to the server.",
  },
} as const;

const inProjectStore = (id: unknown) =>
  typeof id === "string" && id.startsWith("project/");

function showsOwnProjectNote(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(showsOwnProjectNote);
  if (!isObject(value) || value.readOnly === true) return false;
  if (inProjectStore(value.id) && value.revision !== undefined) return true;
  const { omitted: _omitted, ...shown } = value;
  return Object.values(shown).some(showsOwnProjectNote);
}

export function readsProjectNotes(
  declared: string,
  input: unknown,
  result: unknown,
  inProject: boolean,
): boolean {
  const { id, level } = isObject(input) ? input : ({} as Json);
  if (declared === "decision.list" || declared === "decision.show") return true;
  if (declared === "memory.export") return level === "project";
  if (declared === "memory.list")
    return level === "project" || (level === undefined && inProject);
  return (
    (declared === "memory.show" && inProjectStore(id)) ||
    showsOwnProjectNote(result)
  );
}

const LOCAL_READS: Readonly<Record<string, string>> = {
  "decision.list":
    "These decisions are local to this device. Use level=project to read shared decisions, which can have the same ids.",
  "memory.show":
    "This answer was read only from this device, not from the notes shared through the server. A shared note can have the same id and different text; open it with memory show --source shared or find shared notes with memory search level=project.",
  "memory.list":
    "This answer covers only project notes kept on this device. They are not the shared notes, which can have the same ids; find shared notes with memory search level=project.",
};
const MIXED_READ =
  "This answer includes project notes kept only on this device. They are not the shared notes, which can have the same ids; find shared notes with memory search level=project.";

export const localReadWarning = (
  declared: string,
  commandsFor?: CommandsFor,
): Warning => ({
  code: "MEMORY_THIS_DEVICE_ONLY",
  message:
    declared === "decision.show"
      ? `This decision is local to this device. A shared decision can have the same id and different text. Run ${commandsFor?.("decision.list")[0] ?? "forge decision list"} --level project to read the shared text.`
      : (LOCAL_READS[declared === "memory.export" ? "memory.list" : declared] ??
        MIXED_READ),
});

export async function localNoteWarnings(
  open: OpenLocalState | undefined,
  moment: keyof typeof OLDER_NOTES = "answer",
  commandsFor?: CommandsFor,
): Promise<Warning[]> {
  if (open === undefined) return [];
  try {
    const state = await open();
    try {
      const older = state.value
        ?.list(MEMORY_BLOCK, "note/")
        .some(({ value }) => !(isObject(value) && value.deleted === true));
      return older === true
        ? [
            {
              code: "MEMORY_LOCAL_ONLY_NOTES",
              message: OLDER_NOTES[moment].found(commandsFor),
            },
          ]
        : [];
    } finally {
      await state.close();
    }
  } catch {
    return [
      {
        code: "MEMORY_LOCAL_ONLY_NOTES_UNKNOWN",
        message: OLDER_NOTES[moment].unknown,
      },
    ];
  }
}

export async function combinedSearch(
  input: Json,
  shared: (
    query: Json,
    signal: AbortSignal,
  ) => Promise<ResultEnvelope | undefined>,
  local: (query: Json, show?: boolean) => Promise<ResultEnvelope>,
  signal?: AbortSignal,
): Promise<ResultEnvelope> {
  const {
    cursor,
    limit = 10,
    source: _source,
    ...filters
  } = input as {
    source?: string;
    cursor?: string;
    limit?: number;
    query: string;
    tag?: string;
    scope?: string;
  };
  if (["level", "projects", "trust"].some((name) => input[name] !== undefined))
    throw refused(
      "source=all cannot be combined with level, projects or trust. Nothing was sent.",
    );
  const [, position = "0", expected, resume] =
    /^shared:(\d+):([0-9a-f]{16})(?::(.+))?$/.exec(cursor ?? "") ?? [];
  const localOnly = cursor !== undefined && expected === undefined;
  const localCursor = localOnly ? cursor : resume;
  const offset = Number(position);
  let remote: ResultEnvelope | undefined;
  let problem: ForgeError | undefined;
  try {
    if (!localOnly) {
      const window = AbortSignal.timeout(CLOUD_REPLY_FRESH_MS);
      const read = signal ? AbortSignal.any([signal, window]) : window;
      read.throwIfAborted();
      const expired = new Promise<never>((_, reject) => {
        read.addEventListener(
          "abort",
          () =>
            reject(
              new ForgeFailure({
                code: "UNAVAILABLE",
                message:
                  "The server could not answer. Retry memory search when connected.",
                retry: "safe",
              }),
            ),
          { once: true },
        );
      });
      remote = await Promise.race([
        expired,
        shared({ ...filters, level: "project", limit: 50 }, read),
      ]);
    }
    if (remote?.ok === false) problem = remote.error;
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    problem = error.error;
  }
  if (
    problem &&
    ["INPUT_INVALID", "INVOCATION_CANCELLED"].includes(problem.code)
  ) {
    if (remote?.ok === false) return remote;
    throw new ForgeFailure(problem);
  }
  const page = remote?.ok
    ? (remote.result as { hits: Json[]; truncated: boolean })
    : undefined;
  const available = page?.hits ?? [];
  const matches = createHash("sha256")
    .update(
      JSON.stringify([
        filters.query,
        filters.tag,
        filters.scope,
        available.map((hit) => [hit.id, (hit.text as Json).text]),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  if (expected !== undefined && page && expected !== matches)
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message:
        "The shared matches or the filters changed since this cursor was made. Search again without a cursor.",
      retry: "never",
    });
  const first = available.slice(offset, offset + limit);
  const room = limit - first.length;
  let answer = await local({
    ...filters,
    limit: Math.max(1, room),
    ...(localCursor === undefined ? {} : { cursor: localCursor }),
  });
  if (!answer.ok) return answer;
  let data = answer.result as {
    hits: Json[];
    next?: string;
    truncated: boolean;
  };
  const onDevice: Json[] = [];
  for (;;) {
    const before = onDevice.length;
    for (const hit of data.hits) {
      const other = available.find((item) => item.id === hit.id);
      if (other !== undefined && hit.pendingProposal === undefined) {
        const shown = await local({ id: hit.id }, true);
        const note = shown.ok
          ? (shown.result as { note?: Json }).note
          : undefined;
        if (note && (note.text as Json).text === (other.text as Json).text)
          continue;
      }
      onDevice.push({
        ...hit,
        source: hit.level === "device" ? "device" : "local",
      });
    }
    if (
      !data.next ||
      onDevice.length >= Math.max(1, room) ||
      onDevice.length - before === data.hits.length
    )
      break;
    answer = await local({
      ...filters,
      limit: Math.max(1, room) - onDevice.length,
      cursor: data.next,
    });
    if (!answer.ok) return answer;
    data = answer.result as typeof data;
  }
  const warnings = [...answer.warnings];
  if (!page) {
    const steps: Record<string, string> = {
      AUTH_EXPIRED: "Run forge auth login again.",
      AUTH_INVALID: "Run forge auth login again.",
      AUTH_FORBIDDEN: "Ask the project owner for access.",
      UNKNOWN_COMMAND:
        "Ask the host administrator to enable shared note search.",
    };
    warnings.push({
      code: "SHARED_NOTES_UNAVAILABLE",
      message: [
        "Shared notes are missing.",
        expected !== undefined && resume === undefined
          ? "Device search restarted. Notes already shown may appear again."
          : undefined,
        localOnly
          ? "Search again without a cursor to include them."
          : problem?.message,
        problem?.repair ?? (problem && steps[problem.code]),
      ]
        .filter(Boolean)
        .join(" "),
    });
  }
  if (page?.truncated)
    warnings.push({
      code: "SHARED_NOTES_TRUNCATED",
      message:
        "Only the first 50 shared matches are available. Narrow the search to see more.",
    });
  const end = offset + first.length;
  const bound = `shared:${end}:${matches}`;
  const next = !page
    ? data.next
    : end < available.length ||
        (room === 0 && (data.truncated || onDevice.length > 0))
      ? bound
      : data.next && `${bound}:${data.next}`;
  const hits = [
    ...first.map((hit) => ({ ...hit, source: "shared" })),
    ...onDevice.slice(0, room),
  ];
  const result = page
    ? {
        combined: true,
        connected: true,
        hits,
        truncated: next !== undefined || page.truncated,
        ...(next === undefined ? {} : { next }),
      }
    : { ...data, hits };
  return { ...answer, result, warnings };
}
