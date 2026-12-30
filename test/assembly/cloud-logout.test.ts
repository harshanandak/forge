import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  createCloudLogin,
  type CloudLoginDeps,
} from "../../src/assembly/cloud-login.ts";
import {
  CREDENTIAL_FILE,
  credentialStore,
  openCloudFiles,
  parseFanoutCredential,
  PROJECT_CREDENTIAL_FILE,
} from "../../src/assembly/cloud-profile.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { writeBoundLane } from "../../src/blocks/work/bound-lane-state.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  approved,
  bindingFor,
  clock,
  credentialJson,
  DAY,
  entry,
  json,
  network,
  ORIGIN,
  OTHER_ORIGIN,
  OTHER_PROJECT_ID,
  PROJECT,
  PROJECT_ID,
  sandbox,
  SECRET,
  startBody,
  tokenFor,
  type Sandbox,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

function serviceFor(sb: Sandbox, overrides: Partial<CloudLoginDeps> = {}) {
  return createCloudLogin({
    root: sb.root,
    home: sb.home,
    deviceRoot: sb.deviceRoot,
    handles: {
      kind: "unavailable",
      reason: "no store in this test",
      remedy: "none",
    },
    env: { FORGE_DEVICE_ID: "dev-1" },
    signal: new AbortController().signal,
    fetch: () => Promise.reject(new Error("logout must not use the network")),
    ...overrides,
  });
}

const logoutFor = (sb: Sandbox) => (input: unknown) =>
  serviceFor(sb).logout(input);

const now = clock().now();
const store = (sb: Sandbox) =>
  credentialStore(openCloudFiles(sb.home), { wait: () => Promise.resolve() });
const otherTokenId = "bbbbbbbbbbbbbbbb";
const other = () =>
  entry(now, {
    identity: OTHER_PROJECT_ID,
    project: "other",
    id: otherTokenId,
    token: tokenFor(otherTokenId),
  });
const read = (path: string): string | null =>
  existsSync(path) ? readFileSync(path, "utf8") : null;
const bind = (sb: Sandbox) =>
  writeFileSync(sb.binding, `${JSON.stringify(bindingFor(), null, 2)}\n`);

test("logout without a manifest explains how to sign out each project", async () => {
  const sb = sandbox({ manifest: false });
  try {
    await store(sb).save(entry(now));
    const before = read(sb.credentials);
    const lines: string[] = [];
    const result = await serviceFor(sb, {
      progress: (line) => lines.push(line),
    }).logout({});
    expect(result).toEqual({ status: "not-bound", tokenRevoked: false });
    expect(read(sb.credentials)).toBe(before);
    expect(lines.join(" ")).toMatch(
      /\.forge\/project\.json.*forge auth logout.*all saved logins for that project on this device.*each project/i,
    );
  } finally {
    sb.close();
  }
});

test("logout removes this project's credential and the binding, keeps other projects, and prints no secret", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(other());
    const otherOnly = readFileSync(sb.credentials);
    await store(sb).save(entry(now));
    bind(sb);
    const result = await logoutFor(sb)({});
    expect(result).toEqual({
      status: "logged-out",
      origin: "https://forge.example.test",
      project: "proj",
      tokenId: "aaaaaaaaaaaaaaaa",
      tokenRevoked: false,
    });
    expect(JSON.stringify(result)).not.toContain("fct_");
    expect(read(sb.binding)).toBeNull();
    expect(store(sb).associations(PROJECT_ID)).toEqual([]);
    expect(readFileSync(sb.credentials).equals(otherOnly)).toBe(true);
  } finally {
    sb.close();
  }
});

test("a logout with nothing saved for this project, and a second logout, change nothing", async () => {
  const sb = sandbox();
  try {
    const expected = { status: "not-bound", tokenRevoked: false } as const;
    expect(await logoutFor(sb)({})).toEqual(expected);
    expect(existsSync(dirname(sb.credentials))).toBe(false);
    await store(sb).save(other());
    const before = read(sb.credentials);
    expect(await logoutFor(sb)({})).toEqual(expected);
    expect(read(sb.credentials)).toBe(before);
    await store(sb).save(entry(now));
    bind(sb);
    await logoutFor(sb)({});
    const after = read(sb.credentials);
    expect(await logoutFor(sb)({})).toEqual(expected);
    expect(read(sb.credentials)).toBe(after);
  } finally {
    sb.close();
  }
});

