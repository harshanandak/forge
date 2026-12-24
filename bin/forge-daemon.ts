#!/usr/bin/env node
import { runDaemon } from "../src/assembly/daemon-server.ts";

if (import.meta.main)
  void runDaemon(process.env).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    process.stderr.write(
      `forge-daemon: could not start${typeof code === "string" ? ` (${code})` : ""}. Check that the Forge device folder exists and is private to your account.\n`,
    );
    process.exitCode = 1;
  });
