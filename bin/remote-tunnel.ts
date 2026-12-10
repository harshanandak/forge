#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  resolve(entrypoint) === resolve(fileURLToPath(import.meta.url))
)
  void main();
