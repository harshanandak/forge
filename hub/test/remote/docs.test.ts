import { expect, setDefaultTimeout, test } from "bun:test";
import { hasSecretPattern } from "../../src/contract/errors.ts";

setDefaultTimeout(5_000);
const guide = Bun.file(new URL("../../docs/clients.md", import.meta.url));
const doc = () => guide.text().catch(() => "");

test("H23 client guide retains safe setup for all three clients", async () => {
  const source = await doc();
  expect(source).toMatch(/Claude Code[\s\S]*Codex[\s\S]*OpenCode/);
  expect(source).toMatch(/OpenCode v2.*mcp\.servers/);
  expect(source).toMatch(/OpenCode v1.*directly under/);
  expect(source).toMatch(/numeric loopback.*base path/);
  expect(source).toMatch(/2\.1\.295/);
  const env = "FORGE_HUB_HOST_KEY_FILE FORGE_HUB_TOKEN FORGE_HUB_URL";
  for (const name of env.split(" ")) expect(source).toContain(name);
  for (const bin of ["session-start", "pre-tool"])
    expect(source).toContain(`node \\"<absolute path>/bin/${bin}.mjs\\"`);
  expect(source).toMatch(/"matcher": "\.\*"[\s\S]*"onFailure": "block"/);
  expect(source).toContain('url = "http://127.0.0.1:3775/mcp"');
  expect(hasSecretPattern(source)).toBe(false);
});

test("H23 guide states shipped host coverage without Stop mirroring", async () => {
  const source = await doc();
  const coverage =
    "local guard|server boundary|T3 agent link|person bearer|port forwarding|explicit|best-effort";
  for (const text of coverage.split("|")) expect(source).toContain(text);
  expect(source).not.toMatch(
    /"Stop"|bin\/stop\.mjs|Stop mirror|UserPromptSubmit/,
  );
});

test("H23 guide preserves project-bound recovery and write reconciliation", async () => {
  const source = await doc();
  expect(source).toMatch(/sessionId.*intended projectId.*before.*inbox.*wait/);
  expect(source).toMatch(/persist.*sessionId.*projectId/i);
  expect(source).toMatch(/never automatically retry.*ask.*reply.*send/i);
  for (const required of ["redelivered", "Reconcile", "owner proof", "fresh"])
    expect(source).toContain(required);
});
