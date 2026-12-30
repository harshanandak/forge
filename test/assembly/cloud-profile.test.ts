import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  cloudTokenReference,
  credentialStore,
  credentialTokenHandle,
  MAX_BOUND_PROJECTS,
  openCloudFiles,
  parseDeviceCredential,
  parseFanoutCredential,
  PROJECT_CREDENTIAL_FILE,
  readBinding,
  resolveTarget,
  writeBinding,
  writeTunnelBinding,
  BACKUP_FILE,
  BINDING_PATH,
  CREDENTIAL_FILE,
} from "../../src/assembly/cloud-profile.ts";
import {
  resolveCredential,
  resolveProjectCredential,
} from "../../src/assembly/cloud-credential.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import type { Unavailable } from "../../src/generated/types.ts";
import { MAX_FANOUT_PROJECTS } from "../../src/contract/fanout.ts";
import type { DeviceFiles } from "../../src/ports/device-files.ts";
import {
  bindingFor,
  credentialJson,
  DAY,
  entry,
  ORIGIN,
  OTHER_ORIGIN,
  OTHER_PROJECT_ID,
  PROJECT,
  PROJECT_ID,
  sandbox,
  SECRET,
  tokenFor,
  type Sandbox,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);
const NOW = Date.UTC(2026, 10, 11);

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return "NO_FAILURE";
}
async function asyncCodeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return "NO_FAILURE";
}
async function asyncFailure(
  run: () => Promise<unknown>,
): Promise<ForgeFailure> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error;
    throw error;
  }
  throw new Error("expected a failure");
}
const fileText = (path: string): string => readFileSync(path, "utf8");
const noWait = () => Promise.resolve();

const invalidCredentials: [string, string | Record<string, unknown>][] = [
  ["text that is not JSON", "not json"],
  ["an array", "[]"],
  ["another format", { format: "forge/device-credential/2" }],
  ["an id that is not 16 hex digits", { id: "xyz" }],
  ["a token of the wrong shape", { token: `bearer ${SECRET}` }],
  ["a token that names another id", { token: tokenFor("ffffffffffffffff") }],
  ["a different device", { device: "someone-else" }],
  ["an expiry that is a number", { expiresAt: NOW + DAY }],
  ["an expiry that is only a date", { expiresAt: "2026-12-11" }],
  ["an expiry already past", { expiresAt: new Date(NOW - 1).toISOString() }],
  ["an expiry exactly now", { expiresAt: new Date(NOW).toISOString() }],
  [
    "an expiry beyond 91 days",
    { expiresAt: new Date(NOW + 92 * DAY).toISOString() },
  ],
  ["an unknown field", { extra: "x" }],
  ["no token", { token: undefined }],
];

test("a Worker credential is parsed to its four fields and expiry stays the ISO string", () => {
  const parsed = parseDeviceCredential(credentialJson(NOW), "dev-1", NOW);
  expect(parsed).toEqual({
    id: "0123456789abcdef",
    token: tokenFor(),
    device: "dev-1",
    expiresAt: new Date(NOW + 30 * DAY).toISOString(),
  });
}, 10_000);

for (const [name, change] of invalidCredentials)
  test(`a credential with ${name} is refused and the token is not quoted`, () => {
    const text =
      typeof change === "string" ? change : credentialJson(NOW, change);
    try {
      parseDeviceCredential(text, "dev-1", NOW);
    } catch (error) {
      expect(error).toBeInstanceOf(ForgeFailure);
      const failed = error as ForgeFailure;
      expect(failed.error.code).toBe("UNAVAILABLE");
      expect(JSON.stringify(failed.error)).not.toContain(SECRET);
      expect(JSON.stringify(failed.error)).not.toContain("fct_");
      return;
    }
    throw new Error("expected a refusal");
  }, 10_000);

test("a saved credential is found by its exact origin, project UUID and project name only", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const saved = entry(NOW);
    const { expiresAt: _expiresAt, ...unknown } = saved;
    await store.save(unknown);
    const key = { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT };
    expect(store.lookup(key, NOW + 3650 * DAY)).toEqual({
      id: saved.id,
      token: saved.token,
      device: saved.device,
    });
    await store.save(saved);
    expect(store.lookup(key, NOW)).toEqual({
      id: saved.id,
      token: saved.token,
      device: saved.device,
      expiresAt: saved.expiresAt,
    });
    for (const other of [
      { ...key, origin: OTHER_ORIGIN },
      { ...key, identity: OTHER_PROJECT_ID },
      { ...key, project: "other-project" },
      { ...key, origin: `${ORIGIN}:8443` },
    ])
      expect(store.lookup(other, NOW)).toBeUndefined();
    expect(store.lookup(key, NOW + 31 * DAY)).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test("another project binds and saves its own entry without touching the first", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const first = entry(NOW);
    const second = entry(NOW, {
      identity: OTHER_PROJECT_ID,
      origin: OTHER_ORIGIN,
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", "P".repeat(43)),
    });
    await store.save(first);
    await store.save(second);
    expect(
      store.lookup(
        { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
        NOW,
      )?.id,
    ).toBe(first.id);
    expect(
      store.lookup(
        { origin: OTHER_ORIGIN, identity: OTHER_PROJECT_ID, project: PROJECT },
        NOW,
      )?.id,
    ).toBe(second.id);
    expect(store.associations(PROJECT_ID)).toEqual([
      { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
    ]);
    expect(store.associations("33333333-3333-4333-8333-333333333333")).toEqual(
      [],
    );
  } finally {
    s.close();
  }
}, 20_000);

test("the 65th project bound to one origin is refused and the first 64 stay", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const identities = Array.from({ length: MAX_BOUND_PROJECTS + 1 }, () =>
      randomUUID(),
    );
    const bound = (index: number) =>
      entry(NOW, {
        identity: identities[index] ?? randomUUID(),
        project: `p${index}`,
        id: index.toString(16).padStart(16, "0"),
        token: tokenFor(index.toString(16).padStart(16, "0"), SECRET),
      });
    for (let index = 0; index < MAX_BOUND_PROJECTS; index++)
      await store.save(bound(index));
    const refused = await asyncCodeOf(() =>
      store.save(bound(MAX_BOUND_PROJECTS)),
    );
    expect(refused).toBe("INPUT_INVALID");
    expect(store.boundForOrigin(ORIGIN)).toHaveLength(MAX_BOUND_PROJECTS);
    const again = bound(0);
    await store.save({ ...again, token: tokenFor(again.id, "Q".repeat(43)) });
    expect(store.boundForOrigin(ORIGIN)).toHaveLength(MAX_BOUND_PROJECTS);
  } finally {
    s.close();
  }
}, 60_000);

test("a second login for the same key replaces only that entry, merged into the latest file", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.save(entry(NOW));
    // Another process adds an entry after this one started: nothing is cached.
    await credentialStore(openCloudFiles(s.home), { wait: noWait }).save(
      entry(NOW, {
        identity: OTHER_PROJECT_ID,
        id: "cccccccccccccccc",
        token: tokenFor("cccccccccccccccc", "C".repeat(43)),
      }),
    );
    const renewed = entry(NOW, {
      id: "dddddddddddddddd",
      token: tokenFor("dddddddddddddddd", "D".repeat(43)),
    });
    await store.save(renewed);
    const key = { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT };
    expect(store.lookup(key, NOW)?.id).toBe("dddddddddddddddd");
    expect(store.lookup({ ...key, identity: OTHER_PROJECT_ID }, NOW)?.id).toBe(
      "cccccccccccccccc",
    );
    expect(fileText(s.credentials)).not.toContain("aaaaaaaaaaaaaaaa");
  } finally {
    s.close();
  }
}, 20_000);

