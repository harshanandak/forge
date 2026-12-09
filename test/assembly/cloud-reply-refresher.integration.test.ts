import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  credentialStore,
  openCloudFiles,
} from "../../src/assembly/cloud-profile.ts";
import {
  CLOUD_REPLY_REFRESH_AFTER_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
} from "../../src/assembly/cloud-refresher.ts";
import { CLOUD_REPLY_REFRESH_ENV } from "../../src/assembly/cloud-refresher-launch.ts";
import { runCloudReplyRefresherProcess } from "../../src/assembly/cloud-refresher-process.ts";
import { cloudReplyCacheSecurity } from "../../src/assembly/cloud-replica.ts";
import { lockDirectory } from "../../src/adapters/fs/clone-files.ts";
import {
  openReplyCache,
  replyCacheRefresherLockPath,
} from "../../src/adapters/store-sqlite/reply-cache.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const NOW = Date.UTC(2026, 10, 11);
const KEY = {
  origin: fx.ORIGIN,
  identity: fx.PROJECT_ID,
  project: fx.PROJECT,
};
const ISSUE = {
  id: "forge-1",
  title: "Issue 1",
  status: "open",
  labels: ["a"],
  dependsOn: [],
  createdAt: new Date(NOW).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  revision: 3,
};
const INPUT = '{"id":"forge-1"}';

const configEnv = (s: fx.Sandbox) => ({
  [CLOUD_REPLY_REFRESH_ENV]: JSON.stringify({
    schema: 1,
    ...KEY,
    home: s.home,
    device: "dev-1",
  }),
});
const answer = () =>
  fx.json({
    ok: true,
    op: "issue.show",
    status: "OK",
    result: ISSUE,
    warnings: [],
  });

async function seeded(s: fx.Sandbox, readAt: number): Promise<void> {
  await credentialStore(openCloudFiles(s.home)).save(fx.entry(NOW));
  const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
  if (cache === undefined) throw new Error("reply cache did not open");
  try {
    cache.write(
      "issue.show",
      INPUT,
      JSON.stringify(ISSUE),
      NOW,
      readAt,
      cache.invalidations(),
    );
  } finally {
    cache.close();
  }
}

function refresherClock(start: number, net: ReturnType<typeof fx.network>) {
  let time = start;
  return {
    now: () => time,
    wait: (ms: number) => {
      time += net.calls.length === 0 ? ms : CLOUD_REPLY_REFRESH_IDLE_MS;
      return Promise.resolve();
    },
  };
}

test("the process refreshes through the bound origin and exits idle without touching write authority", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt);
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    const result = await runCloudReplyRefresherProcess(configEnv(s), {
      now: clock.now,
      wait: clock.wait,
      fetch: net.fetch,
    });
    expect(result).toBe("idle");
    expect(net.calls.length).toBe(1);
    expect((net.calls[0]!.body as { op: string }).op).toBe("issue.show");
    expect(net.calls.map((call) => call.url)).toEqual([
      `${fx.ORIGIN}/p/${fx.PROJECT}/command`,
    ]);
    const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
    try {
      expect(cache!.read("issue.show", INPUT, readAt)).toBeDefined();
    } finally {
      cache!.close();
    }
  } finally {
    s.close();
  }
});

test("a second process start sees the live lock and attaches without a cloud request", async () => {
  const s = fx.sandbox();
  try {
    await seeded(s, NOW);
    const lockPath = replyCacheRefresherLockPath(s.home, KEY);
    const held = lockDirectory(lockPath);
    const net = fx.network(() => answer());
    try {
      await expect(
        runCloudReplyRefresherProcess(configEnv(s), { fetch: net.fetch }),
      ).resolves.toBe("attached");
    } finally {
      held.release();
    }
    expect(net.calls).toHaveLength(0);
  } finally {
    s.close();
  }
});

test("a stale lock left by a dead process is recovered", async () => {
  const s = fx.sandbox();
  try {
    const readAt = NOW + CLOUD_REPLY_REFRESH_AFTER_MS;
    await seeded(s, readAt);
    const lockPath = replyCacheRefresherLockPath(s.home, KEY);
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise<void>((resolve) => child.once("spawn", resolve));
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, `owner-${child.pid}-${randomUUID()}`), "");
    child.kill();
    await new Promise<void>((resolve) => child.once("exit", resolve));
    const net = fx.network(() => answer());
    const clock = refresherClock(readAt, net);
    await expect(
      runCloudReplyRefresherProcess(configEnv(s), {
        now: clock.now,
        wait: clock.wait,
        fetch: net.fetch,
      }),
    ).resolves.toBe("idle");
    expect(net.calls.length).toBe(1);
  } finally {
    s.close();
  }
});

test("missing credentials exit quietly, release the lock and make no cloud request", async () => {
  const s = fx.sandbox();
  try {
    const cache = await openReplyCache(s.home, KEY, cloudReplyCacheSecurity());
    cache?.close();
    const net = fx.network(() => answer());
    await expect(
      runCloudReplyRefresherProcess(configEnv(s), { fetch: net.fetch }),
    ).resolves.toBe("credentials");
    expect(net.calls).toHaveLength(0);
    expect(existsSync(replyCacheRefresherLockPath(s.home, KEY))).toBe(false);
  } finally {
    s.close();
  }
});
