import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactStoreService,
  MAX_ARTIFACT_BYTES,
  type ArtifactStoreService,
} from "../../../src/assembly/artifact-store-service.ts";
import * as classifier from "../../../src/core/classify/classify.ts";

const effects = [
  "artifact-store:read",
  "artifact-store:write",
  "files:read",
  "files:write",
];
const digestOf = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
const limits = { maxBytes: 100 };
const options = { ...limits, expectedDigest: digestOf(bytes) };
let base: string;
let root: string;
let deviceRoot: string;

beforeEach(() => {
  base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "artifact-service-")),
  );
  root = join(base, "project");
  deviceRoot = join(root, "device");
  for (const folder of [
    root,
    deviceRoot,
    join(root, ".git"),
    join(root, "sub"),
  ])
    fs.mkdirSync(folder);
  fs.writeFileSync(join(root, "shot.png"), bytes);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function service(
  owner: Partial<Parameters<typeof createArtifactStoreService>[1]> = {},
  scope: Partial<Parameters<typeof createArtifactStoreService>[0]> = {},
): ArtifactStoreService {
  const git = join(root, ".git");
  return createArtifactStoreService(
    {
      op: "probe.run",
      effects,
      signal: new AbortController().signal,
      deadline: Date.now() + 60_000,
      processContainment: "supervised",
      ...scope,
    },
    {
      deviceRoot,
      namespace: "example.org/one",
      project: "project-one",
      openFiles: () =>
        Promise.resolve({
          ownership: "owned" as const,
          value: { roots: { project: root, git, common: git } },
          close: () => Promise.resolve(),
        }),
      ...owner,
    },
  );
}
const failure = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return (error as { error?: { code: string; message: string } }).error;
  }
  return { code: "RESOLVED", message: "" };
};
const code = async (run: () => Promise<unknown>) => (await failure(run))?.code;
const storedNames = () =>
  fs
    .readdirSync(deviceRoot)
    .flatMap((folder) => fs.readdirSync(join(deviceRoot, folder)));
const write = (name: string, content: string | Uint8Array) =>
  fs.writeFileSync(join(root, name), content);

test("a binary file round-trips, then delete leaves nothing", async () => {
  const store = service();
  const key = randomUUID();
  expect(await store.putFile(key, "shot.png", limits)).toEqual({
    digest: options.expectedDigest,
    size: bytes.length,
    created: true,
    scanned: false,
    personalData: false,
  });
  expect(await store.stat(key)).toEqual({ size: bytes.length });
  expect(await store.getFile(key, "new/copy.png", options)).toEqual({
    size: bytes.length,
  });
  expect(fs.readFileSync(join(root, "new/copy.png"))).toEqual(bytes);
  expect(await store.delete(key)).toBe(true);
  expect(await store.stat(key)).toBeUndefined();
  expect(await store.delete(key)).toBe(false);
  expect(storedNames()).toEqual([]);
}, 5000);

for (const [label, other] of [
  ["block", { namespace: "example.org/two" }],
  ["project", { project: "project-two" }],
] as const)
  test(`another ${label} cannot see, read or delete the bytes`, async () => {
    const key = randomUUID();
    await service().putFile(key, "shot.png", limits);
    const stranger = service(other);
    expect(await stranger.stat(key)).toBeUndefined();
    expect(await code(() => stranger.getFile(key, "copy", options))).toBe(
      "NOT_FOUND",
    );
    expect(await stranger.delete(key)).toBe(false);
    expect(await service().stat(key)).toEqual({ size: bytes.length });
  }, 5000);

test("a source claimed during a read keeps the bytes and their size back", async () => {
  const key = randomUUID();
  await service().putFile(key, "shot.png", limits);
  const asked: unknown[] = [];
  const store = service({
    checkSource: (...args) => {
      asked.push(args);
      return Promise.resolve(() => {
        throw new Error("claimed");
      });
    },
  });
  await expect(store.stat(key)).rejects.toThrow("claimed");
  await expect(store.getFile(key, "copy.png", options)).rejects.toThrow(
    "claimed",
  );
  expect(fs.existsSync(join(root, "copy.png"))).toBe(false);
  expect(asked).toEqual([
    [false, "project-one"],
    [false, "project-one"],
  ]);
}, 5000);

