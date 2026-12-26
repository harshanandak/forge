import { mkdirSync, writeFileSync } from "node:fs";
import { PROJECT_ID } from "../assembly/cloud-fixture.ts";
import { spawnCapture } from "../spawn-capture.ts";
import {
  ADMIN_ROUTES,
  DIRECTORY_ROUTES,
  LEASE_ROUTES,
} from "../../src/serve/router.ts";
import backupInput from "../../src/blocks/serve/schemas/backup-input.json" with { type: "json" };
import restoreInput from "../../src/blocks/serve/schemas/restore-input.json" with { type: "json" };
import { generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "bun:test";
import {
  readdirSync,
  unlinkSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { SchemaObject } from "../../src/contract/schema.ts";
import type {
  InvocationRequest,
  OperationDeclaration,
  ResultEnvelope,
} from "../../src/generated/types.ts";
import { head, merge } from "../cloud/merge-evidence.fixture.ts";
import { freePort, makeDatabase } from "./support.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import registerInput from "../../src/blocks/serve/schemas/register-input.json" with { type: "json" };
import mintInput from "../../src/blocks/serve/schemas/device-mint-input.json" with { type: "json" };
import revokeInput from "../../src/blocks/serve/schemas/device-revoke-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };

const { foreground } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");
const { ForgeFailure } = (await import(
  new URL("../../dist/src/contract/failure.js", import.meta.url).href
)) as typeof import("../../src/contract/failure.ts");

const schemas: Readonly<Record<string, unknown>> = {
  "serve.init": initInput,
  "serve.device-deny": revokeInput,
  "serve.backup": backupInput,
  "serve.restore": restoreInput,
  "serve.register": registerInput,
  "serve.binding-enable": registerInput,
  "serve.binding-disable": registerInput,
  "serve.device-mint": mintInput,
  "serve.device-revoke": revokeInput,
  "serve.device-list": registerInput,
  "serve.device-approve": revokeInput,
  "serve.start": startInput,
};

const targetFor = (op: string): McpCandidate => {
  const declaration = manifest.operations[
    op as keyof typeof manifest.operations
  ] as unknown as OperationDeclaration;
  return {
    op,
    admitted: true,
    declaration,
    docs: { title: op, summary: `Run ${op}` },
    inputSchema: schemas[op] as SchemaObject,
  };
};

const invoke = async (
  op: string,
  input: Record<string, unknown>,
  options?: { dryRun?: boolean; signal?: AbortSignal },
): Promise<ResultEnvelope> => {
  const handler = foreground.get(op)!;
  const request: InvocationRequest = {
    schemaVersion: "forge.invocation/1",
    requestId: `test-${op}`,
    op,
    input,
    caller: "human",
    context: {},
    ...(options?.dryRun === undefined ? {} : { dryRun: options.dryRun }),
  };
  const paths = { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" };
  return handler(request, targetFor(op), paths, options?.signal);
};

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("expected a refusal");
};

const withTempDir = async (
  run: (root: string) => Promise<void>,
): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-commands-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const resultOf = (envelope: ResultEnvelope): Record<string, unknown> =>
  envelope.result as Record<string, unknown>;

test("dry-run init creates nothing", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    expect(
      await codeOf(() => invoke("serve.init", { dataDir }, { dryRun: true })),
    ).toBe("UNAVAILABLE");
    expect(existsSync(dataDir)).toBeFalse();
  });
}, 30_000);

test("register and start refuse an uninitialised directory", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "proj" }),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      await codeOf(() => invoke("serve.start", { dataDir, port: 0 })),
    ).toBe("INPUT_INVALID");
  });
}, 30_000);

test("init, register, device-mint and device-revoke handlers run end to end", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    const init = await invoke("serve.init", { dataDir });
    expect(init.ok).toBeTrue();
    expect(init.warnings).toEqual([]);
    const adminToken = resultOf(init).adminToken;
    expect(typeof adminToken).toBe("string");
    expect(String(adminToken)).not.toBe("");
    const registered = await invoke("serve.register", {
      dataDir,
      project: "proj",
    });
    expect(resultOf(registered).project).toBe("proj");
    expect(resultOf(registered).path).toBe(join(dataDir, "proj.sqlite"));
    const minted = await invoke("serve.device-mint", {
      dataDir,
      project: "proj",
      device: "laptop",
      session: "s1",
      ttlMs: 60_000,
    });
    const mint = resultOf(minted);
    expect(String(mint.token)).toMatch(/^fct_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    expect(mint.device).toBe("laptop");
    const revoked = await invoke("serve.device-revoke", {
      dataDir,
      project: "proj",
      id: mint.id,
    });
    expect(resultOf(revoked).revoked).toBe(mint.id);
  });
}, 30_000);

