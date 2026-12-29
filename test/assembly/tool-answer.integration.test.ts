import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20000);
function writer() {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    import { toolAnswer } from "./src/assembly/tool-answer.ts";
    import { createInterface } from "node:readline";
    const data = "x".repeat(262145);
    console.log("ready");
    for await (const root of createInterface({input:process.stdin})) {
      console.log(toolAnswer({data},root).structuredContent.path ?? "lost");
    }
  `,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  return { child, next: async () => String((await lines.next()).value) };
}

for (const count of [0, 1, 20])
  test(
    "two processes save together with expired answers: " + count,
    async () => {
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), "writers-")));
      const pair = [writer(), writer()];
      const receive = () => Promise.all(pair.map((w) => w.next()));
      const failed: number[] = [];
      try {
        expect(await receive()).toEqual(["ready", "ready"]);
        for (let round = 0; round < 20; round++) {
          const root = join(base, String(round));
          const folder = join(root, "tool-answers");
          if (count) mkdirSync(folder, { recursive: true, mode: 0o700 });
          for (let i = 0; i < count; i++) {
            const path = join(folder, "answer-" + randomUUID() + ".json");
            writeFileSync(path, "{}", { mode: 0o600 });
            utimesSync(path, 1, 1);
          }
          for (const w of pair) w.child.stdin.write(root + "\n");
          const paths = await receive();
          if (paths.includes("lost")) failed.push(round);
          else {
            expect(new Set(paths).size).toBe(2);
            for (const path of paths)
              expect(
                readFileSync(join(root, path), "utf8") ===
                  JSON.stringify({ data: "x".repeat(262145) }),
              ).toBe(true);
          }
        }
        expect(failed.length).toBe(0);
      } finally {
        for (const w of pair) w.child.kill();
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
