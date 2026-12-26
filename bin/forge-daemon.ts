#!/usr/bin/env node
import {
  runDaemon,
  daemonStartFailure,
} from "../src/assembly/daemon-server.ts";

if (import.meta.main)
  void runDaemon(process.env).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    process.stderr.write(
      `forge-daemon: could not start${typeof code === "string" && ["EISDIR", "EPERM", "EACCES", "ENOENT", "ENOSPC", "EROFS", "ENOTDIR", "EMFILE", "ENFILE"].includes(code) ? ` (${code})` : ""}. ${daemonStartFailure(error)}\n`,
    );
    process.exitCode = 1;
  });