const loginTo = (sb: Sandbox, origin: string, project: string) => {
  const clk = clock();
  const net = network(
    () => json(startBody({ project })),
    () => approved(credentialJson(clk.now())),
  );
  return serviceFor(sb, {
    env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
    fetch: net.fetch,
    now: clk.now,
    wait: (ms, signal) => clk.wait(ms, signal),
    progress: () => {},
  }).login({ origin, project });
};

test.each(["bound", "half-finished login", "stale second credential"] as const)(
  "logout then login moves the project to another server: %s",
  async (start) => {
    const sb = sandbox();
    try {
      await store(sb).save(other());
      await store(sb).save(entry(now));
      if (start !== "half-finished login") bind(sb);
      if (start === "stale second credential") {
        const file = JSON.parse(read(sb.credentials)!) as {
          entries: Record<string, unknown>;
        };
        file.entries[`https://stale.example.test|${PROJECT_ID}|${PROJECT}`] =
          entry(now, { origin: "https://stale.example.test" });
        writeFileSync(sb.credentials, JSON.stringify(file));
      }
      await expect(loginTo(sb, OTHER_ORIGIN, "moved")).rejects.toMatchObject({
        error: {
          code: "INPUT_CONFLICT",
          repair: expect.stringContaining(
            "run forge auth logout, then forge auth login --origin <https-origin> --project <project>. Shared work stays on the old server. Logout removes every saved login of this project on this device. Other projects keep theirs,",
          ) as string,
        },
      });
      expect(await logoutFor(sb)({})).toMatchObject({
        status: start === "half-finished login" ? "not-bound" : "logged-out",
        tokenId: "aaaaaaaaaaaaaaaa",
      });
      expect(store(sb).associations(PROJECT_ID)).toEqual([]);
      await loginTo(sb, OTHER_ORIGIN, "moved");
      expect(JSON.parse(read(sb.binding)!)).toEqual(
        bindingFor({ origin: OTHER_ORIGIN, project: "moved" }),
      );
      expect(store(sb).associations(OTHER_PROJECT_ID)).toHaveLength(1);
    } finally {
      sb.close();
    }
  },
);

test("an unbound logout keeps a login that binds the checkout while logout waits for the lock", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    const held = openCloudFiles(sb.home).lock();
    const result = logoutFor(sb)({});
    bind(sb);
    held.release();
    expect(await result).toEqual({ status: "not-bound", tokenRevoked: false });
    expect(store(sb).associations(PROJECT_ID)).toHaveLength(1);
  } finally {
    sb.close();
  }
});

test("a binding of another project identity is not told to log out, because logout refuses it", async () => {
  const sb = sandbox();
  try {
    writeFileSync(
      sb.binding,
      JSON.stringify(bindingFor({ identity: OTHER_PROJECT_ID })),
    );
    const refused = loginTo(sb, ORIGIN, PROJECT);
    await expect(refused).rejects.toMatchObject({
      error: {
        code: "INPUT_CONFLICT",
        repair: expect.stringMatching(/^Restore the \.forge/) as string,
      },
    });
  } finally {
    sb.close();
  }
});

const lane = (number: number, released: boolean) => ({
  version: 1 as const,
  id: `work-${number}`,
  cloudId: `forge-${number}`,
  lane: {
    issue: `work-${number}`,
    worktree: "/lane",
    branch: "feat/one",
    brief: "brief.md",
  },
  grant: {
    subject: `issue:work-${number}`,
    generation: 1,
    holder: {
      actor: { kind: "agent" as const, id: "agent-1" },
      session: { id: "session-1", device: "dev-1" },
    },
    expiresAt: "2026-11-11T01:00:00.000Z",
  },
  active: !released,
  releaseNeeded: false,
});

test("logout names the unreleased lane leases this device recorded for that server, and no others", async () => {
  const sb = sandbox();
  const device = LocalState.deviceRecords(sb.deviceRoot);
  try {
    const client = (await device.open(true))!.client("forge/work", {
      kind: "agent",
      id: "agent-1",
    });
    writeBoundLane(client, bindingFor(), lane(1, false), 0);
    writeBoundLane(client, bindingFor(), lane(2, true), 0);
    writeBoundLane(
      client,
      bindingFor({ origin: OTHER_ORIGIN }),
      lane(3, false),
      0,
    );
    await device.close();
    await store(sb).save(entry(now));
    bind(sb);
    const lines: string[] = [];
    const progress = (line: string) => lines.push(line);
    await serviceFor(sb, { progress }).logout({});
    expect(lines).toEqual([
      `Warning: this device may still hold leases on ${ORIGIN}: forge-1 (recorded until 2026-11-11T01:00:00.000Z). Logout did not release them. They end when they expire, or log in there again and run forge lane release.`,
    ]);
  } finally {
    await device.close();
    sb.close();
  }
});