test("the file lock is bounded: a held lock fails the save and changes nothing", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const store = credentialStore(files, { wait: noWait, attempts: 3 });
    await store.save(entry(NOW));
    const before = fileText(s.credentials);
    const held = files.lock();
    let pauses = 0;
    const blocked = credentialStore(files, {
      attempts: 3,
      wait: () => {
        pauses += 1;
        return Promise.resolve();
      },
    });
    const code = await asyncCodeOf(() =>
      blocked.save(entry(NOW, { identity: OTHER_PROJECT_ID })),
    );
    held.release();
    expect(code).toBe("INPUT_CONFLICT");
    expect(pauses).toBe(2);
    expect(fileText(s.credentials)).toBe(before);
    await blocked.save(entry(NOW, { identity: OTHER_PROJECT_ID }));
  } finally {
    s.close();
  }
}, 20_000);

test("a damaged credential file is an integrity failure for reads and saves and is never rewritten", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    for (const damaged of [
      "not json",
      "[]",
      JSON.stringify({ schema: 2, entries: {} }),
      JSON.stringify({ schema: 1, entries: { x: { token: "t" } } }),
    ]) {
      files.write(CREDENTIAL_FILE, damaged);
      const store = credentialStore(files, { wait: noWait });
      expect(codeOf(() => store.associations(PROJECT_ID))).toBe(
        "ACCOUNT_INTEGRITY",
      );
      expect(
        codeOf(() =>
          store.lookup(
            { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
            NOW,
          ),
        ),
      ).toBe("ACCOUNT_INTEGRITY");
      expect(await asyncCodeOf(() => store.save(entry(NOW)))).toBe(
        "ACCOUNT_INTEGRITY",
      );
      expect(fileText(s.credentials)).toBe(damaged);
    }
  } finally {
    s.close();
  }
}, 20_000);

test("a credential file over the read limit is refused, not truncated", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 4_000; i++)
      entries[`${ORIGIN}|${PROJECT_ID}|p${i}`] = entry(NOW, {
        project: `p${i}`,
      });
    const text = JSON.stringify({ schema: 1, entries });
    expect(text.length).toBeGreaterThan(1_048_576);
    // The helper will not write what it could not read back, so grow the file directly.
    files.write(CREDENTIAL_FILE, "{}");
    writeFileSync(s.credentials, text);
    const store = credentialStore(files, { wait: noWait });
    expect(await asyncCodeOf(() => store.save(entry(NOW)))).toBe(
      "ACCOUNT_INTEGRITY",
    );
    expect(fileText(s.credentials)).toBe(text);
  } finally {
    s.close();
  }
}, 30_000);

function failing(fails: (path: string) => boolean) {
  return {
    parent: () => undefined,
    directory() {},
    file(path: string) {
      if (fails(path)) throw new Error(`Private ACL refused: ${path}`);
    },
  };
}