test("only regular files inside the project can be read or created", async () => {
  fs.writeFileSync(join(base, "outside"), bytes);
  fs.symlinkSync(join(base, "outside"), join(root, "file-link"));
  fs.symlinkSync(base, join(root, "folder-link"));
  fs.linkSync(join(base, "outside"), join(root, "hard-link"));
  write(".git/config", bytes);
  write("device/owner.json", bytes);
  fs.mkdirSync(join(root, "sub/.GIT"));
  write("sub/.GIT/config", bytes);
  fs.mkdirSync(join(root, ".forge"));
  write(".forge/project.json", bytes);
  const store = service();
  const key = randomUUID();
  const kept = randomUUID();
  await store.putFile(kept, "shot.png", limits);
  for (const path of [
    join(base, "outside"),
    join(root, "shot.png"),
    "../outside",
    "sub/../shot.png",
    "file-link",
    "folder-link/outside",
    "hard-link",
    "sub",
    ".git/config",
    "sub/.GIT/config",
    ".forge/project.json",
    "device/owner.json",
  ]) {
    expect([path, await code(() => store.putFile(key, path, limits))]).toEqual([
      path,
      "INPUT_INVALID",
    ]);
    expect([
      path,
      await code(() => store.getFile(kept, path, options)),
    ]).toEqual([path, "INPUT_INVALID"]);
  }
  for (const path of ["../new", "folder-link/new", ".git/new", "device/new"])
    expect([
      path,
      await code(() => store.getFile(kept, path, options)),
    ]).toEqual([path, "INPUT_INVALID"]);
  expect(await store.stat(key)).toBeUndefined();
  expect(fs.readdirSync(base).sort()).toEqual(["outside", "project"]);
  expect(await code(() => store.putFile(key, "absent", limits))).toBe(
    "NOT_FOUND",
  );
}, 10_000);

for (const [label, swap] of [
  ["another file", (path: string) => fs.writeFileSync(path, bytes)],
  ["a link out", (path: string) => fs.symlinkSync(join(base, "secret"), path)],
] as const)
  test(`a file swapped for ${label} after the check is refused`, async () => {
    fs.writeFileSync(join(base, "secret"), "outside");
    const path = join(root, "shot.png");
    const real = fs.openSync;
    const open = spyOn(fs, "openSync").mockImplementation((file, ...rest) => {
      if (file === path && !fs.existsSync(`${path}.old`)) {
        fs.renameSync(path, `${path}.old`);
        swap(path);
      }
      return real(file, ...rest);
    });
    try {
      const store = service();
      const key = randomUUID();
      expect(await code(() => store.putFile(key, "shot.png", limits))).not.toBe(
        "RESOLVED",
      );
      expect(fs.existsSync(`${path}.old`)).toBe(true);
      expect(await store.stat(key)).toBeUndefined();
    } finally {
      open.mockRestore();
    }
  }, 5000);

test("an existing output file is never replaced", async () => {
  const store = service();
  const key = randomUUID();
  await store.putFile(key, "shot.png", limits);
  const mine = Buffer.from([255, 0, 7]);
  write("taken", mine);
  expect(await code(() => store.getFile(key, "taken", options))).toBe(
    "INPUT_CONFLICT",
  );
  expect(fs.readFileSync(join(root, "taken"))).toEqual(mine);
  expect(fs.readdirSync(root)).not.toContain("taken.lock");
}, 5000);

test("an output file that appears during the copy is kept", async () => {
  const store = service();
  const key = randomUUID();
  await store.putFile(key, "shot.png", limits);
  const real = fs.linkSync;
  const link = spyOn(fs, "linkSync").mockImplementation((from, to) => {
    if (to === join(root, "raced")) write("raced", "mine");
    real(from, to);
  });
  try {
    expect(await code(() => store.getFile(key, "raced", options))).toBe(
      "INPUT_CONFLICT",
    );
  } finally {
    link.mockRestore();
  }
  expect(fs.readFileSync(join(root, "raced"), "utf8")).toBe("mine");
  expect(fs.readdirSync(root)).not.toContain("raced.lock");
}, 5000);

test("a copy that cannot finish leaves no file, so a second try works", async () => {
  const store = service();
  const key = randomUUID();
  await store.putFile(key, "shot.png", limits);
  const real = fs.unlinkSync;
  let failures = 1;
  const unlink = spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (path === join(root, "late.lock") && failures-- > 0)
      throw Object.assign(new Error("input/output error"), { code: "EIO" });
    real(path);
  });
  try {
    expect(await code(() => store.getFile(key, "late", options))).not.toBe(
      "RESOLVED",
    );
  } finally {
    unlink.mockRestore();
  }
  expect(failures).toBeLessThan(1);
  expect(fs.readdirSync(root)).not.toContain("late");
  expect(fs.readdirSync(root)).not.toContain("late.lock");
  expect(await store.getFile(key, "late", options)).toEqual({
    size: bytes.length,
  });
}, 5000);

