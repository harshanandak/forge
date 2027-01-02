import {
  classify,
  normalizeForClassification,
  REDACTED,
} from "../../core/classify/classify.ts";

const rules = [
  ["I prefer", "Preference"],
  ["Always use", "Preference"],
  ["Decision:", "Decision"],
  ["We decided", "Decision"],
  ["Goal:", "Goal"],
  ["Fixed by", "Fix"],
  ["Root cause was", "Fix"],
] as const;

interface Candidate {
  kind: (typeof rules)[number][1];
  text: string;
  start: number;
  end: number;
  rule: string;
  redacted?: true;
}

interface Result {
  unreviewed: true;
  authority: "none";
  omitted: number;
  candidates: Candidate[];
}

const uncertain =
  /\b(?:no|not|never|none|neither|nor|nothing|without|against|avoid|except|unless|if|maybe|perhaps|possibly|probably|suppose|supposing|assuming|imagine|might|may|could|would|should|can|cannot|hypothetically|what|when|where|why|how|whether)\b/i;

export function extract(text: string, source = ""): Result {
  const { findings } = classify(text);
  const maskAll =
    (findings.length > 0 && normalizeForClassification(text) !== text) ||
    (source.length > 0 &&
      (classify(text + source).findings.length > 0 ||
        classify(source + text).findings.length > 0));
  const result: Result = {
    unreviewed: true,
    authority: "none",
    omitted: 0,
    candidates: [],
  };
  let offset = 0;
  let fence = "";
  let quote = "";
  let index = 0;
  for (const raw of text.split("\n")) {
    const start = offset;
    offset += raw.length + 1;
    const line = raw.trimEnd();
    if (fence) {
      if (line.trimStart().startsWith(fence) && /^ *(?:`+|~+)$/.test(line))
        fence = "";
      continue;
    }
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      fence = marker[1]!;
      continue;
    }
    const quoted = !!quote;
    if (
      !quote &&
      line.trimStart().startsWith("'") &&
      !line.trimStart().slice(1).includes("'")
    ) {
      quote = "'";
      continue;
    }
    for (const char of line) {
      if (char === quote) quote = "";
      else if (!quote && /["“‘«`]/.test(char))
        quote =
          char === "“" ? "”" : char === "‘" ? "’" : char === "«" ? "»" : char;
    }
    if (
      quoted ||
      quote ||
      !/^[a-z][a-z0-9 ,:=_+/@-]*[.!]?$/i.test(line) ||
      uncertain.test(line)
    )
      continue;
    const lower = line.toLowerCase();
    const match = rules.find(([prefix]) =>
      lower.startsWith(prefix.toLowerCase() + " "),
    );
    if (!match || !/^[a-z0-9]/i.test(line.slice(match[0].length + 1))) continue;
    if (line.length > 400 || result.candidates.length >= 20) {
      result.omitted++;
      continue;
    }
    const end = start + line.length;
    while (index < findings.length && findings[index]!.end <= start) index++;
    const hidden =
      maskAll || (index < findings.length && findings[index]!.start < end);
    result.candidates.push({
      kind: match[1],
      rule: match[0],
      start,
      end,
      text: hidden ? REDACTED : line,
      ...(hidden ? { redacted: true as const } : {}),
    });
  }
  return result;
}
