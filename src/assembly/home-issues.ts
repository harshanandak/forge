import type { ListItemsOutput, TrackerItem } from "../generated/types.ts";
import { ForgeFailure } from "../contract/failure.ts";
import entry from "../blocks/work/entry.cts";

const pageSize = 100;
const maxPages = 50;
type Advisory = "issue.tree" | "issue.lint";
const refuse = (message: string, code = "UNAVAILABLE"): never => {
  throw new ForgeFailure({ code, message, retry: "never" });
};

export async function homeIssues(
  op: Advisory,
  input: unknown,
  config: unknown,
  read: (input: Record<string, unknown>) => Promise<ListItemsOutput>,
  show: (id: string) => Promise<TrackerItem>,
): Promise<Record<string, unknown>> {
  const rows: TrackerItem[] = [];
  let after: string | undefined;
  let previous = 0;
  for (let page = 0; page < maxPages; page++) {
    const result = await read({
      order: "id",
      limit: pageSize,
      ...(after ? { after } : {}),
    });
    if (result.items.length > pageSize || result.skipped?.length)
      refuse(
        "The home exceeded the issue page limit or skipped issues. The scan is incomplete.",
      );
    for (const row of result.items) {
      const number = Number(row.id.split("-").at(-1));
      if (!Number.isSafeInteger(number) || number <= previous)
        refuse(
          "The home returned issues out of id order. The scan is incomplete.",
        );
      previous = number;
      rows.push(row);
    }
    if (!result.truncated) {
      const prefix = rows[0]?.id.replace(/-\d+$/, "");
      const root = (input as { id?: string }).id;
      if (
        op === "issue.tree" &&
        root !== undefined &&
        root.toLowerCase().replace(/-\d+$/, "") !== prefix
      ) {
        const { id } = await show(root);
        input = { ...(input as object), id };
      }
      return analyze(op, input, config, rows, prefix);
    }
    if (!result.next || result.next === after || !result.items.length)
      refuse("The home truncated the issue scan without a usable cursor.");
    after = result.next;
  }
  return refuse(
    `Issue scan incomplete at the limit of ${maxPages} pages (${maxPages * pageSize} issues).`,
  );
}

function analyze(
  op: Advisory,
  input: unknown,
  config: unknown,
  rows: TrackerItem[],
  prefix: string | undefined,
) {
  const stored = (id: string) => id.replace(/^.*-/, "work-");
  const records = rows.map((row) => ({
    key: "issue:" + stored(row.id),
    revision: row.revision,
    updatedAt: row.updatedAt,
    value: {
      ...row,
      id: stored(row.id),
      dependsOn: row.dependsOn.map(stored),
      ...(row.parent ? { parent: stored(row.parent) } : {}),
    },
  }));
  records.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const byKey = new Map(records.map((record) => [record.key, record]));
  const root = (input as { id?: string }).id;
  if (root !== undefined) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*-\d+$/i.test(root))
      refuse("Invalid issue id.", "INPUT_INVALID");
    if (!byKey.has("issue:" + stored(root)))
      refuse(`Issue ${root} was not found`, "NOT_FOUND");
  }
  const state = {
    list: () => records,
    get: (key: string) => byKey.get(key),
    lease: () => undefined,
    acquire: () => refuse("The issue scan is read-only."),
  };
  const handlers = entry as unknown as Record<
    Advisory,
    (call: unknown) => Record<string, unknown>
  >;
  return handlers[op]({
    input,
    config: { ...(config as object), idPrefix: prefix },
    services: { state },
  });
}
