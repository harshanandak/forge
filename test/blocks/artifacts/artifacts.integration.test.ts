import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cloudBinding } from "../../../src/assembly/cloud-binding.ts";
import {
  createAssembly,
  localCall,
  localContext,
} from "../../../src/assembly/index.ts";
import * as classifier from "../../../src/core/classify/classify.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { deviceProjectNamespace } from "../../../src/assembly/state-namespace.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { relay } from "../../fixtures/owner-approval.ts";

setDefaultTimeout(60_000);
const windows = process.platform === "win32";
const repo = resolve(import.meta.dirname, "../../..");
const effects = [
  "artifact:write",
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
];
const png = Buffer.from([137, 80, 78, 71, 0, 255]);
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    fs.rmSync(folder, { recursive: true, force: true });
});
interface Artifact {
  id: string;
  name: string;
  digest: string;
  size: number;
  classification: string;
  mediaType: string;
}
interface Output {
  artifact: Artifact;
  artifacts: Artifact[];
  created: boolean;
  scanned: boolean;
  personalData: boolean;
  notice?: string;
}

function project(deviceRoot?: string) {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "artifacts-")),
  );
  folders.push(base);
  const root = join(base, "project");
  const device = deviceRoot ?? join(base, "device");
  execFileSync("git", ["init", "-q", root]);
  fs.mkdirSync(join(root, ".forge"));
  fs.writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: randomUUID() }),
  );
  fs.writeFileSync(join(root, "shot.png"), png);
  const requests: string[] = [];
  const fetch = Object.assign(
    (url: string | URL | Request) => {
      requests.push(url instanceof Request ? url.url : String(url));
      return Promise.reject(new Error("no network in this test"));
    },
    { preconnect: () => undefined },
  );
  const run = async (...argv: string[]) => {
    const network = spyOn(globalThis, "fetch").mockImplementation(fetch);
    const assembly = await createAssembly({
      root,
      deviceRoot: device,
      providers: { cloudLogin: { fetch } },
    });
    try {
      return (await runCli(assembly.catalog, argv, localCall(assembly, false)))
        .envelope;
    } finally {
      await assembly.close();
      network.mockRestore();
    }
  };
  const ok = async (...argv: string[]) => {
    const envelope = await run(...argv);
    if (!envelope.ok) throw Error(JSON.stringify(envelope));
    return envelope.result as Output;
  };
  const code = async (...argv: string[]) => {
    const envelope = await run(...argv);
    return envelope.ok ? "OK" : envelope.error.code;
  };
  const approve = async (op: string, input: Record<string, unknown>) => {
    const assembly = await createAssembly({ root, deviceRoot: device });
    try {
      const actor = { kind: "human", id: "fixture" } as const;
      const invoke = (name: string, value: unknown) =>
        assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: randomUUID(),
          op: name,
          input: value,
          caller: "human",
          context: localContext(assembly, actor, "fixture"),
        });
      expect(await relay(invoke, op, input)).toMatchObject({ ok: true });
    } finally {
      await assembly.close();
    }
  };
  const install = async (grant = true) => {
    fs.cpSync(join(repo, "blocks/artifacts"), join(root, "artifacts"), {
      recursive: true,
    });
    const { digest } = (await ok(
      "block",
      "check",
      "./artifacts",
    )) as unknown as { digest: string };
    await ok("block", "add", "./artifacts");
    await approve("block.admit", { digest });
    if (grant) await approve("config.grant", { digest, effects });
  };
  const records = async <T>(
    use: (
      owner: NonNullable<Awaited<ReturnType<LocalState["open"]>>>,
      namespace: string,
    ) => T,
  ) => {
    const state = LocalState.deviceRecords(device);
    try {
      return use(
        (await state.open(true))!,
        deviceProjectNamespace("southbrick/artifacts", root),
      );
    } finally {
      await state.close();
    }
  };
  const rows = () =>
    records((owner, NAMESPACE) =>
      owner
        .list(NAMESPACE, "artifact:")
        .map((row) => row.value as Record<string, unknown>),
    );
  const keys = () =>
    records((owner, NAMESPACE) => owner.list(NAMESPACE).map((row) => row.key));
  const edit = (id: string, change: (value: object) => object) =>
    records((owner, NAMESPACE) => {
      const row = owner.get(NAMESPACE, `artifact:${id}`)!;
      owner.put(
        NAMESPACE,
        row.key,
        change(row.value as object),
        { kind: "human", id: "fixture" },
        { expectRevision: row.revision },
      );
    });
  const stored = () =>
    fs
      .readdirSync(device)
      .filter((name) => name.startsWith("artifact-store-"))
      .flatMap((name) => fs.readdirSync(join(device, name)));
  const write = (name: string, content: string | Uint8Array) =>
    fs.writeFileSync(join(root, name), content);
  const connect = () => {
    const { id } = JSON.parse(
      fs.readFileSync(join(root, ".forge/project.json"), "utf8"),
    ) as { id: string };
    write(
      ".forge/cloud.json",
      JSON.stringify({
        schema: 1,
        identity: id,
        origin: "https://cloud.example",
        project: "sample",
      }),
    );
  };
  return {
    root,
    device,
    requests,
    connect,
    run,
    ok,
    code,
    install,
    rows,
    keys,
    edit,
    stored,
    write,
  };
}

