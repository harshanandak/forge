import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { using, STORE, LocalState } from "./existing-store.fixture.ts";
import { open } from "../blocks/report/fixtures.ts";
import { gitExecutable } from "../../tools/git-executable.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { StorePort } from "../../src/ports/store.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const sqlite = (await import(
  new URL("../../dist/src/adapters/store-sqlite/index.js", import.meta.url).href
)) as typeof import("../../src/adapters/store-sqlite/index.ts");
const createSqliteStore = sqlite.createSqliteStore;
const config = JSON.stringify({
  schemaVersion: "forge.config/1",
  blocks: { work: { source: { builtin: "forge/work" } } },
});

async function history(path: string) {
  const state = new LocalState(path);
  try {
    const owner = await state.open(false);
    return {
      rows: owner!.list("forge/work"),
      events: owner!.events("forge/work"),
    };
  } finally {
    await state.close();
  }
}

test("R1 local issue.comment refuses a binding published after writable acquisition without rows or events", async () => {
  await using({}, async ({ call, s }) => {
    const seed = await call("issue.create", { title: "Authority race" });
    expect(seed.ok).toBe(true);
    if (!seed.ok) throw new Error(seed.error.code);
    const { id } = seed.result as { id: string };
    const before = await history(STORE(s));
    const acquire = LocalState.prototype.acquire;
    const inject = spyOn(LocalState.prototype, "acquire").mockImplementation(
      async function (this: LocalState, write, signal) {
        const lease = await acquire.call(this, write, signal);
        if (write && lease.value && !existsSync(s.binding))
          writeFileSync(s.binding, JSON.stringify(fx.bindingFor()));
        return lease;
      },
    );
    try {
      const result = await call("issue.comment", {
        id,
        body: "racing comment",
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", retry: "reconcile_first" },
      });
    } finally {
      inject.mockRestore();
    }
    expect(await history(STORE(s))).toEqual(before);
  });
});

const loginCode = `
  import { createCloudLogin } from ${JSON.stringify(new URL("../../src/assembly/cloud-login.ts", import.meta.url).href)};
  import * as fx from ${JSON.stringify(new URL("./cloud-fixture.ts", import.meta.url).href)};
  const [root, home, deviceRoot] = process.argv.slice(1);
  const clk = fx.clock();
  const login = createCloudLogin({
    root, home, deviceRoot, env: {FORGE_NO_BROWSER: "1", FORGE_DEVICE_ID: "dev-1"},
    signal: new AbortController().signal, now: clk.now, wait: clk.wait, progress() {},
    fetch: fx.network(() => fx.json(fx.startBody()), () => fx.approved(fx.credentialJson(clk.now()))).fetch,
  });
  try {
    const { binding } = await login.login({origin: fx.ORIGIN, project: fx.PROJECT});
    process.stdout.write(JSON.stringify({binding}));
  } catch (error) {
    process.stdout.write(JSON.stringify({code: error.error?.code, retry: error.error?.retry}));
  }
`;

function login(s: fx.Sandbox): unknown {
  const out = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", loginCode, s.root, s.home, s.deviceRoot],
    { encoding: "utf8", windowsHide: true, timeout: 12_000 },
  );
  expect(out.error).toBeUndefined();
  expect(out.status).toBe(0);
  return JSON.parse(out.stdout) as unknown;
}

function git(root: string, ...args: string[]) {
  const out = spawnSync(
    gitExecutable(),
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      ...args,
    ],
    {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    },
  );
  if (out.status !== 0) throw new Error(out.stderr);
  return out.stdout.trim();
}

function nested(s: fx.Sandbox, linked: boolean) {
  const store = join(s.root, "nested");
  git(s.root, "init", "-b", "main");
  copyFileSync(
    new URL("../../.gitignore", import.meta.url),
    join(s.root, ".gitignore"),
  );
  mkdirSync(join(store, ".forge"), { recursive: true });
  writeFileSync(join(store, ".forge", "config.yaml"), config);
  git(s.root, "add", ".");
  git(s.root, "commit", "-m", "fixture");
  const linkedRoot = join(s.dir, "linked");
  if (linked) git(s.root, "worktree", "add", "--detach", linkedRoot);
  return { root: linked ? join(linkedRoot, "nested") : store, store };
}