test("a failure before the replace keeps the previous file byte for byte", async () => {
  const s = sandbox();
  try {
    let staged = false;
    const files = openCloudFiles(
      s.home,
      failing((path) => staged && basename(path) !== CREDENTIAL_FILE),
    );
    const store = credentialStore(files, { wait: noWait });
    await store.save(entry(NOW));
    const before = fileText(s.credentials);
    staged = true;
    expect(
      await asyncCodeOf(() =>
        store.save(
          entry(NOW, {
            id: "eeeeeeeeeeeeeeee",
            token: tokenFor("eeeeeeeeeeeeeeee"),
          }),
        ),
      ),
    ).toBe("ACCOUNT_INTEGRITY");
    staged = false;
    expect(fileText(s.credentials)).toBe(before);
    expect(
      store.lookup(
        { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
        NOW,
      )?.id,
    ).toBe("aaaaaaaaaaaaaaaa");
  } finally {
    s.close();
  }
}, 20_000);

const newer = () =>
  entry(NOW, {
    id: "ffffffffffffffff",
    token: tokenFor("ffffffffffffffff", "NEWMARK".padEnd(43, "N")),
  });
const prior = {
  origin: ORIGIN,
  identity: PROJECT_ID,
  project: PROJECT,
};

test("a readback that fails only once puts the previous entry back through the checked write", async () => {
  const s = sandbox();
  try {
    let failed = false;
    // The first look at the published file fails (a transient refusal); later looks are fine.
    const files = openCloudFiles(
      s.home,
      failing((path) => {
        if (
          failed ||
          basename(path) !== CREDENTIAL_FILE ||
          !fileText(path).includes("NEWMARK")
        )
          return false;
        failed = true;
        return true;
      }),
    );
    const store = credentialStore(files, { wait: noWait });
    await store.save(entry(NOW));
    const before = fileText(s.credentials);
    expect(await asyncCodeOf(() => store.save(newer()))).toBe(
      "ACCOUNT_INTEGRITY",
    );
    expect(failed).toBe(true);
    expect(fileText(s.credentials)).toBe(before);
    expect(store.lookup(prior, NOW)?.id).toBe("aaaaaaaaaaaaaaaa");
    expect(existsSync(join(dirname(s.credentials), BACKUP_FILE))).toBe(false);
  } finally {
    s.close();
  }
}, 20_000);

test("an unsafe destination is never overwritten by the restore: the previous bytes go to a private backup", async () => {
  const s = sandbox();
  try {
    // The published file fails its security check every time: it is not safe to replace.
    const files = openCloudFiles(
      s.home,
      failing(
        (path) =>
          basename(path) === CREDENTIAL_FILE &&
          fileText(path).includes("NEWMARK"),
      ),
    );
    const store = credentialStore(files, { wait: noWait });
    await store.save(entry(NOW));
    const before = fileText(s.credentials);
    const failure = await asyncFailure(() => store.save(newer()));
    expect(failure.error.code).toBe("ACCOUNT_INTEGRITY");
    expect(failure.error.message).toContain("private backup");
    expect(JSON.stringify(failure.error)).not.toContain("NEWMARK");
    // The unsafe file was left as it is, and the backup holds the previous document exactly.
    expect(fileText(s.credentials)).toContain("NEWMARK");
    const backup = join(dirname(s.credentials), BACKUP_FILE);
    expect(fileText(backup)).toBe(before);
    if (process.platform !== "win32")
      expect(statSync(backup).mode & 0o777).toBe(0o600);
  } finally {
    s.close();
  }
}, 20_000);

test("a write that fails after the rename (the directory sync) still leaves the previous entry in place", async () => {
  const s = sandbox();
  try {
    const real = openCloudFiles(s.home);
    let armed = false;
    const files: DeviceFiles = {
      ...real,
      write(name, text) {
        real.write(name, text);
        if (armed && name === CREDENTIAL_FILE) {
          armed = false;
          throw new Error("directory sync failed after the rename");
        }
      },
    };
    const store = credentialStore(files, { wait: noWait });
    await store.save(entry(NOW));
    const before = fileText(s.credentials);
    armed = true;
    expect(await asyncCodeOf(() => store.save(newer()))).toBe("UNAVAILABLE");
    expect(armed).toBe(false);
    expect(fileText(s.credentials)).toBe(before);
    expect(store.lookup(prior, NOW)?.id).toBe("aaaaaaaaaaaaaaaa");
    expect(existsSync(join(dirname(s.credentials), BACKUP_FILE))).toBe(false);
  } finally {
    s.close();
  }
}, 20_000);

test("two first logins for one project identity with different origins: one wins, the other is refused and the store keeps only the winner", async () => {
  const s = sandbox();
  try {
    const first = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const second = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const winner = entry(NOW);
    const loser = entry(NOW, {
      origin: OTHER_ORIGIN,
      id: "cccccccccccccccc",
      token: tokenFor("cccccccccccccccc", "C".repeat(43)),
    });
    const settled = await Promise.allSettled([
      first.save(winner),
      second.save(loser),
    ]);
    expect(settled[0].status).toBe("fulfilled");
    expect(settled[1].status).toBe("rejected");
    const reason: unknown = (settled[1] as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(ForgeFailure);
    expect((reason as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
    const check = credentialStore(openCloudFiles(s.home), { wait: noWait });
    expect(check.associations(PROJECT_ID)).toEqual([prior]);
    expect(check.lookup(prior, NOW)?.id).toBe("aaaaaaaaaaaaaaaa");
    expect(fileText(s.credentials)).not.toContain("cccccccccccccccc");
    // The winner's target still renews, and a different target for the same identity stays refused.
    await check.save(
      entry(NOW, {
        id: "dddddddddddddddd",
        token: tokenFor("dddddddddddddddd", "D".repeat(43)),
      }),
    );
    expect(check.lookup(prior, NOW)?.id).toBe("dddddddddddddddd");
    expect(await asyncCodeOf(() => check.save(loser))).toBe("INPUT_CONFLICT");
  } finally {
    s.close();
  }
}, 20_000);

test("two writers that overlap on different keys both succeed and both entries remain", async () => {
  const s = sandbox();
  try {
    const waits: number[] = [];
    const first = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const second = credentialStore(openCloudFiles(s.home), {
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const other = entry(NOW, {
      identity: OTHER_PROJECT_ID,
      id: "cccccccccccccccc",
      token: tokenFor("cccccccccccccccc", "C".repeat(43)),
    });
    // Both start before either finishes: the first takes the lock, the second meets it and retries.
    await Promise.all([first.save(entry(NOW)), second.save(other)]);
    expect(waits.length).toBeGreaterThan(0);
    const check = credentialStore(openCloudFiles(s.home));
    expect(check.lookup(prior, NOW)?.id).toBe("aaaaaaaaaaaaaaaa");
    expect(
      check.lookup({ ...prior, identity: OTHER_PROJECT_ID }, NOW)?.id,
    ).toBe("cccccccccccccccc");
  } finally {
    s.close();
  }
}, 20_000);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a credential file with no read permission is an integrity refusal, not an internal error",
  async () => {
    const s = sandbox();
    try {
      const files = openCloudFiles(s.home);
      const store = credentialStore(files, { wait: noWait });
      await store.save(entry(NOW));
      chmodSync(s.credentials, 0o000);
      try {
        expect(codeOf(() => store.lookup(prior, NOW))).toBe(
          "ACCOUNT_INTEGRITY",
        );
        expect(await asyncCodeOf(() => store.save(entry(NOW)))).toBe(
          "ACCOUNT_INTEGRITY",
        );
      } finally {
        chmodSync(s.credentials, 0o600);
      }
    } finally {
      s.close();
    }
  },
  20_000,
);

test("a first save whose readback fails reports an integrity failure and finds nothing to restore", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(
      s.home,
      failing(
        (path) =>
          basename(path) === CREDENTIAL_FILE &&
          fileText(path).includes("NEWMARK"),
      ),
    );
    const store = credentialStore(files, { wait: noWait });
    const failed = await asyncCodeOf(() =>
      store.save(
        entry(NOW, {
          token: tokenFor("aaaaaaaaaaaaaaaa", "NEWMARK".padEnd(43, "N")),
        }),
      ),
    );
    expect(failed).toBe("ACCOUNT_INTEGRITY");
  } finally {
    s.close();
  }
}, 20_000);

test("an absent binding reads as undefined and a valid one reads back", () => {
  const s = sandbox();
  try {
    expect(readBinding(s.root)).toBeUndefined();
    writeFileSync(s.binding, `${JSON.stringify(bindingFor())}\n`);
    expect(readBinding(s.root)).toEqual(bindingFor());
  } finally {
    s.close();
  }
}, 20_000);

const badBindings: [string, string][] = [
  ["text that is not JSON", "nope"],
  ["an array", "[]"],
  ["another schema", JSON.stringify({ ...bindingFor(), schema: 2 })],
  ["an unknown field", JSON.stringify({ ...bindingFor(), token: "t" })],
  [
    "an identity that is not a UUID",
    JSON.stringify({ ...bindingFor(), identity: "x" }),
  ],
  [
    "an origin with a path",
    JSON.stringify({ ...bindingFor(), origin: `${ORIGIN}/x` }),
  ],
  [
    "an http origin",
    JSON.stringify({ ...bindingFor(), origin: "http://forge.example.test" }),
  ],
  [
    "a project that fails the route grammar",
    JSON.stringify({ ...bindingFor(), project: "../x" }),
  ],
  [
    "more than 4 KiB",
    JSON.stringify({ ...bindingFor(), project: "p" }) + " ".repeat(5_000),
  ],
];
for (const [name, text] of badBindings)
  test(`a binding with ${name} fails closed`, () => {
    const s = sandbox();
    try {
      writeFileSync(s.binding, text);
      expect(codeOf(() => readBinding(s.root))).toBe("INPUT_INVALID");
    } finally {
      s.close();
    }
  }, 20_000);

test("a binding that is a symlink is refused", () => {
  if (process.platform === "win32") return;
  const s = sandbox();
  try {
    writeFileSync(join(s.dir, "real.json"), JSON.stringify(bindingFor()));
    symlinkSync(join(s.dir, "real.json"), s.binding);
    expect(codeOf(() => readBinding(s.root))).not.toBe("NO_FAILURE");
  } finally {
    s.close();
  }
}, 20_000);

test("writing a binding creates it once and never changes an existing one", () => {
  const s = sandbox();
  try {
    expect(existsSync(s.binding)).toBe(false);
    expect(writeBinding(s.root, bindingFor())).toBe("created");
    expect(JSON.parse(fileText(s.binding))).toEqual(bindingFor());
    const before = fileText(s.binding);
    expect(writeBinding(s.root, bindingFor())).toBe("unchanged");
    expect(
      codeOf(() => writeBinding(s.root, bindingFor({ origin: OTHER_ORIGIN }))),
    ).toBe("INPUT_CONFLICT");
    expect(
      codeOf(() => writeBinding(s.root, bindingFor({ project: "other" }))),
    ).toBe("INPUT_CONFLICT");
    expect(fileText(s.binding)).toBe(before);
    expect(BINDING_PATH).toBe(".forge/cloud.json");
  } finally {
    s.close();
  }
}, 20_000);

const key = (origin = ORIGIN, project = PROJECT) => ({
  origin,
  identity: PROJECT_ID,
  project,
});

test("a replacing tunnel binding accepts another project name for the same identity", () => {
  const s = sandbox();
  try {
    expect(writeBinding(s.root, bindingFor())).toBe("created");
    const replacement = bindingFor({ origin: OTHER_ORIGIN, project: "other" });
    expect(codeOf(() => writeTunnelBinding(s.root, replacement))).toBe(
      "INPUT_CONFLICT",
    );
    expect(writeTunnelBinding(s.root, replacement, true)).toBe("created");
    expect(readBinding(s.root)).toEqual(replacement);
  } finally {
    s.close();
  }
}, 20_000);

test("a failed binding write rolls the credential back to the previous bytes", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home));
    await store.save(entry(NOW));
    const before = readFileSync(s.credentials, "utf8");
    const renewed = entry(NOW, {
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", "P".repeat(43)),
    });
    await expect(
      store.save(renewed, () => {
        throw new ForgeFailure({
          code: "INPUT_CONFLICT",
          message: "binding refused",
          retry: "never",
        });
      }),
    ).rejects.toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    expect(readFileSync(s.credentials, "utf8")).toBe(before);
    const kept = store.lookup(
      { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
      NOW,
    );
    expect(kept?.id).toBe("aaaaaaaaaaaaaaaa");
  } finally {
    s.close();
  }
}, 20_000);