test("a copied block keeps, lists, copies out and deletes a file", async () => {
  const p = project();
  await p.install(false);
  expect(await p.code("artifact", "put", "shot.png")).toBe("GRANT_REQUIRED");
  await p.install();
  const put = await p.ok("artifact", "put", "./shot.png");
  expect(put).toMatchObject({
    artifact: {
      name: "shot.png",
      mediaType: "image/png",
      size: png.length,
      classification: "internal",
      engine: "device",
    },
    created: true,
    scanned: false,
    personalData: false,
    notice: "Not plain text, so it was not checked for secrets.",
  });
  const { id } = put.artifact;
  expect(await p.ok("artifact", "list")).toEqual({
    artifacts: [put.artifact],
    total: 1,
  } as unknown as Output);
  await p.ok("artifact", "get", id, "copy.png");
  expect(fs.readFileSync(join(p.root, "copy.png"))).toEqual(png);
  expect(await p.code("artifact", "get", id, "copy.png")).toBe(
    "INPUT_CONFLICT",
  );
  expect(await p.code("artifact", "get", id, "../copy.png")).toBe(
    "INPUT_INVALID",
  );
  await p.ok("artifact", "delete", id);
  expect(p.stored()).toEqual([]);
  expect(await p.keys()).toEqual([]);
  expect(await p.code("artifact", "delete", id)).toBe("NOT_FOUND");
  expect(await p.ok("artifact", "put", "shot.png")).toMatchObject({
    created: true,
  });
});

test("the same content is kept once", async () => {
  const p = project();
  await p.install();
  for (const name of ["a.txt", "b.txt"]) p.write(name, "same words");
  const a = await p.ok("artifact", "put", "a.txt", "--classification", "team");
  const b = await p.ok("artifact", "put", "b.txt");
  expect(b).toMatchObject({ created: false, scanned: true });
  expect(b.notice).toBeUndefined();
  expect(b.artifact).toEqual(a.artifact);
  expect(p.stored()).toHaveLength(1);
  expect(await p.rows()).toHaveLength(1);
});

test("another process keeping the same content first wins", async () => {
  const p = project();
  await p.install();
  for (const name of ["a.txt", "b.txt"]) p.write(name, "same words");
  const putMany = Reflect.get(StateOwner.prototype, "putMany");
  let other: Output | undefined;
  StateOwner.prototype.putMany = function (namespace, entries, ...rest) {
    if (other === undefined && entries[1]?.key.startsWith("digest:")) {
      const child = childPut(p, "b.txt");
      expect(child.stderr).toBe("");
      other = (JSON.parse(child.stdout) as { result: Output }).result;
    }
    return putMany.call(this, namespace, entries, ...rest);
  };
  try {
    const mine = await p.ok("artifact", "put", "a.txt");
    expect(other?.created).toBe(true);
    expect(mine.created).toBe(false);
    expect(mine.artifact).toEqual(other!.artifact);
  } finally {
    StateOwner.prototype.putMany = putMany;
  }
  expect(p.stored()).toHaveLength(1);
  expect(await p.rows()).toHaveLength(1);
});

