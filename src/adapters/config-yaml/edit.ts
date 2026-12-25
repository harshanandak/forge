import { isMap, isNode, isScalar, isSeq, parseDocument } from "./yaml.ts";
import { canonicalJson, isObject } from "../../core/config/pointer.ts";
import type { ConfigTextEdit } from "../../ports/config-codec.ts";

/** Protected lines must survive in order, including repeated lines and their endings. */
function lostLines(
  before: string,
  after: string,
  allowed: ReadonlySet<number>,
): boolean {
  const a = before.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [],
    b = after.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    if (allowed.has(i)) continue;
    while (j < b.length && a[i] !== b[j]) j++;
    if (j === b.length) return true;
    j++;
  }
  return false;
}

export function editText(
  original: string,
  edits: readonly ConfigTextEdit[],
): { text: string; formattingLost: boolean } {
  if (edits.length === 0) return { text: original, formattingLost: false };
  const input = original.replace(/\r\n|\r/g, "\n");
  const doc = parseDocument(input, { logLevel: "error" });
  const refuseAliases = { maxAliasCount: 0 };
  doc.toJS(refuseAliases);
  const allowed = new Set<number>();
  const lineStarts = [0];
  for (let i = 0; i < input.length; i++)
    if (input[i] === "\n") lineStarts.push(i + 1);
  const line = (offset: number) => {
    let low = 0,
      high = lineStarts.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (lineStarts[mid]! <= offset) low = mid;
      else high = mid;
    }
    return low;
  };
  const keyName = (key: unknown): string => {
    if (isScalar(key)) {
      if (key.value === null) return "";
      if (
        typeof key.value === "string" ||
        typeof key.value === "number" ||
        typeof key.value === "boolean"
      )
        return String(key.value);
    }
    const alone = Object.assign(doc.createNode({}), {
      items: [doc.createPair(key, null)],
    });
    return Object.keys(alone.toJS(doc) as object).join();
  };
  const resolvePath = (path: readonly (string | number)[]): unknown[] => {
    const resolved: unknown[] = [];
    let cur: unknown = doc.contents;
    for (const segment of path) {
      if (isMap(cur)) {
        const matches = cur.items.filter(
          (p) => keyName(p.key) === String(segment),
        );
        const pair = matches.length === 1 ? matches[0] : undefined;
        resolved.push(pair ? pair.key : segment);
        cur = pair ? pair.value : cur.get(segment, true);
      } else {
        resolved.push(segment);
        cur = isSeq(cur) ? cur.get(segment, true) : undefined;
      }
    }
    return resolved;
  };
  // Capture ranges before mutation; deleting a pair includes its key and inline comment.
  for (const raw of edits.flatMap((e) =>
    e.from ? [e.from, e.path] : [e.path],
  )) {
    const path = resolvePath(raw);
    const node = doc.getIn(path, true);
    const parent = doc.getIn(path.slice(0, -1), true);
    const key = path.at(-1);
    const pair =
      isMap(parent) && path.length > 0
        ? parent.items.find(
            (p) => p.key === key || (isScalar(p.key) && p.key.value === key),
          )
        : undefined;
    const start = isNode(pair?.key)
      ? pair.key.range?.[0]
      : isNode(node)
        ? node.range?.[0]
        : undefined;
    const valueEnd = isNode(node) ? node.range?.[1] : undefined;
    const end =
      valueEnd === undefined
        ? undefined
        : input[valueEnd - 1] === "\n"
          ? valueEnd
          : input.indexOf("\n", valueEnd) < 0
            ? input.length
            : input.indexOf("\n", valueEnd) + 1;
    if (start !== undefined && end !== undefined) {
      const last = line(Math.max(start, end - 1));
      for (let n = line(start); n <= last; n++) allowed.add(n);
    }
  }
  const jsonOf = (n: unknown) => canonicalJson(isNode(n) ? n.toJS(doc) : n);
  const reuse = (previous: unknown, value: unknown): unknown => {
    if (!isNode(previous)) return doc.createNode(value);
    if (jsonOf(previous) === canonicalJson(value)) return previous;
    if ("items" in previous && previous.items.length > 0) {
      if (isMap(previous) && isObject(value)) {
        const added = new Map(Object.entries(value));
        previous.items = previous.items.filter((pair) => {
          const key = keyName(pair.key);
          if (!added.has(key)) return false;
          pair.value = reuse(pair.value, added.get(key));
          return added.delete(key);
        });
        for (const [k, v] of added) previous.items.push(doc.createPair(k, v));
        return previous;
      }
      if (!isMap(previous) && Array.isArray(value)) {
        const items = previous.items;
        const unused: (string | undefined)[] = items.map(jsonOf);
        let next = 0;
        previous.items = value.map((item: unknown) => {
          const wanted = canonicalJson(item);
          const ahead = unused.indexOf(wanted, next);
          const at = ahead < 0 ? unused.indexOf(wanted) : ahead;
          if (at < 0) return doc.createNode(item);
          unused[at] = undefined;
          next = at + 1;
          return items[at];
        });
        return previous;
      }
    }
    const node = doc.createNode(value);
    if (previous.comment !== undefined) node.comment = previous.comment;
    if (previous.commentBefore !== undefined)
      node.commentBefore = previous.commentBefore;
    if (previous.spaceBefore !== undefined)
      node.spaceBefore = previous.spaceBefore;
    if (isScalar(previous) && isScalar(node) && previous.type !== undefined)
      node.type = previous.type;
    return node;
  };
  for (const edit of edits) {
    const from = edit.from ? resolvePath(edit.from) : undefined;
    const previous = doc.getIn(from ?? resolvePath(edit.path), true);
    if (from) doc.deleteIn(from);
    if (!Object.hasOwn(edit, "value")) {
      doc.deleteIn(resolvePath(edit.path));
      continue;
    }
    const node = reuse(previous, edit.value);
    // A bare `check:` is a scalar null, so replace scalar ancestors before setIn.
    for (let n = 1; n < edit.path.length; n++) {
      const path = resolvePath(edit.path.slice(0, n)),
        old = doc.getIn(path, true);
      if (isScalar(old)) {
        const map = doc.createNode({});
        if (old.comment !== undefined) map.commentBefore = old.comment;
        doc.setIn(path, map);
      }
    }
    doc.setIn(resolvePath(edit.path), node);
  }
  const indent = /^ +(?![ #])/m.exec(input)?.[0].length ?? 2;
  let text = doc.toString({ indent, lineWidth: 0, collectionStyle: "any" });
  if (input.trim() === "") text = input + text;
  if (original.startsWith("\uFEFF")) text = "\uFEFF" + text;
  if (original.includes("\r\n")) text = text.replaceAll("\n", "\r\n");
  else if (original.includes("\r")) text = text.replaceAll("\n", "\r");
  const formattingLost = lostLines(original, text, allowed);
  return { text, formattingLost };
}
