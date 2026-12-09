#!/usr/bin/env node
import { runCloudReplyRefresherProcess } from "../src/assembly/cloud-refresher-process.ts";

async function main(): Promise<void> {
  try {
    await runCloudReplyRefresherProcess(process.env);
  } catch {
    return;
  }
}

if (import.meta.main) void main();
