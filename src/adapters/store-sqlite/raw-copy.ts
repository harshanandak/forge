import { readRawStore } from "./file-ops.ts";

const [path = "", copy] = process.argv.slice(2);
let reply: { head?: string; code?: string };
try {
  reply = { head: readRawStore(path, copy) };
} catch (error) {
  const code = String((error as NodeJS.ErrnoException).code);
  reply =
    copy === undefined && code === "ENOENT" ? { head: "missing" } : { code };
}
process.stdout.write(JSON.stringify(reply));
