import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { TABLES } from "../cloud/conformance/digest.ts";
import type { Tables } from "../cloud/conformance/max-source.ts";
import { expectedImage, imageSequence } from "../cloud/conformance/restored.ts";
import { stopWindowOf } from "../cloud/conformance/stop-live.ts";
import { limitsFrom, parseDump, type Page } from "../cloud/src/dump.ts";
import { nodeProjectFiles } from "../src/adapters/fs/project-files.ts";
import {
  practiceComparisonRefusal,
  verifyPracticeReadback,
  type PracticeComparison,
} from "./practice-compare.ts";

const limits = limitsFrom({});
function* pages(folder: string) {
  const files = nodeProjectFiles(resolve(folder), { strict: true });
  const sequence = imageSequence();
  let bytes = 0;
  const counts = new Map<string, number>();
  for (const name of readdirSync(folder).sort()) {
    const data = files.read(name, 2 * limits.pageBytes);
    bytes += data.byteLength;
    if (bytes > 8 * limits.maxBytes) throw new Error();
    const page = parseDump(new TextDecoder().decode(data));
    if (!("page" in page)) throw new Error();
    sequence(page);
    for (const table of TABLES) {
      const count = (counts.get(table) ?? 0) + page.tables[table]!.length;
      if (count > limits.maxRows) throw new Error();
      counts.set(table, count);
    }
    yield page;
  }
  sequence();
}

async function collect(input: Iterable<Page> | AsyncIterable<Page>) {
  const tables = Object.fromEntries(TABLES.map((t) => [t, []])) as Tables;
  for await (const page of input)
    for (const table of TABLES) {
      const rows = tables[table]!;
      if (rows.length + page.tables[table]!.length > limits.maxRows)
        throw new Error();
      rows.push(...page.tables[table]!);
    }
  return tables;
}

function report({ tables, failure }: PracticeComparison) {
  if (!failure) return { tables };
  const { table, key, reason } = failure;
  const safe =
    key &&
    ((table === "state_events" && /^\d{1,16}$/.test(key[0]!)) ||
      (table === "state_records" &&
        key[0] === "forge/work" &&
        key[1] === "lane-control:global"));
  const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return {
    tables,
    failure: { table, key: safe ? key : ["sha256:" + digest], reason },
  };
}

async function main(source: string, target: string, raw: string) {
  const window = stopWindowOf(
    { stopWindow: JSON.parse(raw) as unknown },
    Infinity,
  )!;
  if (window[0] < 0 || window[1] > 8.64e15) throw new Error();
  const actual = await collect(pages(target));
  const events = actual.state_events!;
  const expected = await collect(
    expectedImage(
      pages(source),
      (db) => {
        const high = Number(
          db.get("SELECT MAX(sequence) AS n FROM state_events")!.n,
        );
        const event = events[high];
        if (event?.sequence === high + 1) {
          try {
            const { at } = JSON.parse(String(event.body)) as { at: unknown };
            const time = typeof at === "string" ? Date.parse(at) : NaN;
            if (window[0] <= time && time <= window[1]) return time;
          } catch {
            return window[0];
          }
        }
        return window[0];
      },
      () => {},
    ),
  );
  try {
    console.log(
      JSON.stringify(report(verifyPracticeReadback(expected, actual, window))),
    );
  } catch (error) {
    const result = practiceComparisonRefusal(error)
      .observed as PracticeComparison;
    if (!result.tables || !result.failure?.table) throw error;
    console.log(JSON.stringify(report(result)));
    process.exitCode = 1;
  }
}

try {
  if (process.argv.length !== 5) throw new Error();
  await main(process.argv[2]!, process.argv[3]!, process.argv[4]!);
} catch {
  console.error("Invalid dump pages or stopWindow");
  process.exitCode = 2;
}
