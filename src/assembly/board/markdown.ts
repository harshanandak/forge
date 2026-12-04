type Container = "quote" | number;
const quote = /^ {0,3}> ?/;
const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )| |$)/;
const openingFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const closingFence = /^ {0,3}(`+|~+)[ \t]*$/;
const thematicBreak = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const atxHeading = /^ {0,3}#{1,6}(?: |$)/;
const setextUnderline = /^ {0,3}(?:=+|-+) *$/;

function expandTabs(line: string): string {
  let extra = 0;
  return line.replace(/\t/g, (_tab: string, index: number) => {
    const width = 4 - ((index + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}

function stripContainers(line: string, containers: readonly Container[]) {
  let count = 0;
  for (const container of containers) {
    if (container === "quote") {
      const prefix = quote.exec(line)?.[0];
      if (!prefix) break;
      line = line.slice(prefix.length);
    } else if (line.startsWith(" ".repeat(container))) {
      line = line.slice(container);
    } else if (line.trim()) {
      break;
    }
    count++;
  }
  return { line, count };
}

export function replaceOutsideCodeBlocks(
  text: string,
  replace: (prose: string) => string,
): string {
  let output = "";
  let offset = 0;
  let start = 0;
  let code: string | undefined;
  let paragraph = false;
  let containers: Container[] = [];
  for (const [raw, contentWithoutEnding = ""] of text.matchAll(
    /([^\r\n]*)(?:\r\n|[\r\n]|$)/g,
  )) {
    const end = offset + raw.length;
    const { line, count } = stripContainers(
      expandTabs(contentWithoutEnding),
      containers,
    );
    if (
      code === "indented" &&
      count === containers.length &&
      (!line.trim() || line.startsWith("    "))
    ) {
      offset = end;
      continue;
    }
    if (code && (code === "indented" || count !== containers.length)) {
      output += text.slice(start, offset);
      start = offset;
      code = undefined;
    }
    if (code) {
      if (closingFence.exec(line)?.[1]?.startsWith(code)) {
        output += text.slice(start, end);
        start = end;
        code = undefined;
      }
    } else {
      containers = containers.slice(0, count);
      let content = line;
      for (;;) {
        if (
          thematicBreak.test(content) ||
          (paragraph && setextUnderline.test(content))
        ) {
          break;
        }
        const quoted = quote.exec(content)?.[0];
        const prefix = quoted ?? item.exec(content)?.[0];
        if (!prefix) break;
        const padding = prefix.endsWith(" ") ? 0 : 1;
        containers.push(quoted ? "quote" : prefix.length + padding);
        content = content.slice(prefix.length);
        paragraph = false;
      }
      const fence = openingFence.exec(content);
      const candidate = fence?.[1];
      const indented: boolean =
        !paragraph && content.startsWith("    ") && Boolean(content.trim());
      if (
        indented ||
        (candidate &&
          (!candidate.startsWith("`") || !fence?.[2]?.includes("`")))
      ) {
        output += replace(text.slice(start, offset));
        start = offset;
        code = indented ? "indented" : candidate;
      }
      paragraph =
        !code &&
        Boolean(content.trim()) &&
        !atxHeading.test(content) &&
        !(paragraph && setextUnderline.test(content)) &&
        !thematicBreak.test(content);
    }
    offset = end;
  }
  const rest = text.slice(start);
  return output + (code ? rest : replace(rest));
}