test("content whose stored bytes are gone can be kept again", async () => {
  const p = project();
  await p.install();
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  for (const name of fs.readdirSync(p.device))
    if (name.startsWith("artifact-store-"))
      fs.rmSync(join(p.device, name), { recursive: true });
  const missing = await p.run("artifact", "get", artifact.id, "copy.png");
  expect(missing).toMatchObject({
    ok: false,
    error: await notFound(p, "art-000000000000"),
  });
  const again = await p.ok("artifact", "put", "shot.png");
  expect(again.created).toBe(true);
  await p.ok("artifact", "get", again.artifact.id, "copy.png");
});

function childPut(
  { root, device }: ReturnType<typeof project>,
  path: string,
  ...kill: ("before" | "after")[]
) {
  const script = join(repo, "test/node-fixtures/artifacts-put.ts");
  return spawnSync("node", [script, root, device, path, ...kill], {
    encoding: "utf8",
    windowsHide: true,
  });
}

async function notFound(p: ReturnType<typeof project>, id: string) {
  const answer = await p.run("artifact", "get", id, "never.png");
  if (answer.ok) throw Error("expected not found");
  expect(answer.error.code).toBe("NOT_FOUND");
  const removed = await p.run("artifact", "delete", id);
  expect(removed).toMatchObject({ ok: false, error: answer.error });
  return answer.error;
}

test("missing, unverified and other-project artifacts look the same", async () => {
  const one = project();
  const two = project(one.device);
  await one.install();
  await two.install();
  const a = await one.ok("artifact", "put", "shot.png");
  const b = await two.ok("artifact", "put", "shot.png");
  expect(b.created).toBe(true);
  expect(b.artifact.id).not.toBe(a.artifact.id);
  expect(one.stored()).toHaveLength(2);
  for (const [p, own] of [
    [one, a],
    [two, b],
  ] as const)
    expect(await p.ok("artifact", "list")).toMatchObject({
      artifacts: [{ id: own.artifact.id }],
      total: 1,
    });
  const missing = await notFound(two, "art-000000000000");
  expect(await notFound(two, a.artifact.id)).toEqual(missing);
  await two.ok("artifact", "delete", b.artifact.id);
  await one.ok("artifact", "get", a.artifact.id, "copy.png");
  await one.edit(a.artifact.id, (value) => ({
    ...value,
    state: "pending",
    expiresAt: Date.now() + 60_000,
  }));
  expect(await notFound(one, a.artifact.id)).toEqual(missing);
  expect(await one.ok("artifact", "list")).toMatchObject({ artifacts: [] });
});

for (const when of ["before", "after"] as const)
  test(`a put killed ${when} its bytes are stored leaves nothing readable`, async () => {
    const p = project();
    await p.install();
    const child = childPut(p, "shot.png", when);
    expect(child.stdout, child.stderr).toBe("killed");
    expect(child.status).not.toBe(0);
    const [left] = await p.rows();
    expect(left).toMatchObject({ state: "pending" });
    expect(await p.ok("artifact", "list")).toMatchObject({ artifacts: [] });
    await notFound(p, left!.id as string);
    p.write("other.txt", "other words");
    await p.ok("artifact", "put", "other.txt");
    expect((await p.rows()).map((row) => row.state)).toContain("pending");

    const again = await p.ok("artifact", "put", "shot.png");
    expect(again.created).toBe(true);
    expect(await p.ok("artifact", "list")).toMatchObject({ total: 2 });
    if (windows && when === "after") return;
    expect(p.stored()).not.toContain(left!.key as string);
    await p.edit(left!.id as string, (value) => ({ ...value, expiresAt: 1 }));
    await p.ok("artifact", "delete", again.artifact.id);
    expect(await p.rows()).toMatchObject([
      { name: "other.txt", state: "verified" },
    ]);
  });

test("a refused file leaves no row and no bytes", async () => {
  const p = project();
  await p.install();
  p.write("log.txt", `token ${["gh", "p_", "a1B2".repeat(9)].join("")}`);
  expect(await p.code("artifact", "put", "log.txt")).toBe("SECRET_FOUND");
  expect(await p.code("artifact", "put", "absent.txt")).toBe("NOT_FOUND");
  expect(await p.code("artifact", "put", ".git/config")).toBe("INPUT_INVALID");
  expect(await p.rows()).toEqual([]);
  expect(p.stored()).toEqual([]);
});