test("a failed first binding write leaves no credential behind", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home));
    await expect(
      store.save(entry(NOW), () => {
        throw new ForgeFailure({
          code: "INPUT_INVALID",
          message: "binding refused",
          retry: "never",
        });
      }),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
    expect(
      store.lookup(
        { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT },
        NOW,
      ),
    ).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test("the first login needs an explicit origin and project", () => {
  expect(
    resolveTarget(
      { origin: ORIGIN, project: PROJECT },
      PROJECT_ID,
      undefined,
      [],
    ),
  ).toEqual({
    origin: ORIGIN,
    project: PROJECT,
  });
  expect(codeOf(() => resolveTarget({}, PROJECT_ID, undefined, []))).toBe(
    "INPUT_INVALID",
  );
  expect(
    codeOf(() => resolveTarget({ origin: ORIGIN }, PROJECT_ID, undefined, [])),
  ).toBe("INPUT_INVALID");
}, 10_000);

test("a later login uses the existing binding and may repeat it, but cannot change it", () => {
  const binding = bindingFor();
  expect(resolveTarget({}, PROJECT_ID, binding, [key()])).toEqual({
    origin: ORIGIN,
    project: PROJECT,
  });
  expect(
    resolveTarget(
      { origin: ORIGIN, project: PROJECT },
      PROJECT_ID,
      binding,
      [],
    ),
  ).toEqual({
    origin: ORIGIN,
    project: PROJECT,
  });
  for (const input of [{ origin: OTHER_ORIGIN }, { project: "other" }])
    expect(codeOf(() => resolveTarget(input, PROJECT_ID, binding, []))).toBe(
      "INPUT_CONFLICT",
    );
}, 10_000);

test("a binding edited away from the saved association is a conflict before any request", () => {
  expect(
    codeOf(() =>
      resolveTarget({}, PROJECT_ID, bindingFor({ origin: OTHER_ORIGIN }), [
        key(ORIGIN),
      ]),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: OTHER_ORIGIN, project: PROJECT },
        PROJECT_ID,
        bindingFor({ origin: OTHER_ORIGIN }),
        [key(ORIGIN)],
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(
    codeOf(() =>
      resolveTarget(
        {},
        PROJECT_ID,
        bindingFor({ identity: OTHER_PROJECT_ID }),
        [],
      ),
    ),
  ).toBe("INPUT_CONFLICT");
}, 10_000);

test("a missing binding with a saved association repairs only toward that association", () => {
  expect(resolveTarget({}, PROJECT_ID, undefined, [key()])).toEqual({
    origin: ORIGIN,
    project: PROJECT,
  });
  expect(
    resolveTarget({ origin: ORIGIN, project: PROJECT }, PROJECT_ID, undefined, [
      key(),
    ]),
  ).toEqual({
    origin: ORIGIN,
    project: PROJECT,
  });
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: OTHER_ORIGIN, project: PROJECT },
        PROJECT_ID,
        undefined,
        [key()],
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(
    codeOf(() =>
      resolveTarget({}, PROJECT_ID, undefined, [
        key(ORIGIN),
        key(OTHER_ORIGIN),
      ]),
    ),
  ).toBe("INPUT_CONFLICT");
}, 10_000);

test("a missing binding with only --origin infers the project from a unique saved match", () => {
  const tunnelOne = "https://one.trycloudflare.com";
  const tunnelTwo = "https://two.trycloudflare.com";
  const tunnelThree = "https://three.trycloudflare.com";
  const tunnelSaved = [key(tunnelOne), key(tunnelTwo)];
  expect(
    resolveTarget({ origin: tunnelOne }, PROJECT_ID, undefined, tunnelSaved),
  ).toEqual({
    origin: tunnelOne,
    project: PROJECT,
  });
  expect(() =>
    resolveTarget({ origin: tunnelThree }, PROJECT_ID, undefined, tunnelSaved),
  ).toThrow(
    "The saved logins name different servers or projects. Specify --project with --origin.",
  );
  expect(
    resolveTarget(
      { origin: tunnelThree, project: PROJECT },
      PROJECT_ID,
      undefined,
      tunnelSaved,
    ),
  ).toEqual({ origin: tunnelThree, project: PROJECT });
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: tunnelThree },
        PROJECT_ID,
        undefined,
        tunnelSaved,
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  const sameOriginDifferentProjects = [
    key(tunnelOne, PROJECT),
    key(tunnelOne, "other"),
  ];
  expect(() =>
    resolveTarget(
      { origin: tunnelOne },
      PROJECT_ID,
      undefined,
      sameOriginDifferentProjects,
    ),
  ).toThrow(
    "The saved cloud credentials and the binding name different servers or projects",
  );
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: tunnelOne },
        PROJECT_ID,
        undefined,
        sameOriginDifferentProjects,
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  const tunnelAndFixed = [key(tunnelOne), key(ORIGIN)];
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: tunnelOne, project: PROJECT },
        PROJECT_ID,
        undefined,
        tunnelAndFixed,
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(() =>
    resolveTarget({ origin: tunnelOne }, PROJECT_ID, undefined, tunnelAndFixed),
  ).toThrow(
    "This project is already bound to another Forge cloud origin or project",
  );
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: tunnelOne },
        PROJECT_ID,
        undefined,
        tunnelAndFixed,
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(
    resolveTarget(
      { origin: tunnelOne },
      PROJECT_ID,
      bindingFor({ origin: tunnelOne }),
      tunnelSaved,
    ),
  ).toEqual({
    origin: tunnelOne,
    project: PROJECT,
  });
  expect(
    codeOf(() =>
      resolveTarget(
        { origin: tunnelTwo },
        PROJECT_ID,
        bindingFor({ origin: tunnelOne }),
        [key(tunnelOne), key(tunnelTwo, "other")],
      ),
    ),
  ).toBe("INPUT_CONFLICT");
  expect(
    codeOf(() =>
      resolveTarget({ origin: tunnelOne }, PROJECT_ID, bindingFor(), [
        key(ORIGIN),
      ]),
    ),
  ).toBe("INPUT_CONFLICT");
}, 10_000);