test("logout still unbinds, and says so, when the device lane records cannot be read", async () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.deviceRoot, { mode: 0o700 });
    writeFileSync(join(sb.deviceRoot, "records.sqlite"), "not a database");
    await store(sb).save(entry(now));
    bind(sb);
    const lines: string[] = [];
    const progress = (line: string) => lines.push(line);
    await serviceFor(sb, { progress }).logout({});
    expect(lines.join()).toContain("could not read this device's lane records");
    expect(read(sb.binding)).toBeNull();
  } finally {
    sb.close();
  }
});

test("a binding whose credential is already gone is still removed, and no token id is reported", async () => {
  const sb = sandbox();
  try {
    bind(sb);
    expect(await logoutFor(sb)({})).toEqual({
      status: "logged-out",
      origin: "https://forge.example.test",
      project: "proj",
      tokenRevoked: false,
    });
    expect(read(sb.binding)).toBeNull();
  } finally {
    sb.close();
  }
});

test("logout refuses to remove a binding that changed after it was read", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    bind(sb);
    const before = read(sb.credentials);
    const replacement = `${JSON.stringify(bindingFor({ project: "other" }))}\n`;
    const result = logoutFor(sb)({});
    writeFileSync(sb.binding, replacement);
    await expect(result).rejects.toMatchObject({
      error: {
        code: "INPUT_CONFLICT",
        retry: "reconcile_first",
        observed: { tokenId: "aaaaaaaaaaaaaaaa" },
      },
    });
    expect(read(sb.binding)).toBe(replacement);
    expect(read(sb.credentials)).toBe(before);
  } finally {
    sb.close();
  }
});

test.each(["login", "logout"] as const)(
  "%s keeps its credential write and binding change under the same lock",
  async (operation) => {
    const sb = sandbox();
    try {
      const observer = openCloudFiles(sb.home);
      if (operation === "logout") {
        await store(sb).save(entry(now));
        bind(sb);
      } else observer.lock().release();
      const before = read(sb.credentials);
      const seen: unknown[] = [];
      const clk = clock();
      const net = network(
        () => json(startBody()),
        () => approved(credentialJson(clk.now())),
      );
      const service = serviceFor(sb, {
        env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
        fetch: net.fetch,
        now: clk.now,
        wait: (ms, signal) => clk.wait(ms, signal),
        progress: () => {},
        security: {
          parent: () => undefined,
          directory: () => {},
          file(path) {
            if (basename(path) !== CREDENTIAL_FILE || read(path) === before)
              return;
            queueMicrotask(() => {
              try {
                const held = observer.lock();
                try {
                  const saved = store(sb).lookup(bindingFor(), now);
                  seen.push((saved !== undefined) === existsSync(sb.binding));
                } finally {
                  held.release();
                }
              } catch (error) {
                seen.push(
                  error instanceof ForgeFailure &&
                    error.error.code === "INPUT_CONFLICT"
                    ? true
                    : error,
                );
              }
            });
          },
        },
      });
      if (operation === "login")
        await service.login({ origin: ORIGIN, project: PROJECT });
      else await service.logout({});
      expect(seen).toEqual([true]);
      expect(existsSync(sb.binding)).toBe(operation === "login");
      expect(store(sb).lookup(bindingFor(), now) !== undefined).toBe(
        operation === "login",
      );
    } finally {
      sb.close();
    }
  },
);

test.each(["bound", "unbound"])(
  "logout cancelled while waiting for the credential lock changes neither file: %s",
  async (state) => {
    const sb = sandbox();
    try {
      await store(sb).save(entry(now));
      if (state === "bound") bind(sb);
      const credentials = read(sb.credentials);
      const binding = read(sb.binding);
      const abort = new AbortController();
      const held = openCloudFiles(sb.home).lock();
      const result = serviceFor(sb, { signal: abort.signal }).logout({});
      abort.abort();
      held.release();
      await expect(result).rejects.toMatchObject({
        error: { code: "INVOCATION_CANCELLED" },
      });
      expect(read(sb.credentials)).toBe(credentials);
      expect(read(sb.binding)).toBe(binding);
    } finally {
      sb.close();
    }
  },
);