test("a copy checks the digest and writes nothing when it is wrong or missing", async () => {
  const store = service();
  const key = randomUUID();
  await store.putFile(key, "shot.png", limits);
  const wrong = { ...limits, expectedDigest: digestOf(Buffer.from("x")) };
  expect(await code(() => store.getFile(key, "copy", wrong))).toBe(
    "VERIFY_FAILED",
  );
  expect(
    await code(() => store.getFile(key, "copy", limits as typeof options)),
  ).toBe("INPUT_INVALID");
  expect(fs.existsSync(join(root, "copy"))).toBe(false);
}, 5000);

test("one key never holds two different files", async () => {
  const store = service();
  const key = randomUUID();
  await store.putFile(key, "shot.png", limits);
  expect(await store.putFile(key, "shot.png", limits)).toMatchObject({
    created: false,
  });
  write("other", "plain words");
  expect(await code(() => store.putFile(key, "other", limits))).toBe(
    "VERIFY_FAILED",
  );
}, 5000);

test("a caller limit is enforced on write and on read", async () => {
  const store = service();
  const key = randomUUID();
  const small = { ...options, maxBytes: bytes.length - 1 };
  expect(await code(() => store.putFile(key, "shot.png", small))).toBe(
    "LIMIT_EXCEEDED",
  );
  await store.putFile(key, "shot.png", limits);
  expect(await code(() => store.getFile(key, "copy", small))).toBe(
    "LIMIT_EXCEEDED",
  );
  expect(fs.existsSync(join(root, "copy"))).toBe(false);
}, 5000);

test("a block cannot raise the service size cap", async () => {
  const huge = { maxBytes: Number.MAX_SAFE_INTEGER };
  write("full", Buffer.alloc(MAX_ARTIFACT_BYTES));
  write("over", Buffer.alloc(MAX_ARTIFACT_BYTES + 1));
  const store = service();
  expect(await store.putFile(randomUUID(), "full", huge)).toMatchObject({
    size: MAX_ARTIFACT_BYTES,
  });
  expect(await code(() => store.putFile(randomUUID(), "over", huge))).toBe(
    "LIMIT_EXCEEDED",
  );
}, 20_000);

const madeUpSecret = ["gh", "p_", "a1B2".repeat(9)].join("");
const filler = (length: number) =>
  "plain words here\n".repeat(Math.ceil(length / 17)).slice(0, length);
for (const [label, before, after] of [
  ["start", 0, 250_000],
  ["end", 250_000, 0],
  ["first scan boundary", classifier.MAX_CLASSIFY_INPUT_LENGTH - 7, 150_000],
] as const)
  test(`a secret at the ${label} of a text file stops the put before storing`, async () => {
    write("log", `${filler(before)} ${madeUpSecret} ${filler(after)}`);
    const refused = await failure(() =>
      service().putFile(randomUUID(), "log", { maxBytes: 1_000_000 }),
    );
    expect(refused?.code).toBe("SECRET_FOUND");
    expect(JSON.stringify(refused)).not.toContain(madeUpSecret.slice(4, 12));
    expect(fs.readdirSync(deviceRoot)).toEqual([]);
  }, 20_000);

test("a file with only an email address or phone number is stored and flagged", async () => {
  const put = (name: string, content: string) => {
    write(name, content);
    return service().putFile(randomUUID(), name, { maxBytes: 1_000_000 });
  };
  const flagged = { created: true, scanned: true, personalData: true };
  const email = "Contact: someone@example.com";
  expect(await put("email", email)).toMatchObject(flagged);
  expect(await put("late", filler(250_000) + email)).toMatchObject(flagged);
  expect(await put("first", email + filler(250_000))).toMatchObject(flagged);
  expect(await put("phone", "Call +1 415 555 2671")).toMatchObject(flagged);
  expect(await put("none", "plain words")).toMatchObject({
    scanned: true,
    personalData: false,
  });
  const stored = storedNames();
  expect(await code(() => put("both", `${email} ${madeUpSecret}`))).toBe(
    "SECRET_FOUND",
  );
  expect(storedNames()).toEqual(stored);
}, 20_000);

test("a text the classifier fails on or cannot decide is refused", async () => {
  const put = () => service().putFile(randomUUID(), "log", limits);
  write("log", "private words");
  const scan = spyOn(classifier, "classify").mockImplementation(() => {
    throw new RangeError("private words");
  });
  try {
    const refused = await failure(put);
    expect(refused?.code).toBe("UNAVAILABLE");
    expect(JSON.stringify(refused)).not.toContain("private words");
    scan.mockReturnValue({
      label: "secret-denied",
      hasNonPiiFinding: true,
      findings: [{ rule: "encoded/budget", start: 0, end: 13 }],
      rendered: classifier.REDACTED,
    });
    expect(await code(put)).toBe("SECRET_FOUND");
  } finally {
    scan.mockRestore();
  }
  expect(fs.readdirSync(deviceRoot)).toEqual([]);
}, 5000);