test("the credential directory is created only when a credential is saved", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    expect(store.associations(PROJECT_ID)).toEqual([]);
    expect(existsSync(join(s.home, ".forge", "cloud"))).toBe(false);
    mkdirSync(join(s.home, ".forge"), { recursive: true });
    await store.save(entry(NOW));
    expect(existsSync(s.credentials)).toBe(true);
  } finally {
    s.close();
  }
}, 20_000);

const BETA_SECRET = "B".repeat(43);
const GAMMA_SECRET = "C".repeat(43);
const grantFor = (
  project: string,
  id = "bbbbbbbbbbbbbbbb",
  secret = BETA_SECRET,
  change: Record<string, unknown> = {},
) => ({
  project,
  id,
  token: tokenFor(id, secret),
  expiresAt: new Date(NOW + 30 * DAY).toISOString(),
  ...change,
});
const gammaGrant = () => grantFor("gamma", "cccccccccccccccc", GAMMA_SECRET);
const fanout = (projects: unknown) => credentialJson(NOW, { projects });

test("a fan-out credential parses to the credential asked for and one grant per other project", () => {
  const parsed = parseFanoutCredential(
    fanout([grantFor("beta"), gammaGrant()]),
    "dev-1",
    NOW,
    PROJECT,
  );
  expect(parsed.credential.id).toBe("0123456789abcdef");
  expect(parsed.grants).toEqual([
    {
      project: "beta",
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", BETA_SECRET),
      device: "dev-1",
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
    },
    expect.objectContaining({ project: "gamma", id: "cccccccccccccccc" }),
  ]);
}, 10_000);

test("a credential from a Worker that sent no projects has no grants", () => {
  const parsed = parseFanoutCredential(
    credentialJson(NOW),
    "dev-1",
    NOW,
    PROJECT,
  );
  expect(parsed.grants).toEqual([]);
  expect(parsed.credential.token).toBe(tokenFor());
}, 10_000);

const invalidGrants: [string, unknown][] = [
  ["the project asked for", [grantFor(PROJECT)]],
  ["a project listed twice", [grantFor("beta"), grantFor("beta")]],
  ["a project name that is not valid", [grantFor("../beta")]],
  ["an extra field", [grantFor("beta", undefined, undefined, { extra: "x" })]],
  [
    "a token that does not match its id",
    [grantFor("beta", undefined, undefined, { id: "dddddddddddddddd" })],
  ],
  [
    "an expiry already past",
    [
      grantFor("beta", undefined, undefined, {
        expiresAt: new Date(NOW - 1).toISOString(),
      }),
    ],
  ],
  ["a projects value that is not a list", { project: "beta" }],
  [
    "more projects than one device may bind",
    Array.from({ length: MAX_BOUND_PROJECTS }, (_, at) =>
      grantFor(`extra-${at}`),
    ),
  ],
];
for (const [name, projects] of invalidGrants)
  test(`a fan-out credential with ${name} is refused and no token is quoted`, () => {
    try {
      parseFanoutCredential(fanout(projects), "dev-1", NOW, PROJECT);
    } catch (error) {
      expect(error).toBeInstanceOf(ForgeFailure);
      const failed = error as ForgeFailure;
      expect(failed.error.code).toBe("UNAVAILABLE");
      expect(JSON.stringify(failed.error)).not.toContain("fct_");
      return;
    }
    throw new Error("expected a refusal");
  }, 10_000);

test("project grants are found by their exact origin and project and never by another", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const { grants } = parseFanoutCredential(
      fanout([grantFor("beta"), gammaGrant()]),
      "dev-1",
      NOW,
      PROJECT,
    );
    await store.saveProjects(ORIGIN, grants);
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW),
    ).toEqual({
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", BETA_SECRET),
      device: "dev-1",
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
    });
    for (const other of [
      { origin: OTHER_ORIGIN, project: "beta" },
      { origin: ORIGIN, project: "delta" },
      { origin: ORIGIN, project: PROJECT },
    ])
      expect(store.lookupProject(other, NOW)).toBeUndefined();
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW + 31 * DAY),
    ).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test("a project grant reference is stored as metadata and found by its exact key", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const id = randomBytes(8).toString("hex");
    const reference = cloudTokenReference(id);
    await store.saveProjects(ORIGIN, [
      {
        project: "beta",
        id,
        token: reference,
        device: "dev-1",
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    ]);
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW),
    ).toEqual({
      id,
      token: reference,
      device: "dev-1",
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
    });
    expect(
      store.lookupProject({ origin: ORIGIN, project: "gamma" }, NOW),
    ).toBeUndefined();
    const path = join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE);
    expect(fileText(path)).toContain(reference);
    expect(fileText(path)).not.toContain("fct_");
  } finally {
    s.close();
  }
}, 20_000);

test("saving project grants replaces every grant of that origin, keeps other origins' and leaves the login credentials byte for byte", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.save(entry(NOW));
    const login = fileText(s.credentials);
    const first = parseFanoutCredential(
      fanout([grantFor("beta"), gammaGrant()]),
      "dev-1",
      NOW,
      PROJECT,
    ).grants;
    await store.saveProjects(ORIGIN, first);
    await store.saveProjects(OTHER_ORIGIN, first.slice(0, 1));
    const renewed = parseFanoutCredential(
      fanout([grantFor("beta", "eeeeeeeeeeeeeeee", "E".repeat(43))]),
      "dev-1",
      NOW,
      PROJECT,
    ).grants;
    await store.saveProjects(ORIGIN, renewed);
    expect(fileText(s.credentials)).toBe(login);
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW)?.id,
    ).toBe("eeeeeeeeeeeeeeee");
    expect(
      store.lookupProject({ origin: ORIGIN, project: "gamma" }, NOW),
    ).toBeUndefined();
    expect(
      store.lookupProject({ origin: OTHER_ORIGIN, project: "beta" }, NOW)?.id,
    ).toBe("bbbbbbbbbbbbbbbb");
  } finally {
    s.close();
  }
}, 20_000);

test("a damaged project credential file is an integrity failure and is never rewritten", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.saveProjects(
      ORIGIN,
      parseFanoutCredential(fanout([grantFor("beta")]), "dev-1", NOW, PROJECT)
        .grants,
    );
    const path = join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE);
    writeFileSync(path, "{ not json");
    const grants = parseFanoutCredential(
      fanout([gammaGrant()]),
      "dev-1",
      NOW,
      PROJECT,
    ).grants;
    expect(await asyncCodeOf(() => store.saveProjects(ORIGIN, grants))).toBe(
      "ACCOUNT_INTEGRITY",
    );
    expect(fileText(path)).toBe("{ not json");
  } finally {
    s.close();
  }
}, 20_000);

test("more than 64 project grants for one origin are refused and nothing is saved", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const many = (names: string[]) =>
      parseFanoutCredential(
        fanout(names.map((name) => grantFor(name))),
        "dev-1",
        NOW,
        PROJECT,
      ).grants;
    const names = Array.from(
      { length: MAX_BOUND_PROJECTS + 1 },
      (_, at) => `p-${at}`,
    );
    const grants = [
      ...many(names.slice(0, MAX_FANOUT_PROJECTS)),
      ...many(names.slice(MAX_FANOUT_PROJECTS)),
    ];
    expect(await asyncCodeOf(() => store.saveProjects(ORIGIN, grants))).toBe(
      "INPUT_INVALID",
    );
    expect(
      store.lookupProject({ origin: ORIGIN, project: "p-0" }, NOW),
    ).toBeUndefined();
    expect(
      existsSync(join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE)),
    ).toBe(false);
  } finally {
    s.close();
  }
}, 20_000);

