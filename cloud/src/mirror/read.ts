import ItemRef from "../../../src/blocks/work/schemas/ItemRef.json" with { type: "json" };
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { isObject } from "../../../src/core/config/pointer.ts";
import { validateCommentsInput } from "../issue-comments.ts";
import { MAX_SCAN_BYTES, MAX_SCAN_ROWS } from "../issue-list.ts";
import * as issue from "../issue-read.ts";
import * as v3 from "../v3-reads.ts";
import type { Storage } from "./store.ts";

export type ReadCommand = { op: string; input: unknown };
const bad = () => issue.fail("INPUT_INVALID", "Invalid mirror read");
const unavailable = () =>
  issue.fail("UNAVAILABLE", "Mirror read exceeds budget");
const root = "forge/work/";
const minted = () => false;
export function mirrorRead(
  { sql }: Storage,
  prefix = "",
  { op, input }: ReadCommand,
) {
  const now = Date.now();
  const error = (code: string, message: string, status: number) =>
    Response.json({ error: { code, message } }, { status });
  const state = sql
    .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='state'")
    .toArray().length
    ? sql.exec("SELECT * FROM state LIMIT 1").toArray()[0]
    : undefined;
  if (state?.deleted != null)
    return error("MIRROR_DELETED", "Mirror deleted", 410);
  if (!state?.published)
    return error("MIRROR_UNPUBLISHED", "Nothing published yet", 503);
  const { generation, observed, published, heldBack, excluded } = state;
  const age = Math.max(0, now - Number(observed)),
    stale = age > 300000;
  const claims: Record<string, string> = {};
  const mirror = {
    generation,
    observed,
    published,
    heldBack,
    excluded,
    age,
    stale,
    claims: stale ? "unknown" : claims,
    ...(stale &&
    (op === "issue.ready" || (isObject(input) && input.ready === true))
      ? { mayIncludeClaimed: true }
      : {}),
  };
  try {
    issue.configured(prefix);
    if (!isObject(input)) throw bad();
    const query = { ...input };
    const field = op === "issue.comments" ? "cursor" : "after";
    const cursor = query[field];
    const tag = Number(generation) + "/";
    if (typeof cursor === "string") {
      if (!cursor.startsWith(tag))
        return error(
          "MIRROR_GENERATION_CHANGED",
          "Generation changed. Start over.",
          409,
        );
      query[field] = cursor.slice(tag.length);
    }
    function rows(kind: string, start: string, end?: string) {
      const where =
        end === undefined
          ? "collection=? AND key=?"
          : "collection=? AND key>=? AND key<? ORDER BY key LIMIT ?";
      const args =
        end === undefined
          ? [kind, root + start]
          : [kind, root + start, root + end, MAX_SCAN_ROWS + 1];
      const select =
        "SELECT key,revision,CASE WHEN SUM(length(CAST(body AS BLOB))) OVER (ORDER BY key)<=? THEN body END AS body FROM live WHERE ";
      return sql
        .exec(select + where, MAX_SCAN_BYTES, ...args)
        .toArray()
        .map(({ key, body, revision }, index) => {
          if (index >= MAX_SCAN_ROWS || typeof body !== "string")
            throw unavailable();
          const data = issue.parseBody(body, issue.MAX_RECORD_BYTES);
          return {
            key: String(key).slice(root.length),
            revision: Number(revision),
            data,
            size: new TextEncoder().encode(body).length,
          };
        });
    }
    function lease(id: string) {
      if (stale) return;
      const subject = "issue:" + id;
      const data = rows("lease", "lease/" + subject)[0]?.data;
      if (
        data &&
        (data.subject !== subject || typeof data.expiresAt !== "string")
      )
        throw issue.invalid();
      if (issue.holds(data, now))
        claims[issue.shownId(id, prefix)] = new Date(
          String(data?.expiresAt),
        ).toISOString();
      return data;
    }
    function result() {
      if (["issue.list", "issue.ready", "issue.blocked"].includes(op)) {
        const page = v3.issuePage(
          {
            anonymous: true,
            minted,
            lease,
            updated: (row) => row.updatedAt!,
            rows: () =>
              rows("issue", "issue:", "issue;").map(
                ({ key, revision, data, size }) => {
                  const id = key.slice(6),
                    { value, updatedAt } = data;
                  if (!isObject(value) || typeof updatedAt !== "string")
                    throw issue.invalid();
                  return {
                    id,
                    key,
                    revision,
                    value,
                    size,
                    updatedAt,
                    numericId: Number(id.slice(5)),
                    stored: v3.storedOf(id, value),
                  };
                },
              ),
          },
          query,
          now,
          prefix,
          op === "issue.blocked" ? "blocked" : undefined,
          op === "issue.ready",
        );
        const shown = new Set(page.items.map((item) => item.id));
        for (const id of Object.keys(claims))
          if (!shown.has(id)) delete claims[id];
        if (page.next) page.next = tag + page.next;
        return page;
      }
      if (!["issue.show", "issue.comments", "issue.links"].includes(op))
        throw bad();
      const comments =
        op === "issue.comments" ? validateCommentsInput(query) : undefined;
      if (!comments && issue.schemas().validate(ItemRef.$ref, query).length)
        throw bad();
      const id = issue.storedId(String(query.id), prefix, minted);
      const row = rows("issue", "issue:" + id)[0];
      if (!row) throw issue.fail("NOT_FOUND", "Issue was not found");
      if (op === "issue.show") {
        lease(id);
        const record = {
          ...row.data,
          namespace: "forge/work",
          key: row.key,
          revision: row.revision,
        };
        return issue.shownItem(record, id, undefined, now, prefix);
      }
      const kind = comments ? "comment" : "link",
        start = kind + ":" + id;
      const slots = rows(kind, start + ":", start + ";")
        .map(({ key, data }) => {
          if (!isObject(data.value)) throw issue.invalid();
          const n = Number(key.slice(start.length + 1));
          return {
            n,
            key: id.slice(5) + "." + n,
            value: { ...data.value, updatedAt: data.updatedAt },
          };
        })
        .sort((a, b) => a.n - b.n);
      if (!comments)
        return v3.linkPage(
          id,
          slots.map(({ n, key, value }) => ({
            n,
            stored: v3.linkSlot("l" + key, value),
          })),
        );
      const map = new Map(
        slots.map(({ n, key, value }) => [n, v3.commentSlot("c" + key, value)]),
      );
      const page = v3.commentPage(id, comments, [...map.keys()], (n) =>
        map.get(n)!,
      );
      if (page.cursor) page.cursor = tag + page.cursor;
      return page;
    }
    const body = JSON.stringify({ result: result(), mirror });
    if (new TextEncoder().encode(body).length > issue.MAX_SHOW_RESPONSE_BYTES)
      throw unavailable();
    return new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    if (!(e instanceof ForgeFailure)) throw e;
    for (const id of Object.keys(claims)) delete claims[id];
    const { code } = e.error;
    const status =
      code === "INPUT_INVALID" ? 400 : code === "NOT_FOUND" ? 404 : 503;
    return Response.json({ error: e.error, mirror }, { status });
  }
}
