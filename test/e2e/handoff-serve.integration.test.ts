import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectComments,
  startHandoffServer,
  type HandoffServer,
} from "../../tools/e2e/handoff/serve.ts";

setDefaultTimeout(30_000);

type Reply = {
  readonly status: number;
  readonly body: unknown;
};
type Created = {
  readonly id: string;
};
type Claim = {
  readonly generation: number;
};
type Head = {
  readonly id: string;
  readonly revision: number;
  readonly current: string;
};
type Orient = {
  readonly id: string;
  readonly pack: string;
};
type Failure = {
  readonly error: {
    readonly code: string;
  };
};

const checkoutRoot = fileURLToPath(new URL("../../", import.meta.url));

const stateDir = (name: string) =>
  mkdtempSync(join(tmpdir(), `forge-handoff-${name}-`));

function fileLinkProbe():
  { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const probe = mkdtempSync(join(tmpdir(), "forge-handoff-link-probe-"));
  try {
    writeFileSync(join(probe, "target"), "x");
    symlinkSync(join(probe, "target"), join(probe, "link"), "file");
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM") throw error;
    return { ok: false, reason: "file symlink creation denied with EPERM" };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const fileLinkProbeResult = fileLinkProbe();
const fileLinkTest = fileLinkProbeResult.ok ? test : test.skip;

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
    }
    return output.split("\n", 1)[0] ?? "";
  } finally {
    reader.releaseLock();
  }
}