test("a cloud-connected project keeps files and rows on this device", async () => {
  const p = project();
  await p.install();
  p.connect();
  expect(cloudBinding(p.root, undefined).kind).toBe("bound");
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  expect(await p.ok("artifact", "list")).toMatchObject({
    artifacts: [artifact],
    total: 1,
  });
  await p.ok("artifact", "get", artifact.id, "copy.png");
  expect(fs.readFileSync(join(p.root, "copy.png"))).toEqual(png);
  expect(await p.rows()).toHaveLength(1);
  await p.ok("artifact", "delete", artifact.id);
  expect(await p.rows()).toEqual([]);
  expect(p.stored()).toEqual([]);
  expect(p.requests).toEqual([]);
  expect(
    fs
      .readdirSync(join(p.root, ".forge"))
      .filter((name) => name.startsWith("state.sqlite")),
  ).toEqual([]);
});

test("a file of exactly 16 MiB is kept, one more byte is refused with the limit", async () => {
  const p = project();
  await p.install();
  const limit = 16_777_216;
  p.write("over.bin", Buffer.alloc(limit + 1));
  const refused = await p.run("artifact", "put", "over.bin");
  expect(refused).toMatchObject({
    ok: false,
    error: {
      code: "LIMIT_EXCEEDED",
      message: "An artifact can be at most 16 MiB",
    },
  });
  expect(await p.rows()).toEqual([]);
  expect(p.stored()).toEqual([]);
  p.write("full.bin", Buffer.alloc(limit));
  const { artifact, created } = await p.ok("artifact", "put", "full.bin");
  expect(created).toBe(true);
  expect(artifact.size).toBe(limit);
  await p.ok("artifact", "get", artifact.id, "copy.bin");
  expect(fs.statSync(join(p.root, "copy.bin")).size).toBe(limit);
});

test("a put whose time runs out while its bytes are saved can be repeated", async () => {
  const p = project();
  await p.install();
  let late = 0;
  const now = Date.now;
  const real = fs.fsyncSync;
  const clock = spyOn(Date, "now").mockImplementation(() => now() + late);
  const flush = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    real(fd);
    if (p.stored().some((name) => name.startsWith(".stage-"))) late = 200_000;
  });
  try {
    expect(await p.code("artifact", "put", "shot.png")).toBe(
      "INVOCATION_TIMEOUT",
    );
    expect(late).toBeGreaterThan(0);
    flush.mockRestore();
    expect(p.stored()).toEqual([]);
    expect(await p.ok("artifact", "list")).toMatchObject({ total: 0 });
    const again = await p.ok("artifact", "put", "shot.png");
    expect(again.created).toBe(true);
    expect(p.stored()).toHaveLength(1);
    const left = (await p.rows()).find((row) => row.state !== "verified");
    await p.edit(left!.id as string, (value) => ({ ...value, expiresAt: 1 }));
    await p.ok("artifact", "put", "shot.png");
    expect(await p.rows()).toMatchObject([{ id: again.artifact.id }]);
  } finally {
    flush.mockRestore();
    clock.mockRestore();
  }
});

test("a file with only an email address is kept and the result says so", async () => {
  const p = project();
  await p.install();
  p.write("report.txt", "Written by someone@example.com");
  const kept = await p.ok("artifact", "put", "report.txt");
  expect(kept).toMatchObject({
    created: true,
    scanned: true,
    personalData: true,
    notice: "It contains an email address or phone number.",
  });
  expect(JSON.stringify(kept)).not.toContain("someone@");
});

test("a file the secret check fails on leaves no row and no bytes", async () => {
  const p = project();
  await p.install();
  p.write("report.txt", "plain words");
  const scan = spyOn(classifier, "classify").mockImplementation(() => {
    throw new RangeError("broken");
  });
  try {
    expect(await p.code("artifact", "put", "report.txt")).toBe("UNAVAILABLE");
  } finally {
    scan.mockRestore();
  }
  expect(await p.rows()).toEqual([]);
  expect(p.stored()).toEqual([]);
});

