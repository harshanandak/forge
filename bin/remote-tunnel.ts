#!/usr/bin/env node
import { createProcessPort } from "../src/adapters/process/index.ts";
import {
  abortableSleep,
  defaultRemoteHealthCheck,
  readTunnelConfig,
  runTunnelSupervisor,
  writeTunnelStateFile,
} from "../src/assembly/remote-connect.ts";

async function main(): Promise<void> {
  const config = readTunnelConfig(process.env);
  if (config === undefined) return;
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runTunnelSupervisor(config, {
      process: createProcessPort(),
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          (e): e is [string, string] => e[1] !== undefined,
        ),
      ),
      cwd: config.cwd,
      healthCheck: defaultRemoteHealthCheck,
      wait: abortableSleep,
      writeState: (state) => {
        try {
          writeTunnelStateFile(config.home, state);
        } catch {
          return;
        }
      },
      signal: controller.signal,
    });
  } catch {
    return;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) void main();
