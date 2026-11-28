import { runWindowsSecurityHelper } from "../dist/core/windows-security-helper.js";

process.exitCode = await runWindowsSecurityHelper(
  process.stdin,
  process.stdout,
);
