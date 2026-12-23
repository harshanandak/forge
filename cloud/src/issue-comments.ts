import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import CommentsInput from "../../src/blocks/work/schemas/comments.input.json" with { type: "json" };
import CommentsOutput from "../../src/blocks/work/schemas/comments.output.json" with { type: "json" };
import { SchemaRegistry } from "../../src/contract/schema.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { SCHEMA_DOCUMENTS } from "../../src/generated/schemas.ts";
import { MAX_SCAN_ROWS } from "./issue-list.ts";
import {
  commentRecord,
  configured,
  fail,
  invalid,
  issueRecord,
  MAX_RECORD_BYTES,
  MAX_SHOW_RESPONSE_BYTES,
  minted,
  SCAN,
  storedId,
  type IssueViews,
} from "./issue-read.ts";

const NAMESPACE = "forge/work";
const COMMENTS_ENVELOPE_HEADROOM = 4_096;
export const COMMENTS_PAGE_BYTES =
  MAX_SHOW_RESPONSE_BYTES - COMMENTS_ENVELOPE_HEADROOM;
const CURSOR_PATTERN = /^c:(work-\d+):([1-9]\d*)$/;
const encoder = new TextEncoder();

const comments = manifest.operations["issue.comments"];
if (
  comments.input !== "schemas/comments.input.json" ||
  comments.output !== "schemas/comments.output.json"
)
  throw new Error("issue.comments no longer declares its input and output");

let inputRegistry: SchemaRegistry | undefined;
let outputRegistry: SchemaRegistry | undefined;
const inputs = (): SchemaRegistry =>
  (inputRegistry ??= new SchemaRegistry([...SCHEMA_DOCUMENTS, CommentsInput]));
const outputs = (): SchemaRegistry =>
  (outputRegistry ??= new SchemaRegistry([
    ...SCHEMA_DOCUMENTS,
    CommentsOutput,
  ]));

export interface CommentsQuery {
  readonly id: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export function validateCommentsInput(input: unknown): CommentsQuery {
  if (inputs().validate("#", input).length > 0)
    throw fail(
      "INPUT_INVALID",
      "input must be { id, limit?, cursor? } with a valid issue id",
    );
  return input as CommentsQuery;
}

export function encodeCommentCursor(id: string, lastNumber: number): string {
  return `c:${id}:${lastNumber}`;
}

export function parseCommentCursor(cursor: string, expectedId: string): number {
  const match = CURSOR_PATTERN.exec(cursor);
  if (match === null || match[1] !== expectedId)
    throw fail("INPUT_INVALID", "Invalid comments cursor");
  const after = Number(match[2]);
  if (!Number.isSafeInteger(after) || after < 1)
    throw fail("INPUT_INVALID", "Invalid comments cursor");
  return after;
}

export function listComments(
  views: IssueViews,
  input: unknown,
  _now: number,
  prefix: string,
): { records: object[]; truncated?: true; cursor?: string } {
  configured(prefix);
  const query = validateCommentsInput(input);
  const id = storedId(query.id, prefix, minted(views.records));
  if (issueRecord(views, id) === undefined)
    throw fail("NOT_FOUND", `Issue ${query.id} was not found`);
  const after =
    query.cursor === undefined
      ? undefined
      : parseCommentCursor(query.cursor, id);
  const start = `comment:${id}:`;
  const range = [NAMESPACE, start, `comment:${id};`, MAX_SCAN_ROWS + 1];
  const sizes = views.records?.all(SCAN, range) ?? [];
  if (sizes.some((row) => Number(row.size) > MAX_RECORD_BYTES)) throw invalid();
  if (sizes.length > MAX_SCAN_ROWS)
    throw fail("UNAVAILABLE", "Issue comments are over their read budget");
  const ordered = sizes
    .map((row) => {
      const key = String(row.key);
      const n = Number(key.slice(start.length));
      if (!Number.isSafeInteger(n) || n < 1) throw invalid();
      return { key, n, size: Number(row.size) };
    })
    .toSorted((a, b) => a.n - b.n);
  const remaining =
    after === undefined ? ordered : ordered.filter((row) => row.n > after);
  const records: object[] = [];
  let bytes = 0;
  let lastNumber: number | undefined;
  let truncated = false;
  for (let index = 0; index < remaining.length; index++) {
    if (query.limit !== undefined && records.length >= query.limit) {
      truncated = true;
      break;
    }
    const row = remaining[index]!;
    const separator = records.length > 0 ? 1 : 0;
    if (
      records.length > 0 &&
      bytes + separator + row.size > COMMENTS_PAGE_BYTES
    ) {
      truncated = true;
      break;
    }
    const record = commentRecord(views, row.key);
    if (
      record === undefined ||
      record.namespace !== NAMESPACE ||
      record.key !== row.key
    )
      throw invalid();
    const next = separator + encoder.encode(canonicalJson(record)).length;
    if (records.length > 0 && bytes + next > COMMENTS_PAGE_BYTES) {
      truncated = true;
      break;
    }
    records.push(record);
    bytes += next;
    lastNumber = row.n;
  }
  const result = truncated
    ? {
        records,
        truncated: true as const,
        cursor: encodeCommentCursor(id, lastNumber!),
      }
    : { records };
  if (outputs().validate("#", result).length > 0) throw invalid();
  return result;
}
