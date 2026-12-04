type Container = "quote" | number;
const quote = /^ {0,3}>[ \t]?/;
const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/;
const openingFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const closingFence = /^ {0,3}(`+|~+)[ \t]*$/;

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

export function replaceOutsideFences(
  text: string,
  replace: (prose: string) => string,
): string {
  let output = "";
  let offset = 0;
  let start = 0;
  let marker: string | undefined;
  let containers: Container[] = [];
  for (const raw of text.split("\n")) {
    const end = offset + raw.length + 1;
    const { line, count } = stripContainers(raw.replace(/\r$/, ""), containers);
    if (marker && count !== containers.length) {
      output += text.slice(start, offset);
      start = offset;
      marker = undefined;
    }
    if (marker) {
      if (closingFence.exec(line)?.[1]?.startsWith(marker)) {
        output += text.slice(start, end);
        start = end;
        marker = undefined;
      }
    } else {
      containers = containers.slice(0, count);
      let content = line;
      for (;;) {
        const quoted = quote.exec(content)?.[0];
        const prefix = quoted ?? item.exec(content)?.[0];
        if (!prefix) break;
        containers.push(quoted ? "quote" : prefix.length);
        content = content.slice(prefix.length);
      }
      const fence = openingFence.exec(content);
      const candidate = fence?.[1];
      if (
        candidate &&
        (!candidate.startsWith("`") || !fence?.[2]?.includes("`"))
      ) {
        output += replace(text.slice(start, offset));
        start = offset;
        marker = candidate;
      }
    }
    offset = end;
  }
  const rest = text.slice(start);
  return output + (marker ? rest : replace(rest));
}
