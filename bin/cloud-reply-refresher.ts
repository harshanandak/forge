#!/usr/bin/env node
import {
  runCloudReplyRefresherProcess,
  type CloudReplyRefresherProcessResult,
} from "../src/assembly/cloud-refresher-process.ts";

const CAUSES: Partial<Record<CloudReplyRefresherProcessResult, string>> = {
  ignored: "it has no valid settings; Forge starts this program itself",
  "cache-unavailable": "the saved cloud replies could not be opened",
  "lock-unavailable": "its lock in the Forge cache folder could not be created",
  credentials: "no connected project has a usable sign-in",
  failed: "refreshing the saved cloud replies failed",
};

async function main(): Promise<void> {
  const result = await runCloudReplyRefresherProcess(process.env, {
    onSyncRetry: (delayMs) => {
      process.stderr.write(
        `cloud-reply-refresher: sync refused, retrying in ${delayMs} ms.\n`,
      );
    },
  }).catch(() => "failed" as const);
  const cause = CAUSES[result];
  if (cause === undefined) return;
  process.stderr.write(`cloud-reply-refresher: stopped because ${cause}.\n`);
  process.exitCode = 1;
}

if (import.meta.main) void main();