test("a fan-out credential names the projects the server skipped and refuses a malformed list", () => {
  const withSkipped = (skipped: unknown) =>
    credentialJson(NOW, { projects: [grantFor("beta")], skipped });
  expect(
    parseFanoutCredential(withSkipped(["gamma"]), "dev-1", NOW, PROJECT)
      .skipped,
  ).toEqual(["gamma"]);
  for (const bad of ["gamma", [1], ["not a name!"], ["x".repeat(200)]])
    expect(() =>
      parseFanoutCredential(withSkipped(bad), "dev-1", NOW, PROJECT),
    ).toThrow(ForgeFailure);
  expect(
    parseFanoutCredential(fanout([]), "dev-1", NOW, PROJECT).skipped,
  ).toEqual([]);
}, 10_000);

test("a fan-out credential may carry exactly the shared cap of grants and no more", () => {
  const grants = (count: number) =>
    Array.from({ length: count }, (_, at) => grantFor(`extra-${at}`));
  expect(
    parseFanoutCredential(
      fanout(grants(MAX_FANOUT_PROJECTS)),
      "dev-1",
      NOW,
      PROJECT,
    ).grants,
  ).toHaveLength(MAX_FANOUT_PROJECTS);
  expect(() =>
    parseFanoutCredential(
      fanout(grants(MAX_FANOUT_PROJECTS + 1)),
      "dev-1",
      NOW,
      PROJECT,
    ),
  ).toThrow(ForgeFailure);
}, 10_000);

test("saving no grants clears the origin's stale grants and creates no file when there were none", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const path = join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE);
    await store.saveProjects(ORIGIN, []);
    expect(existsSync(path)).toBe(false);
    const { grants } = parseFanoutCredential(
      fanout([grantFor("beta")]),
      "dev-1",
      NOW,
      PROJECT,
    );
    await store.saveProjects(ORIGIN, grants);
    await store.saveProjects(OTHER_ORIGIN, grants);
    await store.saveProjects(ORIGIN, []);
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW),
    ).toBeUndefined();
    expect(
      store.lookupProject({ origin: OTHER_ORIGIN, project: "beta" }, NOW),
    ).toBeDefined();
  } finally {
    s.close();
  }
}, 20_000);

test("removing an identity's credential also drops that origin's project grants and no other origin's", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.save(entry(NOW));
    const { grants } = parseFanoutCredential(
      fanout([grantFor("beta"), gammaGrant()]),
      "dev-1",
      NOW,
      PROJECT,
    );
    await store.saveProjects(ORIGIN, grants);
    await store.saveProjects(OTHER_ORIGIN, grants);
    await store.removeByIdentity(PROJECT_ID);
    for (const project of ["beta", "gamma"]) {
      expect(
        store.lookupProject({ origin: ORIGIN, project }, NOW),
      ).toBeUndefined();
      expect(
        store.lookupProject({ origin: OTHER_ORIGIN, project }, NOW),
      ).toBeDefined();
    }
    expect(store.associations(PROJECT_ID)).toEqual([]);
  } finally {
    s.close();
  }
}, 20_000);

test("removing an identity with a damaged project file fails and keeps its credential", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.save(entry(NOW));
    const path = join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE);
    writeFileSync(path, "{ not json");
    expect(await asyncCodeOf(() => store.removeByIdentity(PROJECT_ID))).toBe(
      "ACCOUNT_INTEGRITY",
    );
    expect(store.associations(PROJECT_ID)).toHaveLength(1);
    expect(fileText(path)).toBe("{ not json");
  } finally {
    s.close();
  }
}, 20_000);

function memoryHandles() {
  const values = new Map<string, string>();
  const store: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  return { store, values };
}

function runtimeToken(id: string): string {
  return `fct_${id}.${randomBytes(32).toString("base64url")}`;
}

function cloudFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .filter((name): name is string => typeof name === "string")
    .map((name) => join(dir, name))
    .filter((path) => existsSync(path) && statSync(path).isFile());
}

const KEY = { origin: ORIGIN, identity: PROJECT_ID, project: PROJECT };
const noops = {
  checkActive: () => undefined,
  checkBinding: () => undefined,
  removeBinding: () => undefined,
};

test("a save with a handle store migrates every inline token and no cloud file keeps token bytes", async () => {
  const s = sandbox();
  try {
    const legacy = credentialStore(openCloudFiles(s.home), { wait: noWait });
    const firstId = "aaaaaaaaaaaaaaaa";
    const first = entry(NOW, { id: firstId, token: runtimeToken(firstId) });
    await legacy.save(first);
    const grantId = "bbbbbbbbbbbbbbbb";
    const grantToken = runtimeToken(grantId);
    await legacy.saveProjects(ORIGIN, [
      {
        project: "beta",
        id: grantId,
        token: grantToken,
        device: "dev-1",
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    ]);
    expect(fileText(s.credentials)).toContain(first.token);
    const handles = memoryHandles();
    const migrated = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: handles.store,
    });
    const rotatedId = "cccccccccccccccc";
    const rotated = entry(NOW, {
      id: rotatedId,
      token: runtimeToken(rotatedId),
    });
    await migrated.save(rotated);
    expect((await resolveCredential(migrated, KEY, NOW)).token).toBe(
      rotated.token,
    );
    expect(
      (
        await resolveProjectCredential(
          migrated,
          { origin: ORIGIN, project: "beta" },
          NOW,
        )
      ).token,
    ).toBe(grantToken);
    for (const path of cloudFiles(dirname(s.credentials))) {
      const text = fileText(path);
      expect(text).not.toContain(first.token);
      expect(text).not.toContain(rotated.token);
      expect(text).not.toContain(grantToken);
      expect(text).not.toContain("fct_");
    }
    const stored = [...handles.values.values()];
    expect(stored).toContain(rotated.token);
    expect(stored).toContain(grantToken);
    expect(stored).not.toContain(first.token);
  } finally {
    s.close();
  }
}, 20_000);

