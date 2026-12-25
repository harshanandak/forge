import { hasDeviceCredential } from "./credential-shape.ts";
import { isCredentialName, secretShape } from "./secret-shape.ts";

const MASK = "[redacted]";
const SHOWN_LENGTH = 200;
const SCANNED_LENGTH = 4_096;
const URL_TEXT = /[a-z][a-z\d+.-]{0,30}:\/\/\S+/gi;
const URL_PARTS = /^([^:]+:\/\/)([^/?#\\]*)([^?#]*)(\?[^#]*)?(#.*)?$/;
const HOST = /^(?:\[[\da-f:.]*\]|[^:]*)(?::\d*)?$/i;
const LOGIN = /:[^\s@]{1,512}@\S/;
const AUTH_VALUE = /\bbearer\s+\S|\bbasic\s+[a-z\d+/]{8}/i;
const ASSIGNED_NAME =
  /([a-z][\w-]{0,64})["']?(?:\s{0,9}[:=](?!\/\/)\s{0,9}|(?<=(?:^|\s)--?[\w-]{1,65})\s{1,9})\S/gi;
const OPAQUE_WORD = /[A-Za-z0-9+_-]{20}/;

function readable(text: string): string {
  return text
    .replace(/%([\da-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, "");
}

function hasSecret(text: string, opaque: boolean): boolean {
  const plain = readable(text);
  if (!text.includes("://") && (plain.includes("://") || LOGIN.test(plain)))
    return true;
  return [text, plain].some(
    (form) =>
      secretShape(form) !== undefined ||
      hasDeviceCredential(form) ||
      AUTH_VALUE.test(form) ||
      [...form.matchAll(ASSIGNED_NAME)].some(([, name = ""]) =>
        isCredentialName(name),
      ) ||
      (opaque && OPAQUE_WORD.test(form)),
  );
}

function shownUrl(url: string, following: string, opaque: boolean) {
  const parts = URL_PARTS.exec(url);
  if (parts === null) return undefined;
  const [, scheme = "", authority = "", path = "", query, fragment] = parts;
  const at = authority.lastIndexOf("@");
  const host = authority.slice(at + 1);
  const login = at >= 0 || authority.includes(":");
  const after = url.slice(scheme.length + authority.length) + following;
  if (!HOST.test(host) || (login && after.includes("@"))) return undefined;
  const shownPath =
    host === "" && path !== ""
      ? MASK
      : path
          .split("/")
          .map((part) => (hasSecret(part, opaque) ? MASK : part))
          .join("/");
  return `${scheme}${at < 0 ? "" : `${MASK}@`}${host}${shownPath}${query ? `?${MASK}` : ""}${fragment ? `#${MASK}` : ""}`;
}

export function shownText(text: string, opaque: boolean): string {
  if (text.length > SCANNED_LENGTH) {
    const head = text.slice(0, SCANNED_LENGTH);
    return shownText(head, opaque) === head ? head : MASK;
  }
  let shown = "";
  let end = 0;
  const outside = (part: string): boolean => {
    shown += part;
    return !LOGIN.test(part);
  };
  for (const match of text.matchAll(URL_TEXT)) {
    const stop = match.index + match[0].length;
    const url = shownUrl(match[0], text.slice(stop), opaque);
    if (!outside(text.slice(end, match.index)) || url === undefined)
      return MASK;
    shown += url;
    end = stop;
  }
  return outside(text.slice(end)) && !hasSecret(shown, opaque) ? shown : MASK;
}

export function shownName(name: string): string {
  return shownText(name, false);
}

export function shownValue(
  value: unknown,
  names: readonly string[] = [],
): string {
  let left = SHOWN_LENGTH;
  const visit = (node: unknown, credential: boolean): unknown => {
    if (left < 0) return null;
    if (node === null || typeof node === "boolean") return node;
    if (Array.isArray(node))
      return node.map((child: unknown, index) => {
        const before: unknown = node[index - 1];
        const named =
          typeof before === "string" &&
          before.startsWith("-") &&
          isCredentialName(before);
        return visit(child, credential || named);
      });
    if (typeof node === "object")
      return Object.fromEntries(
        Object.entries(node).map(([key, child]) => {
          const name = left < 0 ? "" : shownName(key);
          left -= name.length;
          return [name, visit(child, credential || isCredentialName(key))];
        }),
      );
    if (credential && node !== undefined) return MASK;
    if (typeof node !== "string") return node;
    const text = shownText(node, true);
    left -= text.length;
    return text;
  };
  const shown = JSON.stringify(visit(value, names.some(isCredentialName)));
  if (shown === undefined) return "missing";
  if (shown === JSON.stringify(MASK)) return MASK;
  return shown.length <= SHOWN_LENGTH
    ? shown
    : `${shown.slice(0, SHOWN_LENGTH).replace(/[\uD800-\uDBFF]$/, "")}…`;
}
