import {
  CONTEXT_CLASSIFICATIONS,
  CONTEXT_DOC_KINDS,
  CONTEXT_ID_PATTERN,
  type ContextClassification,
  type ContextDocKind,
} from "./types.ts";

export interface ContextFrontmatter {
  readonly id: string;
  readonly kind: ContextDocKind;
  readonly title: string;
  readonly status: string;
  readonly classification: ContextClassification;
  readonly links: readonly string[];
  readonly updated: string;
  readonly body: string;
}

export type FrontmatterParseResult =
  | { readonly ok: true; readonly value: ContextFrontmatter }
  | { readonly ok: false; readonly code: string; readonly message: string };

const UPDATED_PATTERN: RegExp =
  /^(?:\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8]))|(?:\d{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/;

const TITLE_MAX_LENGTH: number = 200;
const STATUS_MAX_LENGTH: number = 64;
const UPDATED_MAX_LENGTH: number = 64;
const LINKS_MAX_ITEMS: number = 64;

type FrontmatterValue = string | string[];

function invalid(message: string): FrontmatterParseResult {
  return { ok: false, code: "invalid-frontmatter", message };
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      return value.slice(1, -1);
    }
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

export function excerptFromBody(body: string, maxChars: number): string {
  const picked: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") {
      if (picked.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    picked.push(trimmed);
  }
  const text = picked.join(" ").replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars
    .slice(0, Math.max(0, maxChars - 1))
    .join("")
    .trimEnd()}…`;
}

export function parseContextFrontmatter(text: string): FrontmatterParseResult {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = source.split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== "---") {
    return {
      ok: false,
      code: "missing-frontmatter",
      message: "file does not start with a frontmatter fence",
    };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      close = i;
      break;
    }
  }
  if (close === -1) {
    return invalid("frontmatter fence is never closed");
  }
  const fields = new Map<string, FrontmatterValue>();
  let listKey: string | undefined;
  for (let i = 1; i < close; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    if (trimmed.startsWith("#")) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item !== null && listKey !== undefined) {
      const list = fields.get(listKey);
      if (Array.isArray(list)) list.push(unquote(item[1] ?? ""));
      continue;
    }
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line.trimEnd());
    if (pair === null) {
      return invalid(`cannot parse frontmatter line: ${trimmed}`);
    }
    const key = pair[1] ?? "";
    if (fields.has(key)) {
      return invalid(`duplicate frontmatter field "${key}"`);
    }
    const raw = (pair[2] ?? "").trim();
    if (raw === "") {
      fields.set(key, []);
      listKey = key;
      continue;
    }
    listKey = undefined;
    if (raw.startsWith("[")) {
      if (!raw.endsWith("]")) {
        return invalid(`frontmatter field "${key}" has an unclosed list`);
      }
      const inner = raw.slice(1, -1).trim();
      fields.set(
        key,
        inner === "" ? [] : inner.split(",").map((part) => unquote(part)),
      );
      continue;
    }
    fields.set(key, unquote(raw));
  }
  const scalars = new Map<string, string>();
  for (const key of ["id", "kind", "title", "status", "updated"] as const) {
    const value = fields.get(key);
    if (value === undefined || value === "") {
      return invalid(`frontmatter field "${key}" is required`);
    }
    if (Array.isArray(value)) {
      return invalid(`frontmatter field "${key}" must be a single value`);
    }
    scalars.set(key, value);
  }
  const id = scalars.get("id") ?? "";
  if (!CONTEXT_ID_PATTERN.test(id)) {
    return invalid(`frontmatter field "id" is not a valid doc id: ${id}`);
  }
  const kindRaw = scalars.get("kind") ?? "";
  if (!(CONTEXT_DOC_KINDS as readonly string[]).includes(kindRaw)) {
    return invalid(
      `frontmatter field "kind" must be one of ${CONTEXT_DOC_KINDS.join(", ")}: ${kindRaw}`,
    );
  }
  const title = scalars.get("title") ?? "";
  const status = scalars.get("status") ?? "";
  const updated = scalars.get("updated") ?? "";
  if (title.length > TITLE_MAX_LENGTH) {
    return invalid(
      `frontmatter field "title" exceeds ${TITLE_MAX_LENGTH} characters`,
    );
  }
  if (status.length > STATUS_MAX_LENGTH) {
    return invalid(
      `frontmatter field "status" exceeds ${STATUS_MAX_LENGTH} characters`,
    );
  }
  if (updated.length > UPDATED_MAX_LENGTH) {
    return invalid(
      `frontmatter field "updated" exceeds ${UPDATED_MAX_LENGTH} characters`,
    );
  }
  if (!UPDATED_PATTERN.test(updated)) {
    return invalid(
      `frontmatter field "updated" is not an ISO 8601 date: ${updated}`,
    );
  }
  let classification: ContextClassification = "internal";
  const classificationRaw = fields.get("classification");
  if (classificationRaw !== undefined) {
    if (Array.isArray(classificationRaw)) {
      return invalid('frontmatter field "classification" must be a value');
    }
    if (
      !(CONTEXT_CLASSIFICATIONS as readonly string[]).includes(
        classificationRaw,
      )
    ) {
      return invalid(
        `frontmatter field "classification" must be one of ${CONTEXT_CLASSIFICATIONS.join(", ")}: ${classificationRaw}`,
      );
    }
    classification = classificationRaw as ContextClassification;
  }
  const links: string[] = [];
  const linksRaw = fields.get("links");
  if (linksRaw !== undefined) {
    if (!Array.isArray(linksRaw)) {
      return invalid('frontmatter field "links" must be a list');
    }
    if (linksRaw.length > LINKS_MAX_ITEMS) {
      return invalid(
        `frontmatter field "links" exceeds ${LINKS_MAX_ITEMS} items`,
      );
    }
    const seen = new Set<string>();
    for (const link of linksRaw) {
      if (!CONTEXT_ID_PATTERN.test(link)) {
        return invalid(`frontmatter field "links" has an invalid id: ${link}`);
      }
      if (seen.has(link)) {
        return invalid(`frontmatter field "links" has a duplicate id: ${link}`);
      }
      seen.add(link);
      links.push(link);
    }
  }
  return {
    ok: true,
    value: {
      id,
      kind: kindRaw as ContextDocKind,
      title,
      status,
      classification,
      links,
      updated,
      body: lines.slice(close + 1).join("\n"),
    },
  };
}