test("bytes that cannot be deleted yet do not stop later puts", async () => {
  const p = project();
  await p.install();
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  await p.edit(artifact.id, (value) => ({ ...value, state: "gc-pending" }));
  const [folder] = fs
    .readdirSync(p.device)
    .filter((name) => name.startsWith("artifact-store-"));
  const [key] = p.stored();
  const path = join(p.device, folder!, key!);
  fs.renameSync(path, `${path}.kept`);
  fs.mkdirSync(path);
  p.write("other.txt", "other words");
  await p.ok("artifact", "put", "other.txt");
  expect((await p.rows()).map((row) => row.state).sort()).toEqual([
    "gc-pending",
    "verified",
  ]);
  fs.rmdirSync(path);
  fs.renameSync(`${path}.kept`, path);
  p.write("third.txt", "third words");
  await p.ok("artifact", "put", "third.txt");
  expect((await p.rows()).map((row) => row.state)).toEqual([
    "verified",
    "verified",
  ]);
  expect(p.stored()).not.toContain(key!);
});

test("any put clears a killed put once its time has passed", async () => {
  const p = project();
  await p.install();
  childPut(p, "shot.png", windows ? "before" : "after");
  const [left] = await p.rows();
  await p.edit(left!.id as string, (value) => ({ ...value, expiresAt: 1 }));
  p.write("other.txt", "other words");
  await p.ok("artifact", "put", "other.txt");
  expect(await p.rows()).toMatchObject([{ name: "other.txt" }]);
  expect(p.stored()).not.toContain(left!.key as string);
});

test("a damaged row does not hide the others", async () => {
  const p = project();
  await p.install();
  p.write("other.txt", "other words");
  const damaged = await p.ok("artifact", "put", "other.txt");
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  await p.edit(damaged.artifact.id, (value) => ({ ...value, size: "big" }));
  expect(await p.ok("artifact", "list")).toMatchObject({
    artifacts: [artifact],
    total: 1,
  });
});

test("an interrupted delete is finished by the next put", async () => {
  const p = project();
  await p.install();
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  await p.edit(artifact.id, (value) => ({ ...value, state: "gc-pending" }));
  p.write("other.txt", "other words");
  await p.ok("artifact", "put", "other.txt");
  expect(await p.rows()).toMatchObject([{ name: "other.txt" }]);
  expect(p.stored()).toHaveLength(1);
});

test("rows with extra or missing fields stay readable, names are escaped", async () => {
  const p = project();
  await p.install();
  const { artifact } = await p.ok("artifact", "put", "shot.png");
  await p.edit(artifact.id, (value) => ({
    ...value,
    name: "../a‮<b>\u0007\n.png",
    sharedWith: ["later"],
  }));
  const { artifacts } = await p.ok("artifact", "list");
  expect(artifacts[0]!.name).toBe(
    "../a\\u{202e}\\u{3c}b\\u{3e}\\u{7}\\u{a}.png",
  );
  await p.ok("artifact", "get", artifact.id, "copy.png");
  expect(fs.readdirSync(p.root)).toContain("copy.png");
  await p.edit(artifact.id, (value) => {
    const { id, key, digest, size, state } = value as Record<string, unknown>;
    return { id, key, digest, size, state };
  });
  expect(await p.ok("artifact", "list")).toMatchObject({
    artifacts: [{ id: artifact.id, name: "", classification: "internal" }],
  });
  await p.ok("artifact", "get", artifact.id, "second.png");
  expect(await p.ok("artifact", "put", "shot.png")).toMatchObject({
    created: false,
    artifact: { id: artifact.id },
  });
});

test("a fresh install has no artifact commands and the same default list", async () => {
  const p = project();
  const list = async () => {
    const assembly = await createAssembly({
      root: p.root,
      deviceRoot: p.device,
    });
    try {
      return assembly.catalog.list().map((entry) => entry.op);
    } finally {
      await assembly.close();
    }
  };
  const before = await list();
  expect(before.filter((op) => /artifact/i.test(op))).toEqual([]);
  await p.install(false);
  const names = [
    ...["put", "list", "get", "delete"],
    ...["offer", "offers", "withdraw", "fetch"],
  ].map((n) => `artifact.${n}`);
  expect((await list()).sort()).toEqual([...before, ...names].sort());
});
