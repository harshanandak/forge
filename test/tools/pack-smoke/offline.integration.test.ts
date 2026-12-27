import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { installPacked } from "../../../tools/pack-smoke/install.ts";

test("cold offline npm install honors packed dependencies and reports duration", () => {
  const work = mkdtempSync(join(tmpdir(), "forge-offline-"));
  try {
    const consumer = join(work, "consumer");
    const pkg = join(work, "package");

    mkdirSync(pkg);
    const node = Bun.which("node")!;
    const npm = join(
      dirname(node),
      process.platform === "win32" ? "node_modules" : "../lib/node_modules",
      "npm/bin/npm-cli.js",
    );
    const run = (args: string[], cwd: string) => {
      const result = Bun.spawnSync([node, npm, ...args], {
        cwd,
        timeout: 15000,
        env: {
          ...process.env,
          npm_config_cache: join(work, "cache"),
          npm_config_registry: "http://127.0.0.1:1/",
          npm_config_fetch_retries: "0",
        },
      });
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString();
    };
    const logs: string[] = [];
    const install = (dependencies: Record<string, string>) => {
      mkdirSync(consumer);
      writeFileSync(join(consumer, "package.json"), "{}");
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name: "sample", version: "1.0.0", dependencies }),
      );
      writeFileSync(join(pkg, "index.js"), 'require("yaml")');
      const file = run(["pack", "--silent"], pkg).trim();
      installPacked(join(pkg, file), consumer, run, (line) => logs.push(line));
    };
    const probe = () =>
      Bun.spawnSync([node, "-e", 'require("sample")'], {
        cwd: consumer,
        timeout: 5000,
      });
    install({});
    expect(probe().stderr.toString()).toContain("Cannot find module 'yaml'");
    rmSync(consumer, { recursive: true });

    rmSync(join(work, "cache"), { recursive: true, force: true });
    install({ yaml: "^2" });
    expect(probe().exitCode).toBe(0);
    expect(logs.at(-1)).toMatch(/installed the tarball with npm in \d+ ms/);
    rmSync(consumer, { recursive: true });

    expect(() => install({ yaml: "^999" })).toThrow(/ENOTCACHED/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 45000);
