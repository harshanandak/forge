import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { readJson } from "../ci/ci-record.ts";

type Job = { name: string; link: string };
type Log = Job & { text: string };
type Group = { name: string; status: string; jobs: Job[] };
const clean = (s: string) =>
  stripVTControlCharacters(s)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim();
const short = (s: string) => clean(s).slice(0, 160);
const path = (s: string) => s.replaceAll("\\", "/");

export function parse(
  text: string,
  onTest?: (name: string, text: string, path: string | null) => void,
) {
  const names = new Set<string>();
  let first = "",
    error = "",
    testFile = "",
    lint = "";
  const files: string[] = [];
  let remaining = 0;
  for (const raw of text.split("\n")) {
    const line = clean(raw.replaceAll("\t", " "))
      .replace(/^.*?\b\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "")
      .trim();
    if (!line) continue;
    first ||= line;
    const heading = /^(?:::group::|##\[group\])?(\S+\.test\.ts):$/.exec(line);
    if (heading) testFile = path(heading[1]!) + " > ";
    if (/^\d+ tests? (?:failed|skipped):|^Ran \d+ tests/.test(line))
      testFile = "";
    if (/\b(error|fatal|failed|failure|exception|panic)\b/i.test(line))
      error ||= line;
    const test = /^(?:\(fail\)|✖|×|not ok \d+ -)\s+(.+)/.exec(line);
    if (test) {
      const name = test[1]!.replace(
        /\s+(?:\[[\d.]+m?s\]|\([\d.]+m?s\)|# (?:SKIP|TODO).*)$/i,
        "",
      );
      const recap =
        !testFile && [...names].some((seen) => seen.endsWith(" > " + name));
      if (
        !recap &&
        !/^failing tests?:?$/.test(name) &&
        !/ # (?:SKIP|TODO)/i.test(line)
      ) {
        names.add(testFile + name);
        onTest?.(testFile + name, line, testFile.slice(0, -3) || null);
      }
    }
    if (/^.+\(\d+,\d+\): error TS\d+:/.test(line)) names.add(path(line));
    const location = /^at (.+:\d+:\d+)$/.exec(line);
    if (location && lint) names.add(path(location[1]!) + " " + lint);
    lint = /^(?:error|warn): (.+ {2}\S+)$/.exec(line)?.[1] ?? "";
    const count = /^(\d+) files? needs? formatting\./.exec(line);
    if (count) {
      const before = files.slice(-Number(count[1]));
      for (const file of before) names.add("format " + file);
      remaining = Number(count[1]) - before.length;
      files.length = 0;
    } else if (/^[^|]+\.\w+$/.test(line)) {
      if (remaining) {
        names.add("format " + path(line));
        remaining--;
      } else files.push(path(line));
    } else {
      files.length = 0;
      remaining = 0;
    }
  }
  return { names, error: error || first || "empty log" };
}

export function groupFailures(logs: Log[], main?: ReadonlySet<string>) {
  const groups = new Map<string, Group>();
  const seen = new Set<string>();
  const unknown: Group[] = [];
  for (const { text, name, link } of logs) {
    const job = { name: short(name), link: clean(link) };
    const result = parse(text);
    if (!result.names.size)
      unknown.push({
        name: short(result.error),
        status: "not recognised",
        jobs: [job],
      });
    for (const key of result.names) {
      const reference = JSON.stringify([key, name, link]);
      if (seen.has(reference)) continue;
      seen.add(reference);
      const status = main ? (main.has(key) ? "also on main" : "new") : "";
      const group: Group = groups.get(key) ?? { name: key, status, jobs: [] };
      group.jobs.push(job);
      groups.set(key, group);
    }
  }
  return [...groups.values(), ...unknown].sort(
    (a, b) => b.jobs.length - a.jobs.length,
  );
}

export function render(groups: Group[]) {
  const rows = groups
    .slice(0, 50)
    .map(({ name, status, jobs }) =>
      [
        status && "[" + status + "] ",
        short(name),
        " — ",
        jobs.map((j) => j.name + " " + j.link).join(", "),
      ].join(""),
    );
  if (groups.length > 50) rows.push(groups.length - 50 + " omitted");
  return rows.join("\n");
}

function logs(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile())
    .map(({ name }) => {
      const file = join(dir, name);
      return name.endsWith(".json")
        ? readJson<Log>(file)
        : {
            name,
            link: pathToFileURL(file).href,
            text: readFileSync(file, "utf8"),
          };
    });
}

if (import.meta.main) {
  const [, , dir, base] = process.argv;
  if (!dir)
    throw new Error(
      "Usage: bun tools/workflows/ci-failures.ts <failed-logs> [main-logs]",
    );
  const main = base
    ? new Set(logs(base).flatMap((job) => [...parse(job.text).names]))
    : undefined;
  console.log(render(groupFailures(logs(dir), main)));
}