test("clean text is scanned; a NUL byte or bad UTF-8 makes a file binary", async () => {
  write("clean", filler(250_000));
  write("zero", `${madeUpSecret}\0`);
  write("bad", Buffer.concat([Buffer.from(madeUpSecret), Buffer.from([255])]));
  const put = (name: string) =>
    service().putFile(randomUUID(), name, { maxBytes: 1_000_000 });
  expect(await put("clean")).toMatchObject({ scanned: true });
  expect(await put("zero")).toMatchObject({ scanned: false });
  expect(await put("bad")).toMatchObject({ scanned: false });
}, 20_000);

test("each method needs each of its declared effects", async () => {
  const key = randomUUID();
  await service().putFile(key, "shot.png", limits);
  const without = (effect: string) =>
    service({}, { effects: effects.filter((name) => name !== effect) });
  const put = (store: ArtifactStoreService) =>
    store.putFile(randomUUID(), "shot.png", limits);
  const get = (store: ArtifactStoreService) =>
    store.getFile(key, "copy", options);
  for (const [effect, run] of [
    ["artifact-store:write", put],
    ["files:read", put],
    ["artifact-store:read", get],
    ["files:write", get],
    ["artifact-store:read", (store) => store.stat(key)],
    ["artifact-store:write", (store) => store.delete(key)],
  ] as [string, (store: ArtifactStoreService) => Promise<unknown>][])
    expect([effect, await code(() => run(without(effect)))]).toEqual([
      effect,
      "EFFECT_UNDECLARED",
    ]);
  expect(storedNames()).toEqual([key]);
  expect(fs.existsSync(join(root, "copy"))).toBe(false);
}, 5000);

test("a project without an identity is refused", async () => {
  const store = service({ project: undefined });
  expect(await code(() => store.stat(randomUUID()))).toBe("CONTEXT_MISSING");
}, 5000);

for (const stop of ["cancel", "deadline"] as const)
  test(`a ${stop} at any step leaves no stored bytes and no partial file`, async () => {
    write("log", filler(250_000));
    const large = { maxBytes: 1_000_000 };
    const [key, added] = [randomUUID(), randomUUID()];
    const { digest } = await service().putFile(key, "log", large);
    const expected =
      stop === "cancel" ? "SERVICE_EXPIRED" : "INVOCATION_TIMEOUT";
    const before = fs.readdirSync(root).sort();
    let checks = 0;
    const stopAt = (step: number) => {
      const controller = new AbortController();
      checks = 0;
      const deadlineNow = () => {
        if (++checks < step) return 0;
        if (stop === "deadline") return 2;
        controller.abort();
        return 0;
      };
      return service(
        {},
        { signal: controller.signal, deadline: 1, deadlineNow },
      );
    };
    const steps = async (
      run: (store: ArtifactStoreService) => Promise<unknown>,
    ) => {
      let refused = 0;
      for (let step = 1; ; step++) {
        const result = await code(() => run(stopAt(step)));
        if (result === "RESOLVED") {
          expect(checks).toBeLessThanOrEqual(step);
          return refused;
        }
        expect(result).toBe(expected);
        expect(storedNames()).toEqual([key]);
        expect(fs.readdirSync(root).sort()).toEqual(before);
        refused++;
      }
    };
    expect(
      await steps((store) =>
        store.getFile(key, "copy", { ...large, expectedDigest: digest }),
      ),
    ).toBeGreaterThan(3);
    fs.rmSync(join(root, "copy"));
    expect(
      await steps((store) => store.putFile(added, "log", large)),
    ).toBeGreaterThan(6);
    expect(await service().delete(added)).toBe(true);
    expect(await steps((store) => store.delete(key))).toBe(
      stop === "cancel" ? 1 : 2,
    );
    expect(storedNames()).toEqual([]);
  }, 30_000);

test("a deadline that passes while the bytes are being saved stores nothing", async () => {
  let now = 0;
  const real = fs.fsyncSync;
  const flush = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    real(fd);
    now = 2;
  });
  try {
    const store = service({}, { deadline: 1, deadlineNow: () => now });
    expect(
      await code(() => store.putFile(randomUUID(), "shot.png", limits)),
    ).toBe("INVOCATION_TIMEOUT");
    expect(flush).toHaveBeenCalled();
  } finally {
    flush.mockRestore();
  }
  expect(storedNames()).toEqual([]);
}, 5000);
