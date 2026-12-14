#!/usr/bin/env node
import { runDaemon } from "../src/assembly/daemon-server.ts";

if (import.meta.main)
  void runDaemon(process.env).catch(() => {
    process.exitCode = 1;
  });
