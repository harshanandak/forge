import { win32 } from "node:path";

const holder =
  /^([\w.() -]+?)\s+pid:\s*(\d+)\s+type:\s*(\w+)\s+(?:\([RWD-]+\)\s+)?[\da-f]+:\s+(.+)$/i;

function fixturePath(dir: string, path: string) {
  if (!win32.isAbsolute(path)) return "<other path>";
  const relative = win32.relative(dir, path);
  return win32.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith("..\\") ||
    /[:\r\n]/.test(relative)
    ? "<other path>"
    : relative || ".";
}

export function describeHandles(dir: string, output: string) {
  const rows: string[] = [];
  let unparsed = 0;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = holder.exec(line.trim());
    if (!match) {
      unparsed++;
      continue;
    }
    const [, name, pid, type, path] = match;
    rows.push([name, pid, type, fixturePath(dir, path!)].join(" "));
  }
  return [...rows, "Unparsed lines: " + unparsed].join("\n");
}
