import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foreground } from "../../src/assembly/serve/commands.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import upInput from "../../src/blocks/serve/schemas/up-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };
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
  "a b",
  "a\tb",
  "a\nb",
  "a%20b",
  "a\\b",
  "a。b",
  "１２７.０.０.１",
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

for (const host of ["localhost.", "box.local.", "my_pc", "münchen"])
  test(`serve up accepts hostname ${host}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-serve-up-host-"));
    const data = join(root, "data");
    mkdirSync(data, { mode: 0o700 });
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
    mkdirSync(data, { mode: 0o700 });
    writeFileSync(join(data, name), "hello");
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    const uid = Object.getOwnPropertyDescriptor(process, "geteuid");
    Object.defineProperty(process, "platform", {
      value: "linux",
      configurable: true,
    });
    try {
      Reflect.deleteProperty(process, "geteuid");
      expect(process.geteuid).toBeUndefined();
      const failure = await invokeUp(data, "127.0.0.1").then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ForgeFailure);
      const err = (failure as ForgeFailure).error;
      expect(err.code).toBe("UNAVAILABLE");
      expect(err.message).toContain("not empty");
    } finally {
      if (uid) Object.defineProperty(process, "geteuid", uid);
      if (original) Object.defineProperty(process, "platform", original);
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a simultaneous start in the same process for the same home reports the pending start", async () => {
  const root = mkdtempSync(join(tmpdir(), "up-"));
  try {
    writeFileSync(join(root, "notes"), "");
    const failures = await Promise.all(
      [root, join(root, ".")].map((path) =>
        invokeUp(path, "localhost").catch(
          (error: ForgeFailure) => error.error.message,
        ),
      ),
    );
    expect(failures[1]).toContain("already in progress");
    await expect(invokeUp(root, "localhost")).rejects.toThrow("not empty");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

for (const folder of ["data", "with space", "Pat's home"])
  test.skipIf(process.platform === "win32")(
    `home refusal hides the path for a readable empty ${folder} folder`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-serve-up-empty-"));
      const data = join(root, folder);
      try {
        mkdirSync(data);
        chmodSync(data, 0o755);
        const failure = await invokeUp(data, "127.0.0.1").then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ForgeFailure);
        const err = (failure as ForgeFailure).error;
        expect(err.code).toBe("UNAVAILABLE");
        expect(err.message).toContain(
          "Other accounts can read the names in this empty folder. Restrict access before starting: run chmod 700 on it.",
        );
        expect(err.message).not.toContain(data);
        expect(err.message).not.toContain(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

for (const kind of ["file", "lost+found"] as const)
  test(
    "home refusal hides the path for " + kind,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "home-"));
      const data = join(root, "data");
      try {
        if (kind === "file") writeFileSync(data, "");
        else mkdirSync(join(data, kind), { recursive: true, mode: 0o700 });
        const failure = await invokeUp(data, "localhost").catch(
          (error: ForgeFailure) => error.error.message,
        );
        if (kind === "file") expect(failure).toContain("plain folder");
        else {
          expect(failure).toContain("not empty");
          expect(failure).toContain("top of a disk");
          expect(failure).toContain("--data-dir <that folder>/forge");
          expect(existsSync(join(data, "forge"))).toBe(false);
        }
        expect(failure).not.toContain(root);
        expect(existsSync(join(data, "serve.lock.sqlite"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30000,
  );

for (const op of ["serve.start", "serve.up"] as const)
  test.skipIf(process.platform === "win32")(
    op + " keeps the home system error private",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "account-"));
      try {
        const link = join(root, "loop");
        symlinkSync(link, link);
        const dataDir = join(link, "home");
        const target = {
          ...upTarget,
          op,
          declaration: manifest.operations[
            op
          ] as unknown as OperationDeclaration,
          inputSchema: op === "serve.up" ? upInput : startInput,
        };
        const request: InvocationRequest = {
          schemaVersion: "forge.invocation/1",
          requestId: "test-home-error",
          op,
          input:
            op === "serve.up"
              ? { dataDir, project: "proj", port: 0 }
              : { dataDir, port: 0 },
          caller: "human",
          context: {},
        };
        const paths = {
          root: "",
          stateRoot: "",
          manifestRoot: "",
          deviceRoot: "",
        };
        const result = await withoutAgentEnv(() =>
          foreground.get(op)!(request, target, paths),
        ).catch((error: unknown) => error);
        if (!(result instanceof ForgeFailure))
          throw new Error("Expected home refusal");
        expect(result.error.code).toBe("UNAVAILABLE");
        expect(result.error.message).toContain("ELOOP");
        expect(result.error.message).not.toContain(root);
        if (op === "serve.up")
          expect(result.error.message).toContain("Retry: forge serve up");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