test("register waits for another connection that refuses the registry WAL switch at once", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    const holder = makeDatabase(join(dataDir, "serve-meta.sqlite"));
    holder.exec("PRAGMA journal_mode=DELETE");
    holder.exec("BEGIN IMMEDIATE");
    const release = setTimeout(() => holder.exec("COMMIT"), 500);
    try {
      const registered = await invoke("serve.register", {
        dataDir,
        project: "proj",
      });
      expect(resultOf(registered).project).toBe("proj");
    } finally {
      clearTimeout(release);
      holder.close();
    }
  });
}, 30_000);

test("register refuses an uppercase project id", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "Proj" }),
      ),
    ).toBe("INPUT_INVALID");
    expect(existsSync(join(dataDir, "Proj.sqlite"))).toBeFalse();
  });
}, 30_000);

test("register refuses the reserved serve-meta and serve.lock project names", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "serve-meta" }),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      await codeOf(() =>
        invoke("serve.register", { dataDir, project: "serve.lock" }),
      ),
    ).toBe("INPUT_INVALID");
    const registered = await invoke("serve.register", {
      dataDir,
      project: "proj",
    });
    expect(resultOf(registered).project).toBe("proj");
  });
}, 30_000);

test("device-mint and device-revoke refuse an unregistered project", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "data");
    await invoke("serve.init", { dataDir });
    expect(
      await codeOf(() =>
        invoke("serve.device-mint", {
          dataDir,
          project: "ghost",
          device: "laptop",
          session: "s1",
          ttlMs: 60_000,
        }),
      ),
    ).toBe("INPUT_INVALID");
    expect(
      await codeOf(() =>
        invoke("serve.device-revoke", {
          dataDir,
          project: "ghost",
          id: "0".repeat(16),
        }),
      ),
    ).toBe("INPUT_INVALID");
  });
}, 30_000);