async function command(
  server: HandoffServer,
  tool: string,
  input: Record<string, unknown>,
  principal = "claude-code",
): Promise<Reply> {
  const response = await fetch(`${server.url}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, principal }),
  });
  return { status: response.status, body: await response.json() };
}

const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};

async function claimedIssue(server: HandoffServer) {
  const created = resultOf<Created>(
    await command(server, "issue_create", { title: "Persistent handoff" }),
  );
  const claim = resultOf<Claim>(
    await command(server, "issue_claim", {
      id: created.id,
      ttlSeconds: 600,
    }),
  );
  return { id: created.id, generation: claim.generation };
}

async function writeHead(
  server: HandoffServer,
  input: Record<string, unknown>,
) {
  const reply = await command(server, "head_write", input);
  return { reply, head: resultOf<Head>(reply) };
}

const headInput = (
  id: string,
  generation: number,
  current: string,
  intent: string,
) => ({
  id,
  expectRevision: 0,
  current,
  leaseGeneration: generation,
  intent_id: intent,
});

test("a fresh state dir listens on loopback with the project provisioned", async () => {
  const dir = stateDir("fresh");
  const server = await startHandoffServer({ stateDir: dir, port: 0 });
  try {
    expect(new URL(server.url).hostname).toBe("127.0.0.1");
    const created = resultOf<Created>(
      await command(server, "issue_create", { title: "Provision proof" }),
    );
    expect(created.id).toBe("forge-1");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reopening one state dir serves the persisted issue HEAD and revision", async () => {
  const dir = stateDir("restart");
  const first = await startHandoffServer({ stateDir: dir, port: 0 });
  try {
    const issue = await claimedIssue(first);
    const input = headInput(
      issue.id,
      issue.generation,
      "committed-before-restart",
      "restart-head-1",
    );
    const { head } = await writeHead(first, input);
    expect(head.revision).toBe(1);
  } finally {
    await first.close();
  }
  const reopened = await startHandoffServer({ stateDir: dir, port: 0 });
  try {
    const oriented = resultOf<Orient>(
      await command(reopened, "issue_orient", { id: "forge-1" }),
    );
    expect(oriented.pack).toContain("Issue HEAD: revision 1, clear");
    expect(oriented.pack).toContain("Current: committed-before-restart");
  } finally {
    await reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one intent and payload replay their original result after restart without a second write", async () => {
  const dir = stateDir("intent");
  const first = await startHandoffServer({ stateDir: dir, port: 0 });
  const seeded = await (async () => {
    try {
      const issue = await claimedIssue(first);
      const input = headInput(
        issue.id,
        issue.generation,
        "committed-before-loss",
        "restart-intent-1",
      );
      const original = (await writeHead(first, input)).reply;
      return { input, original };
    } finally {
      await first.close();
    }
  })();
  const reopened = await startHandoffServer({ stateDir: dir, port: 0 });
  try {
    const replayed = await command(reopened, "head_write", seeded.input);
    expect(replayed).toEqual(seeded.original);
    expect(resultOf<Head>(replayed).revision).toBe(1);
    const oriented = resultOf<Orient>(
      await command(reopened, "issue_orient", { id: "forge-1" }),
    );
    expect(oriented.pack).toContain("Issue HEAD: revision 1, clear");
    expect(oriented.pack).not.toContain("Issue HEAD: revision 2");
  } finally {
    await reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the startup line prints only the loopback URL without filesystem paths", async () => {
  const dir = stateDir("startup");
  const child = Bun.spawn(
    [process.execPath, "tools/e2e/handoff/serve.ts", dir, "0"],
    {
      cwd: checkoutRoot,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  try {
    const line = await firstLine(child.stdout);
    const startup = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(startup)).toEqual(["url"]);
    expect(new URL(String(startup.url)).hostname).toBe("127.0.0.1");
    expect(line).not.toContain(dir);
    expect(line).not.toContain(checkoutRoot);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a dot-prefixed state dir inside the checkout is refused", async () => {
  const dir = join(checkoutRoot, "..handoff");
  let server: HandoffServer | undefined;
  try {
    try {
      server = await startHandoffServer({ stateDir: dir, port: 0 });
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("outside the repository");
    }
    expect(server).toBeUndefined();
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

fileLinkTest(
  fileLinkProbeResult.ok
    ? "a project.sqlite symlink into the checkout is refused without changing its target"
    : `a project.sqlite symlink into the checkout is refused without changing its target (skipped: ${fileLinkProbeResult.reason})`,
  async () => {
    const dir = stateDir("sqlite-link");
    const target = join(checkoutRoot, `.handoff-sqlite-target-${process.pid}`);
    writeFileSync(target, "unchanged", { mode: 0o600 });
    try {
      symlinkSync(target, join(dir, "project.sqlite"), "file");
      await expect(
        startHandoffServer({ stateDir: dir, port: 0 }),
      ).rejects.toThrow("project.sqlite must not be a symlink");
      expect(readFileSync(target, "utf8")).toBe("unchanged");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(target, { force: true });
    }
  },
);

test("a non-loopback bind is refused", async () => {
  const dir = stateDir("bind");
  try {
    await expect(
      startHandoffServer({ stateDir: dir, port: 0, hostname: "0.0.0.0" }),
    ).rejects.toThrow("127.0.0.1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two state dirs hold independent projects", async () => {
  const firstDir = stateDir("independent-a");
  const secondDir = stateDir("independent-b");
  const first = await startHandoffServer({ stateDir: firstDir, port: 0 });
  const second = await startHandoffServer({ stateDir: secondDir, port: 0 });
  try {
    const one = resultOf<Created>(
      await command(first, "issue_create", { title: "First project" }),
    );
    const missing = await command(second, "issue_orient", { id: one.id });
    expect(missing.status).toBe(404);
    expect((missing.body as Failure).error.code).toBe("NOT_FOUND");
    const two = resultOf<Created>(
      await command(second, "issue_create", { title: "Second project" }),
    );
    expect([one.id, two.id]).toEqual(["forge-1", "forge-1"]);
  } finally {
    await Promise.all([first.close(), second.close()]);
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test("inspection reads every page of a long comment history and refuses a malformed page", async () => {
  const comment = (n: number) => ({
    key: `comment:work-1:${n}`,
    value: { body: `c${n}` },
  });
  const pages = new Map<unknown, unknown>([
    [undefined, { records: [comment(1)], truncated: true, cursor: "p2" }],
    ["p2", { records: [comment(2)], truncated: true, cursor: "p3" }],
    ["p3", { records: [comment(3)] }],
  ]);
  const read = (input: Record<string, unknown>) =>
    Promise.resolve(pages.get(input.cursor));
  expect(await inspectComments(read, "forge-1")).toEqual(
    [1, 2, 3].map((n) => ({ id: `comment:work-1:${n}`, body: `c${n}` })),
  );
  pages.set("p3", { records: "x" });
  expect(await inspectComments(read, "forge-1")).toBeUndefined();
  const refused = new Response(null, { status: 503 });
  pages.set("p3", refused);
  expect(await inspectComments(read, "forge-1")).toBe(refused);
});

test("handoff checkpoints comment history and reads it after restart", async () => {
  const dir = stateDir("history");
  let server = await startHandoffServer({ stateDir: dir });
  try {
    const { id } = resultOf<Created>(
      await command(server, "issue_create", { title: "History" }),
    );
    for (let index = 0; index < 32; index++) {
      resultOf(
        await command(server, "issue_comment", {
          id,
          body: String(index).padEnd(16384, "x"),
        }),
      );
    }
    await server.close();
    server = await startHandoffServer({ stateDir: dir });
    const inspected = await fetch(server.url + "/inspect", {
      method: "POST",
      body: JSON.stringify({ issue: id }),
    });
    expect(inspected.status).toBe(200);
    const page = (await inspected.json()) as { comments: { body: string }[] };
    expect(page.comments).toHaveLength(32);
    expect(page.comments.map((comment) => comment.body)).toContain(
      "0".padEnd(16384, "x"),
    );
    resultOf(
      await command(server, "issue_comment", { id, body: "After restart" }),
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff reads leave the database alone when maintenance is due", async () => {
  const dir = stateDir("reads");
  const server = await startHandoffServer({ stateDir: dir });
  const watcher = new Database(join(dir, "project.sqlite"), { readonly: true });
  const version = () => watcher.query("PRAGMA data_version").get();
  try {
    const { id } = resultOf<Created>(
      await command(server, "issue_create", { title: "Idle" }),
    );
    setSystemTime(new Date(Date.now() + 120_000));
    const before = version();
    resultOf(await command(server, "issue_show", { id }));
    resultOf(await command(server, "issue_list", {}));
    expect(version()).toEqual(before);
    resultOf(await command(server, "issue_comment", { id, body: "Write" }));
    expect(version()).not.toEqual(before);
  } finally {
    setSystemTime();
    watcher.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handoff returns a structured 413 above the transport cutoff", async () => {
  const dir = stateDir("oversize");
  const server = await startHandoffServer({ stateDir: dir });
  try {
    const reply = await command(server, "issue_create", {
      title: "x".repeat(1024 * 1024),
    });
    expect(reply.status).toBe(413);
    expect((reply.body as Failure).error.code).toBe("INPUT_INVALID");
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
