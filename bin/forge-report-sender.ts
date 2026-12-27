#!/usr/bin/env node
import {
  parseReportSenderArgv,
  runReportSender,
} from "../src/assembly/report-sender.ts";

async function main(): Promise<void> {
  const deviceRoot = parseReportSenderArgv(process.argv.slice(2));
  if (deviceRoot === undefined) {
    process.stderr.write(
      "forge-report-sender: expected one argument, the Forge device folder. Forge starts this program itself.\n",
    );
    process.exitCode = 2;
    return;
  }
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runReportSender(deviceRoot, { signal: controller.signal });
  } catch {
    return;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) void main();
