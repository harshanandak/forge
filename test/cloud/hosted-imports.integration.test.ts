import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";

setDefaultTimeout(15_000);

test.each([
  "mcp-project",
  "v3-memory-reads",
  "v3-commands",
  "mcp-lease",
  "issue-commands",
  "mcp-pinned-tools",
  "issue-read",
  "v3-reads",
  "issue-claim",
  "issue-lease",
  "lane-commands",
  "v3-control-record",
  "v3-preflight",
  "v3-evidence",
  "receipt-admission",
  "v3-refusals",
  "v3-apply",
  "v3-record-transitions",
  "v3-store",
  "v3-authority",
  "hosted-registration",
])("%s loads first in a fresh Node process", (entry) => {
  expect(() =>
    execFileSync("node", [`cloud/src/${entry}.ts`], {
      cwd: new URL("../../", import.meta.url),
      timeout: 10_000,
    }),
  ).not.toThrow();
});
