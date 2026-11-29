#!/usr/bin/env node
try {
  const { runPreTool } = await import("../dist/hooks/pre-tool.js");
  process.exitCode = await runPreTool();
} catch {
  process.stderr.write(
    "Forge hub could not confirm this session (HOOK_UNAVAILABLE).\n",
  );
  process.exitCode = 2;
}