test("an unavailable handle store saves exactly the legacy inline bytes", async () => {
  async function seededBytes(
    sb: Sandbox,
    handles: ForgeHandleStore | Unavailable | undefined,
  ) {
    const store = credentialStore(openCloudFiles(sb.home), {
      wait: noWait,
      ...(handles === undefined ? {} : { handles }),
    });
    await store.save(
      entry(NOW, {
        id: "aaaaaaaaaaaaaaaa",
        token: tokenFor("aaaaaaaaaaaaaaaa", "O".repeat(43)),
      }),
    );
    await store.saveProjects(ORIGIN, [
      {
        project: "beta",
        id: "bbbbbbbbbbbbbbbb",
        token: tokenFor("bbbbbbbbbbbbbbbb", "P".repeat(43)),
        device: "dev-1",
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    ]);
    return {
      credentials: fileText(sb.credentials),
      projects: fileText(
        join(dirname(sb.credentials), PROJECT_CREDENTIAL_FILE),
      ),
    };
  }
  const plain = sandbox();
  const locked = sandbox();
  const refusingSandbox = sandbox();
  try {
    const mem = memoryHandles();
    const refusing: ForgeHandleStore = {
      ...mem.store,
      set: () =>
        Promise.resolve({
          kind: "unavailable",
          reason: "the test store refused the write",
          remedy: "unlock the test store or log in again",
        }),
    };
    const noStore = await seededBytes(plain, undefined);
    expect(
      await seededBytes(locked, {
        kind: "unavailable",
        reason: "the test store is locked",
        remedy: "unlock the test store or log in again",
      }),
    ).toEqual(noStore);
    expect(await seededBytes(refusingSandbox, refusing)).toEqual(noStore);
  } finally {
    plain.close();
    locked.close();
    refusingSandbox.close();
  }
}, 20_000);

test("a crash after the handle write leaves the legacy credential usable and the next save finishes migration", async () => {
  const s = sandbox();
  try {
    const originalId = "aaaaaaaaaaaaaaaa";
    const original = entry(NOW, {
      id: originalId,
      token: runtimeToken(originalId),
    });
    await credentialStore(openCloudFiles(s.home), { wait: noWait }).save(
      original,
    );
    const handles = memoryHandles();
    const real = openCloudFiles(s.home);
    let armed = true;
    const files: DeviceFiles = {
      ...real,
      write(name, text) {
        if (armed && name === CREDENTIAL_FILE) {
          armed = false;
          throw new Error("simulated crash");
        }
        real.write(name, text);
      },
    };
    const store = credentialStore(files, {
      wait: noWait,
      handles: handles.store,
    });
    const nextId = "cccccccccccccccc";
    const next = entry(NOW, { id: nextId, token: runtimeToken(nextId) });
    expect(await asyncCodeOf(() => store.save(next))).toBe("UNAVAILABLE");
    expect(store.lookup(KEY, NOW)?.token).toBe(original.token);
    await store.save(next);
    expect((await resolveCredential(store, KEY, NOW)).token).toBe(next.token);
    expect(fileText(s.credentials)).not.toContain("fct_");
  } finally {
    s.close();
  }
}, 20_000);

test("a save succeeds when its superseded handle cannot be deleted", async () => {
  const s = sandbox();
  try {
    const handles = memoryHandles();
    const firstId = "aaaaaaaaaaaaaaaa";
    const first = entry(NOW, {
      id: firstId,
      token: runtimeToken(firstId),
    });
    const store = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: handles.store,
    });
    await store.save(first);
    const migrated = store.lookup(KEY, NOW);
    expect(migrated).toBeDefined();
    const firstStored = credentialTokenHandle(migrated!.token, migrated!.id);
    expect(firstStored).toBeDefined();
    expect(handles.values.has(firstStored!)).toBe(true);
    const failing: ForgeHandleStore = {
      ...handles.store,
      delete: () => Promise.reject(new Error("simulated crash")),
    };
    const crashing = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: failing,
    });
    const nextId = "cccccccccccccccc";
    const next = entry(NOW, { id: nextId, token: runtimeToken(nextId) });
    await crashing.save(next);
    expect((await resolveCredential(store, KEY, NOW)).token).toBe(next.token);
    expect(fileText(s.credentials)).not.toContain("fct_");
    await store.save(next);
    expect((await resolveCredential(store, KEY, NOW)).token).toBe(next.token);
  } finally {
    s.close();
  }
}, 20_000);

test("a successful migration deletes a plaintext backup left by an earlier failure", async () => {
  const s = sandbox();
  try {
    await credentialStore(openCloudFiles(s.home), { wait: noWait }).save(
      entry(NOW),
    );
    const backupPath = join(dirname(s.credentials), BACKUP_FILE);
    openCloudFiles(s.home).write(BACKUP_FILE, fileText(s.credentials));
    expect(existsSync(backupPath)).toBe(true);
    const handles = memoryHandles();
    const migrated = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: handles.store,
    });
    await migrated.save(entry(NOW));
    expect(existsSync(backupPath)).toBe(false);
  } finally {
    s.close();
  }
}, 20_000);

test("logout without a handle store keeps the recovery backup", async () => {
  const s = sandbox();
  try {
    const store = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await store.save(entry(NOW));
    const backup = fileText(s.credentials);
    openCloudFiles(s.home).write(BACKUP_FILE, backup);
    await store.remove(KEY, noops);
    expect(openCloudFiles(s.home).read(BACKUP_FILE)).toBe(backup);
  } finally {
    s.close();
  }
}, 20_000);

test("logout deletes the plaintext backup only when it is no other project's only copy", async () => {
  const s = sandbox();
  try {
    const handles = memoryHandles();
    const files = openCloudFiles(s.home);
    const legacy = credentialStore(files, { wait: noWait });
    const store = credentialStore(files, {
      wait: noWait,
      handles: handles.store,
    });
    await legacy.save(entry(NOW));
    const own = fileText(s.credentials);
    files.write(BACKUP_FILE, own);
    await store.remove(KEY, noops);
    expect(files.read(BACKUP_FILE)).toBeUndefined();

    const otherId = "dddddddddddddddd";
    await legacy.save(
      entry(NOW, {
        identity: "00000000-0000-4000-8000-000000000002",
        project: "beta",
        id: otherId,
        token: runtimeToken(otherId),
      }),
    );
    const other = fileText(s.credentials);
    files.remove(CREDENTIAL_FILE);
    await store.save(entry(NOW));
    files.write(BACKUP_FILE, other);
    await store.remove(KEY, noops);
    expect(files.read(BACKUP_FILE)).toBe(other);
  } finally {
    s.close();
  }
}, 20_000);

test("logout deletes stored tokens before it releases the credential lock", async () => {
  const s = sandbox();
  try {
    const handles = memoryHandles();
    const real = openCloudFiles(s.home);
    const events: string[] = [];
    const files: DeviceFiles = {
      ...real,
      lock() {
        const held = real.lock();
        return {
          release() {
            events.push("release");
            held.release();
          },
        };
      },
    };
    const store = credentialStore(files, {
      wait: noWait,
      handles: {
        ...handles.store,
        delete: (name) => {
          events.push("delete");
          return handles.store.delete(name);
        },
      },
    });
    await store.save(entry(NOW));
    events.length = 0;
    await store.remove(KEY, noops);
    expect(events).toEqual(["delete", "release"]);
  } finally {
    s.close();
  }
}, 20_000);

