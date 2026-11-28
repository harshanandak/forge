import { appendFileSync } from "node:fs";

const runtime = process.versions.bun
  ? `bun ${process.versions.bun}`
  : `node ${process.version}`;
appendFileSync(process.env.FORGE_HELPER_RUNTIME_RECEIPT ?? "", `${runtime}\n`);
await import("../../bin/windows-security-helper.mjs");