async function evidenceClose(invalidate: boolean) {
  let duringEvidence: (() => void) | undefined;
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign"],
  );
  const keyBytes = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...keyBytes))}\n-----END PRIVATE KEY-----`;
  const mergePolicy = {
    project: "proj",
    repositoryId: 42,
    baseBranch: "main",
    version: "1",
    producer: {
      repositoryId: 42,
      appId: 15368,
      workflowId: 99,
      workflowPath: ".github/workflows/ci.yml",
      workflowDigest:
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    },
    requiredChecks: ["CI Gate"],
  };
  const env: Record<string, string> = {
    FORGE_CLOUD_PROJECT: "proj",
    GITHUB_REPOSITORY: "acme/forge",
    GITHUB_REPOSITORY_ID: "42",
    GITHUB_APP_ID: "11",
    GITHUB_APP_INSTALLATION_ID: "22",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_MERGE_POLICY: JSON.stringify(mergePolicy),
    FORGE_BINDING_PROJECTS: invalidate ? "proj" : "",
  };
  const savedEnv = new Map(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  const stamp = new Date(Date.now() - 60_000).toISOString();
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const first = args[0];
    const url =
      typeof first === "string"
        ? first
        : first instanceof URL
          ? first.href
          : first.url;
    if (!url.includes("api.github.com")) return await originalFetch(...args);
    duringEvidence?.();
    const path = new URL(url).pathname;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (path.endsWith("/access_tokens"))
      return json(
        {
          token: "fixture-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: {
            actions: "read",
            checks: "read",
            contents: "read",
            metadata: "read",
            pull_requests: "read",
          },
          repository_selection: "selected",
          repositories: [{ id: 42 }],
        },
        201,
      );
    if (path.endsWith("/pulls/490"))
      return json({
        number: 490,
        node_id: "PR_example",
        head: { sha: head },
        base: { repo: { id: 42 }, ref: "main" },
        state: "closed",
        merged: true,
        merged_at: stamp,
        merge_commit_sha: merge,
      });
    if (path.endsWith("/git/ref/heads/main"))
      return json({
        ref: "refs/heads/main",
        object: { type: "commit", sha: merge },
      });
    if (path.includes("/compare/"))
      return json({
        base_commit: { sha: merge },
        merge_base_commit: { sha: merge },
        status: "identical",
        ahead_by: 0,
        behind_by: 0,
      });
    if (path.endsWith("/contents/.github/workflows/ci.yml"))
      return json({
        type: "file",
        path: ".github/workflows/ci.yml",
        encoding: "base64",
        content: "YWJj",
        size: 3,
      });
    const outcome = {
      head_sha: merge,
      name: "CI Gate",
      status: "completed",
      conclusion: "success",
      completed_at: stamp,
    };
    if (path.endsWith("check-suites/401"))
      return json({
        id: 401,
        head_sha: merge,
        repository: { id: 42 },
        app: { id: 15368 },
      });
    if (path.endsWith("check-suites/401/check-runs"))
      return json({
        total_count: 1,
        check_runs: [
          {
            ...outcome,
            id: 301,
            app: { id: 15368 },
            check_suite: { id: 401 },
          },
        ],
      });
    if (path.endsWith("/jobs"))
      return json({
        total_count: 1,
        jobs: [
          {
            ...outcome,
            id: 501,
            run_id: 201,
            run_attempt: 1,
            check_run_url:
              "https://api.github.com/repos/acme/forge/check-runs/301",
          },
        ],
      });
    const run = {
      id: 201,
      run_number: 10,
      run_attempt: 1,
      workflow_id: 99,
      path: ".github/workflows/ci.yml",
      repository: { id: 42 },
      head_sha: merge,
      check_suite_id: 401,
      status: "completed",
      conclusion: "success",
    };
    if (path.endsWith("/actions/workflows/99/runs"))
      return json({ total_count: 1, workflow_runs: [run] });
    if (path.endsWith("/attempts/1")) return json(run);
    throw new Error(`Unexpected GitHub path ${path}`);
  }) as typeof fetch;
  const controller = new AbortController();
  let started: Promise<ResultEnvelope> | undefined;
  try {
    Object.assign(process.env, env);
    await withTempDir(async (root) => {
      const dataDir = join(root, "data");
      const admin = resultOf(
        await invoke("serve.init", { dataDir }),
      ).adminToken;
      await invoke("serve.register", { dataDir, project: "proj" });
      const fields = { device: "laptop", session: "s1", ttlMs: 3600000 };
      let token = invalidate
        ? ""
        : String(
            resultOf(
              await invoke("serve.device-mint", {
                dataDir,
                project: "proj",
                ...fields,
              }),
            ).token,
          );
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      started = invoke(
        "serve.start",
        { dataDir, port },
        { signal: controller.signal },
      );
      try {
        let healthy = false;
        for (let attempt = 0; attempt < 60 && !healthy; attempt += 1) {
          healthy = await originalFetch(`${base}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          })
            .then((response) => response.status === 200)
            .catch(() => false);
          if (!healthy)
            await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        }
        expect(healthy).toBeTrue();
        if (invalidate) {
          const pair = generateKeyPairSync("ed25519");
          const issue = async (extra: object) =>
            originalFetch(base + "/p/proj/devices", {
              method: "POST",
              headers: {
                authorization: "Bearer " + String(admin),
                "content-type": "application/json",
              },
              body: JSON.stringify({
                ...fields,
                publicKey: pair.publicKey.export({ format: "jwk" }).x,
                ...extra,
              }),
            });
          const { deviceCode } = (await (await issue({})).json()) as {
            deviceCode: string;
          };
          const args = { dataDir, project: "proj" };
          const { pending } = resultOf(
            await invoke("serve.device-list", args),
          ) as { pending: { id: string }[] };
          await invoke("serve.device-approve", {
            ...args,
            id: pending[0]!.id,
          });
          const signature = sign(
            null,
            Buffer.from("forge/serve/device/v1:" + deviceCode),
            pair.privateKey,
          ).toString("base64url");
          token = (
            (await (await issue({ deviceCode, signature })).json()) as {
              value: { token: string };
            }
          ).value.token;
          duringEvidence = () => {
            const db = makeDatabase(join(dataDir, "proj.sqlite"));
            try {
              db.exec("DELETE FROM serve_token_approvals");
            } finally {
              db.close();
            }
            duringEvidence = undefined;
          };
        }
        const postCommand = async (
          body: Record<string, unknown>,
        ): Promise<{ status: number; body: Record<string, unknown> }> => {
          const response = await originalFetch(`${base}/p/proj/command`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
          });
          return {
            status: response.status,
            body: (await response.json()) as Record<string, unknown>,
          };
        };
        const actor = { kind: "agent", id: "agent-1" };
        const created = await postCommand({
          requestId: "dispose-create-1",
          op: "issue.create",
          input: { title: "Dispose journey" },
          context: { actor },
        });
        expect(created.status).toBe(200);
        const issueId = (created.body.result as { id: string }).id;
        const heldContext = {
          actor,
          session: { id: "s1" },
          leaseGeneration: 1,
        };
        const claimed = await postCommand({
          requestId: "dispose-claim-1",
          op: "issue.claim",
          input: { id: issueId, ttlSeconds: 600 },
          context: { actor, session: { id: "s1" } },
        });
        expect(claimed.status).toBe(200);
        const linked = await postCommand({
          requestId: "dispose-link-1",
          op: "issue.link",
          input: {
            id: issueId,
            relation: "delivers",
            url: "https://github.com/acme/forge/pull/490",
          },
          context: heldContext,
        });
        expect(linked.status).toBe(200);
        const closed = await postCommand({
          requestId: "dispose-close-1",
          op: "issue.close",
          input: { id: issueId, pr: 490 },
          context: heldContext,
        });
        if (invalidate) {
          expect(duringEvidence).toBeUndefined();
          expect(closed.status).toBe(403);
          expect(JSON.stringify(closed.body)).toContain("server owner");
          return;
        }
        expect(closed.status).toBe(200);
        const shown = await postCommand({
          requestId: "dispose-show-1",
          op: "issue.show",
          input: { id: issueId },
          context: { actor },
        });
        expect(shown.status).toBe(200);
        expect((shown.body.result as { status: string }).status).toBe("closed");
      } finally {
        controller.abort();
        await started?.catch(() => undefined);
        started = undefined;
      }
    });
  } finally {
    controller.abort();
    await started?.catch(() => undefined);
    globalThis.fetch = originalFetch;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
test(
  "serve.start passes the process environment to evidence-verified issue close",
  () => evidenceClose(false),
  30000,
);
test(
  "issue close rechecks approval after the GitHub wait",
  () => evidenceClose(true),
  30000,
);

test("local commands approve the first device, list and revoke it and block mint without the server environment", async () => {
  const previous = process.env.FORGE_BINDING_PROJECTS;
  process.env.FORGE_BINDING_PROJECTS = "proj";
  try {
    await withTempDir(async (dataDir) => {
      const args = { dataDir, project: "proj" };
      const admin = resultOf(
        await invoke("serve.init", { dataDir }),
      ).adminToken;
      await invoke("serve.register", args);
      const port = await freePort();
      const controller = new AbortController();
      const started = invoke(
        "serve.start",
        { dataDir, port },
        { signal: controller.signal },
      );
      const base = `http://127.0.0.1:${port}`;
      try {
        for (let i = 0; i < 60; i++) {
          if (
            await fetch(base + "/healthz")
              .then((r) => r.ok)
              .catch(() => false)
          )
            break;
          await Bun.sleep(100);
        }
        for (const op of ["serve.binding-enable", "serve.binding-disable"])
          await expect(invoke(op, args)).rejects.toThrow("in use");
        const pair = generateKeyPairSync("ed25519");
        const fields = {
          device: "dev",
          session: "one",
          ttlMs: 60000,
          publicKey: pair.publicKey.export({ format: "jwk" }).x,
        };
        const post = (body: object) =>
          fetch(base + "/p/proj/devices", {
            method: "POST",
            headers: {
              authorization: `Bearer ${String(admin)}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          });
        const first = await post(fields);
        expect(first.status).toBe(403);
        const { deviceCode } = (await first.json()) as { deviceCode: string };
        const list = async () =>
          resultOf(await invoke("serve.device-list", args)) as {
            pending: { id: string }[];
            devices: { id: string; revokedAt: number | null }[];
          };
        const before = await list();
        expect((await post({ ...fields, device: "denied" })).status).toBe(403);
        const idToDeny = (await list()).pending.find(
          (row) => row.id !== before.pending[0]!.id,
        )!.id;
        const cwd = join(dataDir, "cli");
        mkdirSync(join(cwd, ".forge"), { recursive: true });
        writeFileSync(
          join(cwd, ".forge", "config.yaml"),
          JSON.stringify({
            schemaVersion: "forge.config/1",
            blocks: { serve: { source: { builtin: "forge/serve" } } },
          }),
        );
        writeFileSync(
          join(cwd, ".forge", "project.json"),
          JSON.stringify({ schema: 1, id: PROJECT_ID }),
        );
        const denied = await spawnCapture(
          "node",
          [
            join(import.meta.dirname, "../../dist/bin/forge.js"),
            "serve",
            "device",
            "deny",
            "--project",
            "proj",
            "--data-dir",
            dataDir,
            "--id",
            idToDeny,
          ],
          {
            cwd,
            env: {
              ...process.env,
              FORGE_DAEMON: "0",
              FORGE_DEVICE_ID: "laptop",
              FORGE_SESSION: "deny",
            },
            timeout: 30000,
          },
        );
        expect(JSON.parse(denied.stdout)).toMatchObject({
          ok: true,
          result: { denied: idToDeny },
        });
        expect((await list()).pending).toEqual(before.pending);
        rmSync(cwd, { recursive: true, force: true });
        expect(before.devices).toEqual([]);
        const id = before.pending[0]!.id;
        expect(
          resultOf(await invoke("serve.device-approve", { ...args, id })),
        ).toMatchObject({ id, approverKind: "local-server-command" });
        const signature = sign(
          null,
          Buffer.from("forge/serve/device/v1:" + deviceCode),
          pair.privateKey,
        ).toString("base64url");
        const issuedReply = await post({ ...fields, deviceCode, signature });
        expect(issuedReply.status).toBe(200);
        const { value } = (await issuedReply.json()) as {
          value: { token: string };
        };
        const Client = WebSocket as unknown as new (
          url: string,
          options: { headers: Record<string, string> },
        ) => WebSocket;
        const socket = new Client(
          base.replace("http:", "ws:") + "/p/proj/sync",
          { headers: { authorization: "Bearer " + value.token } },
        );
        const closed = new Promise<number>(
          (resolve) => (socket.onclose = (event) => resolve(event.code)),
        );
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => resolve();
          socket.onerror = () => reject(new Error("socket failed"));
        });
        const issued = await list();
        expect(issued.pending).toEqual([]);
        expect(issued.devices).toHaveLength(1);
        await invoke("serve.device-revoke", {
          ...args,
          id: issued.devices[0]!.id,
        });
        socket.send("ping");
        expect(await closed).toBe(4401);
        expect((await list()).devices[0]!.revokedAt).toBeNumber();
        delete process.env.FORGE_BINDING_PROJECTS;
        expect(
          await codeOf(() =>
            invoke("serve.device-mint", {
              ...args,
              device: "other",
              session: "two",
              ttlMs: 60000,
            }),
          ),
        ).toBe("AUTH_FORBIDDEN");
      } finally {
        controller.abort();
        await started;
      }
      await withTempDir(async (root) => {
        const out = join(root, "backup");
        const restored = join(root, "restored");
        await invoke("serve.backup", { dataDir, out });
        await invoke("serve.restore", { dataDir: restored, from: out });
        const meta = makeDatabase(join(restored, "serve-meta.sqlite"));
        const db = makeDatabase(join(restored, "proj.sqlite"));
        try {
          expect(
            meta.get("SELECT value FROM serve_meta WHERE key='binding:proj'")
              ?.value,
          ).toBe("on");
          const seal = String(
            meta.get("SELECT seal FROM serve_seals WHERE project_id='proj'")
              ?.seal,
          );
          const id = String(db.get("SELECT id FROM cloud_v3_tokens")?.id);
          const { hasApproval } =
            await import("../../cloud/src/serve-device-login.ts");
          expect(hasApproval(db, seal, id)).toBeTrue();
        } finally {
          db.close();
          meta.close();
        }
      });
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = previous;
  }
}, 30000);

test("serve refuses untracked directories before listening or creating another project", async () => {
  const previous = process.env.FORGE_BINDING_PROJECTS;
  process.env.FORGE_BINDING_PROJECTS = "fresh,old";
  try {
    await withTempDir(async (dataDir) => {
      await invoke("serve.init", { dataDir });
      for (const project of ["fresh", "old"])
        await invoke("serve.register", { dataDir, project });
      const db = makeDatabase(join(dataDir, "old.sqlite"));
      try {
        db.exec(
          "CREATE TABLE domain_cloud_orgs (id TEXT); INSERT INTO domain_cloud_orgs VALUES ('existing')",
        );
        const snapshot = () => [
          db.all("SELECT * FROM sqlite_schema"),
          db.all("SELECT * FROM domain_cloud_orgs"),
        ];
        const before = snapshot();
        await expect(
          invoke("serve.binding-enable", { dataDir, project: "old" }),
        ).rejects.toThrow("generation tracking");
        const controller = new AbortController();
        const cancel = setTimeout(() => controller.abort(), 1500);
        try {
          await expect(
            invoke(
              "serve.start",
              { dataDir, port: await freePort() },
              { signal: controller.signal },
            ),
          ).rejects.toThrow("generation tracking");
        } finally {
          clearTimeout(cancel);
        }
        expect(snapshot()).toEqual(before);
        expect(existsSync(join(dataDir, "fresh.sqlite"))).toBeFalse();
      } finally {
        db.close();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = previous;
  }
}, 30000);

test("listing requests never initializes missing server or project files", async () => {
  await withTempDir(async (root) => {
    const dataDir = join(root, "absent");
    const args = { dataDir, project: "proj" };
    expect(await codeOf(() => invoke("serve.device-list", args))).toBe(
      "INPUT_INVALID",
    );
    expect(existsSync(dataDir)).toBeFalse();
    await invoke("serve.init", { dataDir });
    await invoke("serve.register", args);
    expect(resultOf(await invoke("serve.device-list", args))).toEqual({
      devices: [],
      pending: [],
    });
    expect(existsSync(join(dataDir, "proj.sqlite"))).toBeFalse();
  });
});

test("startup refuses unknown binding projects before listening", async () => {
  const previous = process.env.FORGE_BINDING_PROJECTS;
  try {
    await withTempDir(async (dataDir) => {
      await invoke("serve.init", { dataDir });
      process.env.FORGE_BINDING_PROJECTS = "missing";
      await expect(
        invoke(
          "serve.start",
          { dataDir, port: await freePort() },
          { signal: AbortSignal.timeout(1000) },
        ),
      ).rejects.toThrow("missing");
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = previous;
  }
});
test("explicit local disable overrides the mint environment", async () => {
  const previous = process.env.FORGE_BINDING_PROJECTS;
  try {
    await withTempDir(async (dataDir) => {
      const args = { dataDir, project: "proj" };
      await invoke("serve.init", { dataDir });
      await invoke("serve.register", args);
      process.env.FORGE_BINDING_PROJECTS = "proj";
      await invoke("serve.binding-disable", args);
      await expect(
        invoke(
          "serve.start",
          { dataDir, port: await freePort() },
          { signal: AbortSignal.timeout(500) },
        ),
      ).rejects.toThrow("binding enable");
      expect(
        resultOf(
          await invoke("serve.device-mint", {
            ...args,
            device: "d",
            session: "s",
            ttlMs: 60000,
          }),
        ).id,
      ).toBeString();
      await invoke("serve.binding-enable", args);
      await expect(
        invoke("serve.device-mint", {
          ...args,
          device: "d",
          session: "s",
          ttlMs: 60000,
        }),
      ).rejects.toThrow("approve");
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = previous;
  }
});

test("list leaves a stopped WAL project without lock or SQLite side files", async () => {
  await withTempDir(async (dataDir) => {
    const args = { dataDir, project: "proj" };
    await invoke("serve.init", { dataDir });
    await invoke("serve.register", args);
    await invoke("serve.device-mint", {
      ...args,
      device: "d",
      session: "s",
      ttlMs: 60000,
    });
    unlinkSync(join(dataDir, "serve.lock.sqlite"));
    const before = readdirSync(dataDir);
    expect(
      resultOf(await invoke("serve.device-list", args)).devices,
    ).toHaveLength(1);
    expect(readdirSync(dataDir)).toEqual(before);
  });
});
for (const op of [
  "serve.device-approve",
  "serve.device-deny",
  "serve.device-revoke",
])
  test(
    op + " refuses an absent data directory without creating it",
    async () => {
      await withTempDir(async (root) => {
        const dataDir = join(root, "absent");
        expect(
          await codeOf(() =>
            invoke(op, { dataDir, project: "proj", id: "abcd" }),
          ),
        ).toBe("INPUT_INVALID");
        expect(existsSync(dataDir)).toBeFalse();
      });
    },
  );

test("all device routes identify the server owner for pre-binding tokens across restarts", async () => {
  const previous = process.env.FORGE_BINDING_PROJECTS;
  try {
    delete process.env.FORGE_BINDING_PROJECTS;
    await withTempDir(async (dataDir) => {
      const args = { dataDir, project: "proj" };
      await invoke("serve.init", { dataDir });
      await invoke("serve.register", args);
      const { token } = resultOf(
        await invoke("serve.device-mint", {
          ...args,
          device: "d",
          session: "s",
          ttlMs: 60000,
        }),
      );
      process.env.FORGE_BINDING_PROJECTS = "proj";
      for (let attempt = 0; attempt < 2; attempt++) {
        const port = await freePort();
        const controller = new AbortController();
        const started = invoke(
          "serve.start",
          { dataDir, port },
          { signal: controller.signal },
        );
        const base = "http://127.0.0.1:" + port;
        try {
          for (let i = 0; i < 60; i++) {
            if (
              await fetch(base + "/healthz")
                .then((r) => r.ok)
                .catch(() => false)
            )
              break;
            await Bun.sleep(100);
          }
          const routes = new Set([
            "mcp",
            "command",
            "state/read",
            "state/commit",
            ...DIRECTORY_ROUTES,
            ...LEASE_ROUTES,
          ]);
          const bridge = await Bun.file(
            new URL("../../cloud/src/serve-bridge.ts", import.meta.url),
          ).text();
          for (const [, route] of bridge.matchAll(/\broute === "([^"]+)"/g)) {
            if (
              route &&
              !route.startsWith("test-v3") &&
              !ADMIN_ROUTES.has(route)
            )
              expect(routes.has(route), route).toBeTrue();
          }
          for (const route of routes) {
            const response = await fetch(base + "/p/proj/" + route, {
              method: "POST",
              headers: {
                authorization: "Bearer " + String(token),
                "content-type": "application/json",
              },
              body: "{}",
            });
            expect(await response.text()).toContain("server owner");
            expect(response.status).toBe(403);
          }
        } finally {
          controller.abort();
          await started;
        }
        delete process.env.FORGE_BINDING_PROJECTS;
      }
    });
  } finally {
    if (previous === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = previous;
  }
}, 30000);

test("two unbound servers share a folder and prevent first-start enablement", async () => {
  const before = process.env.FORGE_BINDING_PROJECTS;
  delete process.env.FORGE_BINDING_PROJECTS;
  try {
    await withTempDir(async (dataDir) => {
      const args = { dataDir, project: "proj" };
      await invoke("serve.init", { dataDir });
      await invoke("serve.register", args);
      const controller = new AbortController();
      const runs: Promise<ResultEnvelope>[] = [];
      try {
        for (let i = 0; i < 2; i++) {
          const port = await freePort();
          runs.push(
            invoke(
              "serve.start",
              { dataDir, port },
              { signal: controller.signal },
            ),
          );
          let healthy = false;
          for (let n = 0; n < 60 && !healthy; n++) {
            await Bun.sleep(50);
            healthy = await fetch("http://127.0.0.1:" + port + "/healthz")
              .then((r) => r.ok)
              .catch(() => false);
          }
          expect(healthy).toBeTrue();
        }
        process.env.FORGE_BINDING_PROJECTS = "proj";
        await expect(
          invoke(
            "serve.start",
            { dataDir, port: await freePort() },
            { signal: AbortSignal.timeout(1000) },
          ),
        ).rejects.toThrow("in use");
      } finally {
        controller.abort();
        await Promise.all(runs);
      }
    });
  } finally {
    if (before === undefined) delete process.env.FORGE_BINDING_PROJECTS;
    else process.env.FORGE_BINDING_PROJECTS = before;
  }
});

test("a failed rollback preserves the original commit error", async () => {
  await withTempDir(async (dataDir) => {
    await invoke("serve.init", { dataDir });
    const { Database } = await import("bun:sqlite");
    const original = Object.getOwnPropertyDescriptor(
      Database.prototype,
      "exec",
    )!;
    try {
      Database.prototype.exec = function (sql, ...args) {
        if (sql === "COMMIT") {
          this.run("ROLLBACK");
          throw new Error("commit failed first");
        }
        return this.run(sql, ...args);
      };
      await expect(
        invoke("serve.register", { dataDir, project: "proj" }),
      ).rejects.toThrow("commit failed first");
    } finally {
      Object.defineProperty(Database.prototype, "exec", original);
    }
  });
});