for (const linked of [false, true]) {
  test(`checkout login excludes a nested ${linked ? "linked" : "primary"} project writer`, async () => {
    const s = fx.sandbox();
    const { root, store } = nested(s, linked);
    const { assembly, call } = await open(root, s.deviceRoot, s.home, {});
    try {
      const seeded = await call("issue.create", { title: "Before login" });
      expect(seeded.ok).toBe(true);
      const id = (seeded.result as { id: string }).id;
      const path = join(store, ".forge", "state.sqlite");
      const before = await history(path);
      let raced: unknown;
      let localEffects: boolean | undefined;
      const inject = spyOn(sqlite, "createSqliteStore").mockImplementation(
        (base, hooks, device) =>
          createSqliteStore(
            base,
            {
              ...hooks,
              step(name) {
                hooks?.step?.(name);
                if (name !== "write-locked" || raced !== undefined || device)
                  return;
                raced = login(s);
                localEffects =
                  existsSync(s.binding) || existsSync(s.credentials);
              },
            },
            device,
          ),
      );
      let retained: StateOwner | undefined;
      const acquire = LocalState.prototype.acquire;
      const pin = spyOn(LocalState.prototype, "acquire").mockImplementation(
        async function (this: LocalState, write, signal) {
          const lease = await acquire.call(this, write, signal);
          if (write && lease.value) retained = await this.open(true, signal);
          return lease;
        },
      );
      try {
        expect(
          (await call("issue.comment", { id, body: "before binding" })).ok,
        ).toBe(true);
      } finally {
        pin.mockRestore();
        inject.mockRestore();
      }
      expect(retained).toBeDefined();
      expect(raced).toEqual({ code: "UNAVAILABLE", retry: "safe" });
      expect(localEffects).toBe(false);
      expect(git(s.root, "status", "--porcelain")).toBe("");
      expect(login(s)).toEqual({ binding: "created" });
      const committed = await history(path);
      expect(committed.rows.length).toBeGreaterThan(before.rows.length);
      expect(() =>
        retained?.put(
          "test/authority",
          "after-login",
          true,
          { kind: "human", id: "h1" },
          { expectRevision: 0 },
        ),
      ).toThrow(
        expect.objectContaining({
          error: expect.objectContaining({
            code: "UNAVAILABLE",
            retry: "reconcile_first",
          }),
        }),
      );
      expect(await history(path)).toEqual(committed);
    } finally {
      await assembly.close();
      s.close();
    }
  });
}

for (const obstruction of ["file", "redirected"] as const) {
  test(`unsafe shared lock parent (${obstruction}) leaves nested state and destination untouched`, async () => {
    const s = fx.sandbox();
    try {
      const { root, store } = nested(s, false);
      const destination = join(s.dir, "Dropbox");
      mkdirSync(destination);
      const sharedForge = join(s.root, ".forge");
      const path = join(store, ".forge", "state.sqlite");
      const seed = await open(root, s.deviceRoot, s.home, {});
      expect(
        (await seed.call("issue.create", { title: "Before obstruction" })).ok,
      ).toBe(true);
      await seed.assembly.close();
      const before = readFileSync(path);
      rmSync(sharedForge, { recursive: true });
      if (obstruction === "file") writeFileSync(sharedForge, "blocked");
      else
        symlinkSync(
          destination,
          sharedForge,
          process.platform === "win32" ? "junction" : "dir",
        );
      const reopened = await open(root, s.deviceRoot, s.home, {});
      try {
        expect(
          (await reopened.call("issue.create", { title: "Refused" })).ok,
        ).toBe(false);
      } finally {
        await reopened.assembly.close();
      }
      expect(readFileSync(path)).toEqual(before);
      expect(existsSync(join(destination, "authority.lock"))).toBe(false);
    } finally {
      s.close();
    }
  });
}

for (const failure of ["abort", "throw", "unavailable"] as const) {
  test(`a provisional state lock closes once on ${failure}`, async () => {
    let closes = 0;
    let opens = 0;
    const abort = new AbortController();
    const fault = new Error("injected open failure");
    const authority = async () => {
      opens++;
      if (failure === "abort") abort.abort(fault);
      return {
        enter: () => () => {},
        close: () => {
          closes++;
        },
      };
    };
    const store: StorePort = {
      async open() {
        if (failure !== "unavailable") throw fault;
        return {
          ok: false,
          unavailable: {
            kind: "unavailable",
            reason: "injected",
            remedy: "retry",
          },
        };
      },
    };
    const s = fx.sandbox();
    const args = [
      STORE(s),
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      authority,
    ] as const;
    const Open = LocalState as unknown as new (
      ...parameters: typeof args
    ) => LocalState;
    const writer = new Open(...args);
    try {
      await expect(writer.acquire(true, abort.signal)).rejects.toThrow(
        failure === "unavailable" ? "injected" : fault.message,
      );
    } finally {
      await writer.close();
      s.close();
    }
    expect([opens, closes]).toEqual([1, 1]);
  });
}
