#!/usr/bin/env node
import { runRemoteTunnelProcess } from "../src/assembly/remote-connect.ts";

async function main(): Promise<void> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runRemoteTunnelProcess(process.env, controller.signal);
  } catch {
    return;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) void main();
