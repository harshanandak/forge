import { requireReport } from "../registration.ts";
import {
  isCredentialName,
  secretShape,
} from "../blocks/agent-config/secrets.ts";

interface LocalFacts {
  readonly hosts: readonly string[];
  readonly users: readonly string[];
  readonly homes: readonly string[];
}

type Result =
  { ok: true; text: string } | { ok: false; reason: "invalid" | "residual" };
const limit = 1048576;
const ipv4 = /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/;
const ipv6 = /::|(?:[a-f\d]{1,4}:){7}[a-f\d]{1,4}/i;
const domain = /[\p{L}\p{M}\p{N}_-]\.\p{L}/u;
const forgeNames = new Set(["doctor.run", "check.runtime.version"]);

function normalize(text: string) {
  return requireReport()
    .normalizeReportText(text)
    .replace(/\\+/g, "/")
    .toLowerCase();
}

export function redactDoctorReport(
  report: unknown,
  facts: LocalFacts,
  allowedNames: ReadonlySet<string> = forgeNames,
): Result {
  try {
    let remaining = limit;
    function charge(size: number) {
      remaining -= size;
      if (remaining < 0) throw Error();
    }
    const labels = [...facts.hosts, ...facts.users, ...facts.homes]
      .map(normalize)
      .filter(Boolean);
    const credentials = new Set<string>();
    const masks = new Map<string, string>();
    const active = new Set<object>();
    function sensitive(text: string) {
      if (text.length > 8192) throw Error();
      const normalized = normalize(text);
      return (
        [text, requireReport().normalizeReportText(text), normalized].some(
          (form) =>
            secretShape(form) !== undefined ||
            ipv4.test(form) ||
            ipv6.test(form) ||
            (domain.test(form) && !allowedNames.has(text)),
        ) ||
        labels.some((label) => normalized.includes(label)) ||
        (requireReport().redactReport(text, []).includes("[redacted]") &&
          text.trim() !== "")
      );
    }
    function clean(text: string, confidential = false) {
      charge(JSON.stringify(text).length);
      if (confidential && text) credentials.add(normalize(text));
      if (!confidential && !masks.has(text) && !sensitive(text)) return text;
      const mask = masks.get(text) ?? `[hidden-${masks.size + 1}]`;
      masks.set(text, mask);
      return mask;
    }
    function visit(value: unknown, confidential = false): unknown {
      charge(1);
      if (typeof value === "string") return clean(value, confidential);
      if (
        value === null ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) {
        charge(JSON.stringify(value).length);
        return confidential ? clean(String(value), true) : value;
      }
      if (typeof value !== "object" || active.has(value)) throw Error();
      active.add(value);
      const array = Array.isArray(value);
      const proto: unknown = Object.getPrototypeOf(value);
      if (!array && proto !== null && proto !== Object.prototype) throw Error();
      const entries: Record<string, unknown> = Object.create(null) as Record<
        string,
        unknown
      >;
      const items: unknown[] = [];
      for (const key of Reflect.ownKeys(value)) {
        if (array && key === "length") continue;
        if (typeof key !== "string") throw Error();
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !("value" in descriptor)) throw Error();
        if (array) {
          if (key !== String(items.length)) throw Error();
          items.push(visit(descriptor.value, confidential));
        } else {
          charge(1);
          let name = clean(key, confidential);
          while (Object.hasOwn(entries, name)) name += "#";
          entries[name] = visit(
            descriptor.value,
            confidential || isCredentialName(normalize(key)),
          );
        }
      }
      active.delete(value);
      if (array && items.length !== value.length) throw Error();
      return array ? items : entries;
    }
    const initial = visit(report);
    for (const credential of credentials) labels.push(credential);
    remaining = limit;
    const text = JSON.stringify(masks.size ? visit(report) : initial);
    if (text.length > limit) throw Error();
    const normalized = normalize(text);
    let residual = [
      text,
      requireReport().normalizeReportText(text),
      normalized,
    ].some((form) => secretShape(form) !== undefined);
    for (const credential of credentials) {
      if (normalized.includes(credential))
        return { ok: false, reason: "residual" };
    }
    JSON.parse(text, (_key: string, value: unknown) => {
      if (sensitive(_key) || (typeof value === "string" && sensitive(value)))
        residual = true;
      return value;
    });
    if (residual) return { ok: false, reason: "residual" };
    return { ok: true, text };
  } catch {
    return {
      ok: false,
      reason: "invalid",
    };
  }
}
