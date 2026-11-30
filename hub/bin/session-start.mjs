#!/usr/bin/env node
try {
  const { runSessionStart } = await import("../dist/hooks/session-start.js");
  process.exitCode = await runSessionStart();
} catch {
  process.exitCode = 0;
}