test.each(["binding change", "cancellation"] as const)(
  "logout restores its credential when %s interrupts binding removal",
  async (interruption) => {
    const sb = sandbox();
    try {
      await store(sb).save(entry(now));
      bind(sb);
      const credentials = read(sb.credentials);
      const binding = read(sb.binding);
      const replacement = `${JSON.stringify(bindingFor({ project: "other" }))}\n`;
      const abort = new AbortController();
      let interrupted = false;
      const result = serviceFor(sb, {
        signal: abort.signal,
        security: {
          parent: () => undefined,
          directory: () => {},
          file(path) {
            if (
              interrupted ||
              basename(path) !== CREDENTIAL_FILE ||
              read(path) === credentials
            )
              return;
            interrupted = true;
            if (interruption === "binding change")
              writeFileSync(sb.binding, replacement);
            else abort.abort();
          },
        },
      }).logout({});
      await expect(result).rejects.toMatchObject({
        error: {
          code:
            interruption === "binding change"
              ? "INPUT_CONFLICT"
              : "INVOCATION_CANCELLED",
        },
      });
      expect(interrupted).toBe(true);
      expect(read(sb.credentials)).toBe(credentials);
      expect(read(sb.binding)).toBe(
        interruption === "binding change" ? replacement : binding,
      );
    } finally {
      sb.close();
    }
  },
);

test("a credential file that fails its integrity check is left as it is and the binding stays", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    bind(sb);
    writeFileSync(sb.credentials, "{}");
    await expect(logoutFor(sb)({})).rejects.toMatchObject({
      error: { code: "ACCOUNT_INTEGRITY" },
    });
    expect(read(sb.credentials)).toBe("{}");
    expect(read(sb.binding)).not.toBeNull();
  } finally {
    sb.close();
  }
});

test("a binding for another project identity removes nothing", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    writeFileSync(
      sb.binding,
      `${JSON.stringify(bindingFor({ identity: OTHER_PROJECT_ID }), null, 2)}\n`,
    );
    const before = read(sb.credentials);
    await expect(logoutFor(sb)({})).rejects.toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
    expect(read(sb.credentials)).toBe(before);
    expect(read(sb.binding)).not.toBeNull();
  } finally {
    sb.close();
  }
});

test("input with a value is refused as invalid and never echoed", async () => {
  const sb = sandbox();
  try {
    bind(sb);
    const error = await logoutFor(sb)({ token: SECRET }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ error: { code: "INPUT_INVALID" } });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(read(sb.binding)).not.toBeNull();
  } finally {
    sb.close();
  }
});

const siblings = () =>
  parseFanoutCredential(
    credentialJson(now, {
      projects: ["beta", "gamma"].map((project, at) => {
        const id = `${at}`.repeat(16);
        return {
          project,
          id,
          token: tokenFor(id),
          expiresAt: new Date(now + 30 * DAY).toISOString(),
        };
      }),
    }),
    "dev-1",
    now,
    PROJECT,
  ).grants;
const projectFile = (sb: Sandbox) =>
  read(join(dirname(sb.credentials), PROJECT_CREDENTIAL_FILE));

test("logout also removes the sibling credentials a fan-out login saved for the origin and keeps another origin's", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    await store(sb).saveProjects(ORIGIN, siblings());
    await store(sb).saveProjects("https://other.example.test", siblings());
    bind(sb);
    await logoutFor(sb)({});
    for (const project of ["beta", "gamma"]) {
      expect(
        store(sb).lookupProject({ origin: ORIGIN, project }, now),
      ).toBeUndefined();
      expect(
        store(sb).lookupProject(
          { origin: "https://other.example.test", project },
          now,
        ),
      ).toBeDefined();
    }
    expect(projectFile(sb)).not.toContain(`${ORIGIN}|`);
  } finally {
    sb.close();
  }
});

test("a logout refused because the binding changed leaves the sibling credentials in place", async () => {
  const sb = sandbox();
  try {
    await store(sb).save(entry(now));
    await store(sb).saveProjects(ORIGIN, siblings());
    bind(sb);
    const before = projectFile(sb);
    const result = logoutFor(sb)({});
    writeFileSync(
      sb.binding,
      `${JSON.stringify(bindingFor({ project: "other" }))}\n`,
    );
    await expect(result).rejects.toMatchObject({
      error: { code: "INPUT_CONFLICT" },
    });
    expect(projectFile(sb)).toBe(before);
    expect(
      store(sb).lookupProject({ origin: ORIGIN, project: "beta" }, now),
    ).toBeDefined();
  } finally {
    sb.close();
  }
});
