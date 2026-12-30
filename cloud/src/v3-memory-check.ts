import { hosted } from "./hosted-registration.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  conflictingNotes,
  countTerms,
  scoreDocuments,
  stem,
  termStatistics,
  terms,
  textMatcher,
  type DocumentTerms,
} from "../../src/contract/note-match.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import type { NoteInput } from "../../src/hosted/families.ts";
import {
  noteKeysDescOf,
  readCheckedNote,
  type NumberedKey,
} from "./v3-memory-reads.ts";
import { CommandRefusal } from "./v3-refusals.ts";
import * as store from "./v3-store.ts";

const MAX_COEXISTING = 16;
const MAX_REASON_LENGTH = 1000;
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/u;
export const NOTE_CHECK_INVALID =
  "input must be { text, kind?, date?, scope?, tags?, links?, rawTrail?, checkVersion?, coexistsWith?, reason? } with a valid note; coexistsWith (up to 16 note ids) and reason (up to 1000 characters) need checkVersion 1";

interface NoteCheck {
  readonly coexistsWith: readonly string[];
  readonly reason: string;
}

export function refuseUnrecorded(message: string): CommandRefusal {
  return new CommandRefusal(
    new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" }).error,
    { stage: "input" },
    false,
  );
}

export function splitNoteCheck(input: unknown): {
  readonly note: unknown;
  readonly requested: boolean;
  readonly check?: NoteCheck;
} {
  if (!isObject(input)) return { note: input, requested: false };
  const { checkVersion, coexistsWith = [], reason = "", ...note } = input;
  const requested = ["checkVersion", "coexistsWith", "reason"].some((key) =>
    Object.hasOwn(input, key),
  );
  if (
    checkVersion !== 1 ||
    !Array.isArray(coexistsWith) ||
    coexistsWith.length > MAX_COEXISTING ||
    typeof reason !== "string" ||
    [...reason].length > MAX_REASON_LENGTH
  )
    return { note, requested };
  const ids = coexistsWith.map((id: unknown) =>
    typeof id === "string" && id.startsWith("note-")
      ? hosted.records("memory").actions["memory.add"].id(id)
      : undefined,
  );
  return ids.every((id) => id !== undefined)
    ? { note, requested, check: { coexistsWith: ids, reason } }
    : { note, requested };
}

export function checkSharedNote(
  db: SqlDatabase,
  image: store.V3Image,
  note: NoteInput,
  check: NoteCheck | undefined,
): void {
  const keys = noteKeysDescOf(image);
  if (keys.length > MAX_SCAN_ROWS)
    throw store.fail(
      "UNAVAILABLE",
      `This project has more than ${MAX_SCAN_ROWS} shared notes, too many to check for duplicates. Nothing was saved.`,
    );
  const matches = textMatcher(note.text);
  const wanted = new Set(terms(note.text).map(stem));
  const overlaps: NumberedKey[] = [];
  const documents: (DocumentTerms & { readonly note: NumberedKey })[] = [];
  for (const entry of keys.toReversed()) {
    const other = readCheckedNote(db, image, entry.key);
    if (other.scope !== note.scope) continue;
    const match = matches(other.text);
    if (match === "duplicate")
      throw refuseUnrecorded(
        `Note ${entry.key} says the same thing. Nothing was saved.`,
      );
    if (check === undefined) continue;
    if (match === "overlap") overlaps.push(entry);
    documents.push({
      note: entry,
      ...countTerms([other.text, ...other.tags].join(" "), wanted),
    });
  }
  if (check === undefined) return;
  const missing = check.coexistsWith.filter(
    (id) => !keys.some(({ key }) => key === id),
  );
  if (missing.length)
    throw refuseUnrecorded(
      `Notes ${missing.join(", ")} in coexistsWith do not exist in this project. Nothing was saved.`,
    );
  const conflicts = conflictingNotes(
    scoreDocuments(documents, termStatistics(documents, wanted)),
    overlaps,
  ).map(({ key }) => key);
  if (conflicts.length > MAX_COEXISTING)
    throw refuseUnrecorded(
      `${conflicts.length} notes cover the same topic, including ${conflicts.slice(0, MAX_COEXISTING).join(", ")}. A new note can be kept beside at most ${MAX_COEXISTING}, so reword it. Nothing was saved.`,
    );
  if (
    conflicts.length &&
    (!check.reason.trim() ||
      LINE_BREAK.test(check.reason) ||
      conflicts.some((id) => !check.coexistsWith.includes(id)))
  )
    throw refuseUnrecorded(
      `Notes ${conflicts.join(", ")} cover the same topic. Pass coexistsWith to keep both, with a nonblank single-line reason.`,
    );
}