test("logout deletes the handles of migrated credentials and project grants", async () => {
  const s = sandbox();
  try {
    const legacy = credentialStore(openCloudFiles(s.home), { wait: noWait });
    await legacy.save(entry(NOW));
    const grantId = "bbbbbbbbbbbbbbbb";
    await legacy.saveProjects(ORIGIN, [
      {
        project: "beta",
        id: grantId,
        token: runtimeToken(grantId),
        device: "dev-1",
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    ]);
    const handles = memoryHandles();
    const migrated = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: handles.store,
    });
    await migrated.save(entry(NOW));
    expect(handles.values.size).toBe(2);
    await migrated.remove(KEY, noops);
    expect(handles.values.size).toBe(0);
    expect(migrated.lookup(KEY, NOW)).toBeUndefined();
    expect(
      migrated.lookupProject({ origin: ORIGIN, project: "beta" }, NOW),
    ).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test("logout still removes the credential when the handle store is locked", async () => {
  const s = sandbox();
  try {
    const handles = memoryHandles();
    const store = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: handles.store,
    });
    await store.save(entry(NOW));
    const locked = credentialStore(openCloudFiles(s.home), {
      wait: noWait,
      handles: {
        kind: "unavailable",
        reason: "the test store is locked",
        remedy: "unlock the test store or log in again",
      },
    });
    await locked.remove(KEY, noops);
    expect(locked.lookup(KEY, NOW)).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test("a legacy trailing-dot entry in credentials.json is set aside while other entries stay readable and preserved on write", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const valid = entry(NOW);
    const trailingOrigin = `${OTHER_ORIGIN}.`;
    const trailing = entry(NOW, {
      origin: trailingOrigin,
      identity: OTHER_PROJECT_ID,
      project: PROJECT,
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", "T".repeat(43)),
    });
    const trailingKey = `${trailingOrigin}|${OTHER_PROJECT_ID}|${PROJECT}`;
    files.write(
      CREDENTIAL_FILE,
      `${JSON.stringify(
        {
          schema: 1,
          entries: {
            [`${ORIGIN}|${PROJECT_ID}|${PROJECT}`]: valid,
            [trailingKey]: trailing,
          },
        },
        null,
        2,
      )}\n`,
    );
    const store = credentialStore(files, { wait: noWait });
    expect(store.lookup(KEY, NOW)?.id).toBe(valid.id);
    expect(
      store.lookup(
        {
          origin: trailingOrigin,
          identity: OTHER_PROJECT_ID,
          project: PROJECT,
        },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      store.lookup(
        { origin: OTHER_ORIGIN, identity: OTHER_PROJECT_ID, project: PROJECT },
        NOW,
      ),
    ).toBeUndefined();
    expect(store.associations(OTHER_PROJECT_ID)).toEqual([]);
    expect(store.boundForOrigin(trailingOrigin)).toEqual([]);
    expect(store.boundForOrigin(OTHER_ORIGIN)).toEqual([]);
    const thirdId = "33333333-3333-4333-8333-333333333333";
    const fresh = entry(NOW, {
      origin: OTHER_ORIGIN,
      identity: thirdId,
      project: "fresh",
      id: "cccccccccccccccc",
      token: tokenFor("cccccccccccccccc", "C".repeat(43)),
    });
    await store.save(fresh);
    const afterSave = JSON.parse(fileText(s.credentials)) as {
      entries: Record<string, unknown>;
    };
    expect(afterSave.entries[trailingKey]).toEqual(trailing);
    expect(store.lookup(KEY, NOW)?.id).toBe(valid.id);
    expect(
      store.lookup(
        { origin: OTHER_ORIGIN, identity: thirdId, project: "fresh" },
        NOW,
      )?.id,
    ).toBe(fresh.id);
    expect(await asyncCodeOf(() => store.save(trailing))).toBe(
      "ACCOUNT_INTEGRITY",
    );
  } finally {
    s.close();
  }
}, 20_000);

test("a trailing-dot credential entry with any other invalid field still fails the whole file", () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const valid = entry(NOW);
    const badEntries: Record<string, Record<string, unknown>>[] = [
      {
        [`${OTHER_ORIGIN}.|${OTHER_PROJECT_ID}|${PROJECT}`]: {
          ...entry(NOW, {
            origin: `${OTHER_ORIGIN}.`,
            identity: OTHER_PROJECT_ID,
            token: "not-a-token",
          }),
        },
      },
      {
        [`http://public.example.test.|${OTHER_PROJECT_ID}|${PROJECT}`]: {
          ...entry(NOW, {
            origin: "http://public.example.test.",
            identity: OTHER_PROJECT_ID,
          }),
        },
      },
      {
        [`${OTHER_ORIGIN}..|${OTHER_PROJECT_ID}|${PROJECT}`]: {
          ...entry(NOW, {
            origin: `${OTHER_ORIGIN}..`,
            identity: OTHER_PROJECT_ID,
          }),
        },
      },
      {
        [`${OTHER_ORIGIN}.|${OTHER_PROJECT_ID}|${PROJECT}`]: {
          ...entry(NOW, {
            origin: `${OTHER_ORIGIN}.`,
            identity: OTHER_PROJECT_ID,
          }),
          extra: true,
        },
      },
    ];
    const store = credentialStore(files, { wait: noWait });
    for (const bad of badEntries) {
      files.write(
        CREDENTIAL_FILE,
        JSON.stringify({
          schema: 1,
          entries: {
            [`${ORIGIN}|${PROJECT_ID}|${PROJECT}`]: valid,
            ...bad,
          },
        }),
      );
      expect(codeOf(() => store.lookup(KEY, NOW))).toBe("ACCOUNT_INTEGRITY");
    }
  } finally {
    s.close();
  }
}, 20_000);

test("a legacy trailing-dot entry in project-credentials.json is set aside while other grants stay readable and preserved on write", async () => {
  const s = sandbox();
  try {
    const files = openCloudFiles(s.home);
    const trailingOrigin = `${OTHER_ORIGIN}.`;
    const beta = {
      origin: ORIGIN,
      project: "beta",
      device: "dev-1",
      id: "bbbbbbbbbbbbbbbb",
      token: tokenFor("bbbbbbbbbbbbbbbb", BETA_SECRET),
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
    };
    const trailing = {
      origin: trailingOrigin,
      project: "gamma",
      device: "dev-1",
      id: "cccccccccccccccc",
      token: tokenFor("cccccccccccccccc", GAMMA_SECRET),
      expiresAt: new Date(NOW + 30 * DAY).toISOString(),
    };
    const trailingKey = `${trailingOrigin}|gamma`;
    files.write(
      PROJECT_CREDENTIAL_FILE,
      `${JSON.stringify(
        {
          schema: 1,
          entries: {
            [`${ORIGIN}|beta`]: beta,
            [trailingKey]: trailing,
          },
        },
        null,
        2,
      )}\n`,
    );
    const store = credentialStore(files, { wait: noWait });
    expect(
      store.lookupProject({ origin: ORIGIN, project: "beta" }, NOW)?.id,
    ).toBe(beta.id);
    expect(
      store.lookupProject({ origin: trailingOrigin, project: "gamma" }, NOW),
    ).toBeUndefined();
    expect(
      store.lookupProject({ origin: OTHER_ORIGIN, project: "gamma" }, NOW),
    ).toBeUndefined();
    await store.saveProjects(ORIGIN, [
      {
        project: "delta",
        device: "dev-1",
        id: "dddddddddddddddd",
        token: tokenFor("dddddddddddddddd", "D".repeat(43)),
        expiresAt: new Date(NOW + 30 * DAY).toISOString(),
      },
    ]);
    const path = join(dirname(s.credentials), PROJECT_CREDENTIAL_FILE);
    const afterWrite = JSON.parse(fileText(path)) as {
      entries: Record<string, unknown>;
    };
    expect(afterWrite.entries[trailingKey]).toEqual(trailing);
    expect(
      store.lookupProject({ origin: ORIGIN, project: "delta" }, NOW)?.id,
    ).toBe("dddddddddddddddd");
  } finally {
    s.close();
  }
}, 20_000);
