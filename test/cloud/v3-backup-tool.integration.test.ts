import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

const timeout = 30_000;
type Backup = {
  manifest: Record<string, unknown>;
  pin: string;
  pages: { id: string; body: string }[];
};
type Tool = {
  readonly pageRequest: (backup: Backup, page: number) => string;
};
const toolPath = "../../cloud/scripts/v3-backup.mjs";
const tool = () => import(toolPath) as Promise<Tool>;

test(
  "page requests are canonical and byte-identical across node processes",
  async () => {
    const { pageRequest } = await tool();
    const exported: Backup = {
      manifest: { z: 1, head: 0, a: 2 },
      pin: `sha256:${"0".repeat(64)}`,
      pages: [
        { id: "directory:0", body: "[]" },
        { id: "snapshot:0", body: "" },
        { id: "transcript:0", body: "[]" },
      ],
    };
    const zero = pageRequest(exported, 0);
    const one = pageRequest(exported, 1);
    expect(zero).toBe(pageRequest(exported, 0));
    expect(one).toBe(pageRequest(exported, 1));
    expect(zero).toBe(
      '{"body":"[]","id":"directory:0","manifest":{"a":2,"head":0,"z":1},"page":0}',
    );
    expect(one).toBe('{"body":"","id":"snapshot:0","page":1}');
    const href = new URL("../../cloud/scripts/v3-backup.mjs", import.meta.url)
      .href;
    const program = `const tool = await import(${JSON.stringify(href)}); process.stdout.write(tool.pageRequest(${JSON.stringify(exported)}, 0));`;
    const outputs = [0, 1].map(() => {
      const run = spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", program],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      return run.stdout;
    });
    expect(outputs).toEqual([zero, zero]);
  },
  timeout,
);

const cli = (args: string[]) =>
  spawnSync(
    "node",
    [
      fileURLToPath(
        new URL("../../cloud/scripts/v3-backup.mjs", import.meta.url),
      ),
      ...args,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
const secret = "Zq7Xw9Kp2Vm4Rt8Yb3Nc5";
const windows = (text: string, size: number) =>
  Array.from({ length: Math.max(0, text.length - size + 1) }, (_, i) =>
    text.slice(i, i + size),
  );

for (const [name, content] of [
  ["an interior newline", Buffer.from(`${secret}\n${secret}`, "utf8")],
  ["a NUL", Buffer.from(`${secret}\0${secret}`, "utf8")],
  ["UTF-16 encoding", Buffer.from(`\ufeff${secret}`, "utf16le")],
  ["a space", Buffer.from(`${secret} ${secret}`, "utf8")],
] as const)
  test(
    `the backup tool never prints a token file with ${name}`,
    () => {
      const dir = mkdtempSync(join(tmpdir(), "v3-backup-"));
      try {
        const tokenFile = join(dir, "token");
        writeFileSync(tokenFile, content);
        const run = cli([
          "export",
          "a",
          join(dir, "out.json"),
          "--url",
          "http://127.0.0.1:1",
          "--token-file",
          tokenFile,
        ]);
        expect(run.status).not.toBe(0);
        expect(run.stderr.trim()).toBe("invalid token file");
        const printed = `${run.stdout}${run.stderr}`.replace(
          /[\0\ufeff\ufffd]/g,
          "",
        );
        for (const part of windows(secret, 6))
          expect(printed).not.toContain(part);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    timeout,
  );

test(
  "the backup tool never prints a well-formed token when the request fails",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "v3-backup-"));
    try {
      const tokenFile = join(dir, "token");
      writeFileSync(tokenFile, `${secret}\n`);
      const run = cli([
        "export",
        "a",
        join(dir, "out.json"),
        "--url",
        "http://127.0.0.1:1",
        "--token-file",
        tokenFile,
      ]);
      expect(run.status).not.toBe(0);
      expect(run.stderr.trim()).toBe("request failed");
      expect(`${run.stdout}${run.stderr}`).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);
