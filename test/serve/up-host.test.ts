import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foreground } from "../../src/assembly/serve/commands.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import upInput from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
} from "../../src/generated/types.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

setDefaultTimeout(30000);

const upTarget: McpCandidate = {
  op: "serve.up",
  admitted: true,
  declaration: manifest.operations[
    "serve.up"
  ] as unknown as OperationDeclaration,
  docs: { title: "serve.up", summary: "Run serve.up" },
  inputSchema: upInput,
};

function invokeUp(dataDir: string, host: string) {
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: "test-serve-up-host",
    op: "serve.up",
    input: { dataDir, project: "proj", port: 0, host },
    caller: "human",
    context: {},
  };
  const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
  return withoutAgentEnv(() =>
    foreground.get("serve.up")!(request, upTarget, paths),
  );
}

for (const host of [
  "user@example",
  "user@127.0.0.1",
  "http://127.0.0.1",
  "127.0.0.1:90",
  "127.0.0.1/x",
  "127.0.0.1?q",
  "foo&bar",
  "foo;bar",
  "127.1",
  "0x7f000001",
  "2130706433",
  "0177.0.0.1",
  "127.0.0.1.",
  "127.1.",
  "0x7f000001.",
  "0.0.0.0.",
  "localhost..",
  "-bad",
  "bad-",
  "a..b",
  "0.0.0.0",
  "::",
  "::ffff:0.0.0.0",
  "0",
  "0:0:0:0:0:0:0:0",
  "999.999.999.999",
  "[::1]",
  "fe80::1%eth0",
])
  test(`serve up refuses invalid --host ${host} before creating a home`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-host-"));
    const data = join(root, "data");
    try {
      const failure = await invokeUp(data, host).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const err = (failure as ForgeFailure).error;
      expect(err.code).toBe("INPUT_INVALID");
      expect(err.message).toContain("--host");
      expect(err.message).toContain("one address");
      expect(err.message).not.toContain(data);
      expect(existsSync(data)).toBeFalse();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

for (const host of ["localhost.", "box.local."])
  test(`serve up accepts trailing-dot hostname ${host}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-host-"));
    const data = join(root, "data");
    mkdirSync(data);
    writeFileSync(join(data, "notes.txt"), "hello");
    try {
      const failure = await invokeUp(data, host).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const err = (failure as ForgeFailure).error;
      expect(err.code).toBe("UNAVAILABLE");
      expect(err.message).toContain("not empty");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

for (const name of [
  "SERVE-META.SQLITE",
  "SERVE.LOCK.SQLITE",
  "ADMIN.TOKEN",
  ".SERVE-RESTORE-1",
])
  test(`serve up keeps exact-name home detection on POSIX for ${name}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-posix-name-"));
    const data = join(root, "data");
    mkdirSync(data);
    writeFileSync(join(data, name), "hello");
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "linux",
      configurable: true,
    });
    try {
      const failure = await invokeUp(data, "127.0.0.1").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const err = (failure as ForgeFailure).error;
      expect(err.code).toBe("UNAVAILABLE");
      expect(err.message).toContain("not empty");
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
      rmSync(root, { recursive: true, force: true });
    }
  });
