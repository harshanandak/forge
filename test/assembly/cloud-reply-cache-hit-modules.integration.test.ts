import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { openReplyCache } from "../../src/adapters/store-sqlite/reply-cache.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { validateTrackerItem } from "../../src/generated/validators.ts";
import { removeQuietly } from "../spawn-budget.ts";
import { ORIGIN, PROJECT, PROJECT_ID } from "./cloud-fixture.ts";

const found = Bun.which("node");
if (!found) throw new Error("Node runtime required");
const node: string = found;
const bin = resolve("dist/bin/forge.js");

const config = [
  "schemaVersion: forge.config/1",
  "blocks:",
  "  work:",
  "    source:",
  "      builtin: forge/work",
  "",
].join("\n");

const security =
  process.platform === "win32"
    ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
    : undefined;

test("a warm reply-cache hit loads neither the http adapter nor the cloud lease client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-reply-hit-modules-"));
  const root = join(dir, "project");
  const home = join(dir, "home");
  const deviceRoot = join(dir, "device");
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    mkdirSync(home);
    mkdirSync(deviceRoot, { mode: 0o700 });
    writeFileSync(join(root, ".forge", "config.yaml"), config);
    writeFileSync(
      join(root, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: PROJECT_ID })}\n`,
    );
    writeFileSync(
      join(root, ".forge", "cloud.json"),
      `${JSON.stringify({ schema: 1, identity: PROJECT_ID, origin: ORIGIN, project: PROJECT })}\n`,
    );

    const fixed = Date.now();
    const item = {
      id: "forge-1",
      title: "Issue 1",
      status: "open",
      labels: ["a"],
      dependsOn: [],
      createdAt: new Date(fixed - 1000).toISOString(),
      updatedAt: new Date(fixed).toISOString(),
      revision: 3,
    };
    expect(validateTrackerItem(item).ok).toBe(true);
    await credentialStore(openCloudFiles({ deviceRoot }, security, {})).save({
      origin: ORIGIN,
      identity: PROJECT_ID,
      project: PROJECT,
      localDevice: "dev-1",
      id: "aaaaaaaaaaaaaaaa",
      token: `fct_aaaaaaaaaaaaaaaa.${"O".repeat(43)}`,
      device: "dev-1",
      expiresAt: new Date(fixed + 30 * 86_400_000).toISOString(),
    });
    const key = { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT };
    const cache = await openReplyCache({ deviceRoot }, key, security);
    if (cache === undefined) throw new Error("reply cache did not open");
    cache.write(
      "issue.show",
      canonicalJson({ id: item.id }),
      JSON.stringify(item),
      fixed,
      fixed,
      cache.invalidations(),
    );
    cache.close();

    const trace = join(dir, "modules.json");
    const hook = `const fixed = ${fixed};
Date.now = () => fixed;
import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const loaded = [];
registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
process.once('exit', () => writeFileSync(${JSON.stringify(trace)}, JSON.stringify(loaded)));`;
    const result = spawnSync(
      node,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(hook)}`,
        bin,
        "issue",
        "show",
        "--input",
        JSON.stringify({ id: item.id }),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          FORGE_DEVICE_ID: "dev-1",
          FORGE_DEVICE_ROOT: deviceRoot,
          FORGE_SESSION: "reply-hit-modules",
          FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
        },
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const envelope = JSON.parse(result.stdout) as {
      warnings: readonly { code: string }[];
    };
    expect(envelope.warnings.map((warning) => warning.code)).toContain(
      "CLOUD_REPLY_CACHED",
    );

    const loaded = JSON.parse(readFileSync(trace, "utf8")) as string[];
    expect(loaded.some((url) => url.includes("/src/assembly/index.js"))).toBe(
      true,
    );
    const deferred = [
      "/src/adapters/http/index.js",
      "/src/assembly/cloud-state-client.js",
      "/src/assembly/command-drain.js",
      "/src/assembly/command-outbox.js",
    ];
    expect(
      loaded.filter((url) => deferred.some((name) => url.includes(name))),
      "modules loaded by a reply-cache hit but never executed by it",
    ).toEqual([]);
  } finally {
    removeQuietly(dir);
  }
}, 60_000);
