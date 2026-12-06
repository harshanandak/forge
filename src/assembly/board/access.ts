import { isChannelPath } from "./store.ts";
import type { BoardCaller, BoardPermission } from "./routes.ts";

export class ScopeInvalid extends Error {}

const order: readonly BoardPermission[] = [
  "read",
  "post",
  "react",
  "label",
  "sync",
  "manage",
];
const implied: Record<BoardPermission, readonly BoardPermission[]> = {
  read: [],
  post: [],
  react: ["read"],
  label: ["read"],
  sync: ["read"],
  manage: ["read", "post", "react", "label", "sync"],
};
const empty = new Set<BoardPermission>();
const rank = (permission: BoardPermission): number => order.indexOf(permission);

type Entry = [string, Set<BoardPermission>];

function parsePattern(text: string): void {
  if (text === "*") return;
  const path = text.endsWith("/") ? text.slice(0, -1) : text;
  if (text.includes("*") || !isChannelPath(path))
    throw new ScopeInvalid(`invalid channel pattern ${text || "(empty)"}`);
}

export function parseScopeCan(
  header: string,
): Record<string, ReadonlyArray<BoardPermission> | "all"> {
  if (header.length > 4000)
    throw new ScopeInvalid("x-board-can is longer than 4000 characters");
  const entries = header
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) throw new ScopeInvalid("x-board-can is empty");
  const out: Record<string, ReadonlyArray<BoardPermission> | "all"> = {};
  for (const entry of entries) {
    const split = entry.indexOf("=");
    if (split < 0)
      throw new ScopeInvalid(`x-board-can entry needs =: ${entry}`);
    const pattern = entry.slice(0, split).trim();
    const list = entry.slice(split + 1).trim();
    if (Object.hasOwn(out, pattern))
      throw new ScopeInvalid(`x-board-can lists ${pattern} twice`);
    parsePattern(pattern);
    out[pattern] =
      list === "all"
        ? "all"
        : ((list === ""
            ? []
            : list.split(",").map((part) => part.trim())) as BoardPermission[]);
  }
  return out;
}

function expand(
  grant: ReadonlyArray<BoardPermission> | "all",
): Set<BoardPermission> {
  const out = new Set<BoardPermission>();
  const add = (permission: BoardPermission) => {
    if (out.has(permission)) return;
    out.add(permission);
    for (const next of implied[permission]) add(next);
  };
  for (const permission of grant === "all" ? order : grant) {
    if (!order.includes(permission))
      throw new ScopeInvalid(`x-board-can: unknown permission ${permission}`);
    add(permission);
  }
  return out;
}

function covering(
  rules: Entry[],
  channel: string,
  includeExact: boolean,
): Set<BoardPermission> {
  if (includeExact)
    for (const [name, permissions] of rules)
      if (name === channel) return permissions;
  let found = rules.find(([name]) => name === "*")?.[1] ?? empty;
  let length = -1;
  for (const [name, permissions] of rules) {
    if (!name.endsWith("/")) continue;
    const path = name.slice(0, -1);
    if (
      (channel === path || channel.startsWith(`${path}/`)) &&
      path.length > length
    ) {
      found = permissions;
      length = path.length;
    }
  }
  return found;
}

function at(rules: Entry[], name: string): Set<BoardPermission> {
  if (name === "*") return rules.find(([rule]) => rule === "*")?.[1] ?? empty;
  return covering(
    rules,
    name.endsWith("/") ? name.slice(0, -1) : name,
    !name.endsWith("/"),
  );
}

function summary(
  rules: Entry[],
): Record<string, ReadonlyArray<BoardPermission>> {
  const kept = rules.filter(([name, permissions]) => {
    if (name === "*") return permissions.size > 0;
    const senior = name.endsWith("/")
      ? covering(
          rules.filter(([rule]) => rule !== name),
          name.slice(0, -1),
          false,
        )
      : covering(rules, name, false);
    return (
      permissions.size !== senior.size ||
      [...senior].some((permission) => !permissions.has(permission))
    );
  });
  kept.sort(([a], [b]) =>
    a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b),
  );
  const out: Record<string, ReadonlyArray<BoardPermission>> = {};
  for (const [name, permissions] of kept)
    out[name] = [...permissions].sort((a, b) => rank(a) - rank(b));
  return out;
}

export function scopeCaller(caller: BoardCaller, header: string): BoardCaller {
  const scope = Object.entries(parseScopeCan(header)).map(
    ([name, grant]) => [name, expand(grant)] as Entry,
  );
  const from = Object.entries(caller.me.can).map(([name, grant]) => {
    parsePattern(name);
    return [name, expand(grant)] as Entry;
  });
  const names = new Set<string>(["*"]);
  for (const [name] of [...scope, ...from]) names.add(name);
  const narrowed = [...names].map((name) => {
    const theirs = at(scope, name);
    const ours = [...at(from, name)].filter((permission) =>
      theirs.has(permission),
    );
    return [name, new Set(ours)] as Entry;
  });
  const can = summary(narrowed);
  return {
    ...caller,
    me: { ...caller.me, can },
    allows: (permission, channel) =>
      covering(narrowed, channel, true).has(permission),
  };
}
