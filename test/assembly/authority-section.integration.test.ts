import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { using, STORE, LocalState } from "./existing-store.fixture.ts";
import { open } from "../blocks/report/fixtures.ts";
import { gitExecutable } from "../../tools/git-executable.ts";
import {
  credentialStore,
  openCloudFiles,
  writeBinding,
} from "../../src/assembly/cloud-profile.ts";
import { openAuthorityLock } from "../../src/adapters/store-sqlite/authority-lock.ts";
import type { StorePort } from "../../src/ports/store.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../support/git-history.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const acquire = Object.getOwnPropertyDescriptor(
  LocalState.prototype,
  "acquire",
)!.value as LocalState["acquire"];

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
    const inject = spyOn(LocalState.prototype, "acquire").mockImplementation(
      async function (this: LocalState, write, signal) {
        const lease = await acquire.call(this, write, signal);
        if (write && lease.value) {
          const owner = lease.value;
          const putNext = owner.putNext.bind(owner);
          owner.putNext = (...args) => {
            if (!existsSync(s.binding))
              writeFileSync(s.binding, JSON.stringify(fx.bindingFor()));
            return putNext(...args);
          };
        }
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
    root, home, deviceRoot,
    handles: {kind: "unavailable", reason: "no store in this test", remedy: "none"},
    env: {FORGE_NO_BROWSER: "1", FORGE_DEVICE_ID: "dev-1"},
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

for (const reinit of [true, false])
  test(`${reinit ? "reinit" : "first open"} keeps peer login out through store publication`, async () => {
    const files = (await import(
      new URL(
        "../../dist/src/adapters/store-sqlite/file-ops.js",
        import.meta.url,
      ).href
    )) as typeof import("../../src/adapters/store-sqlite/file-ops.ts");
    const s = fx.sandbox();
    writeFileSync(join(s.root, ".forge", "config.yaml"), config);
    const { assembly, call } = await open(s.root, s.deviceRoot, s.home, {});
    const target = join(realpathSync.native(s.root), ".forge", "state.sqlite");
    let raced: unknown;
    const probe = (path: string) => {
      if (path === target) raced = login(s);
    };
    const { linkDurable, createPrivateFile } = files;
    const boundary = reinit
      ? spyOn(files, "linkDurable").mockImplementation((from, to, fs) => {
          probe(to);
          linkDurable(from, to, fs);
        })
      : spyOn(files, "createPrivateFile").mockImplementation(
          (path, flags, fs) => {
            probe(path);
            return createPrivateFile(path, flags, fs);
          },
        );
    try {
      const result = reinit
        ? await call("store.reinit", {})
        : await call("issue.create", { title: "First publication" });
      expect(raced).toEqual({ code: "UNAVAILABLE", retry: "safe" });
      expect(result).toMatchObject({ ok: true });
      expect(existsSync(target)).toBe(true);
      expect(existsSync(s.binding) || existsSync(s.credentials)).toBe(false);
      expect(login(s)).toEqual({ binding: "created" });
    } finally {
      boundary.mockRestore();
      await assembly.close();
      s.close();
    }
  });

function git(root: string, ...args: string[]) {
  const out = spawnSync(
    gitExecutable(),
    [
      ...NO_BACKGROUND_WORKTREE_PRUNE,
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
    const { assembly, call } = await open(root, s.deviceRoot, s.home, {
      env: {
        HOME: s.home,
        PATH: process.env.PATH ?? process.env.Path ?? "",
        PATHEXT: process.env.PATHEXT ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        WINDIR: process.env.WINDIR ?? "",
        TEMP: process.env.TEMP ?? "",
        TMP: process.env.TMP ?? "",
      },
    });
    try {
      const seed = await call("issue.create", { title: "Nested authority" });
      if (!seed.ok) throw new Error(JSON.stringify(seed.error));
      const { id } = seed.result as { id: string };
      const path = realpathSync.native(join(store, ".forge", "state.sqlite"));
      const before = await history(path);
      const status = () =>
        git(s.root, "status", "--porcelain", "--untracked-files=all");
      const beforeStatus = status();
      let raced: unknown;
      let retained: Awaited<ReturnType<LocalState["open"]>>;
      const pin = spyOn(LocalState.prototype, "acquire").mockImplementation(
        async function (this: LocalState, write, signal) {
          const lease = await acquire.call(this, write, signal);
          if (write && lease.value) {
            try {
              retained = await this.open(true);
            } catch (error) {
              await lease.close();
              throw error;
            }
          }
          return lease;
        },
      );
      const exec = Object.getOwnPropertyDescriptor(Database.prototype, "exec")!
        .value as Database["exec"];
      const boundary = spyOn(Database.prototype, "exec").mockImplementation(
        function (this: Database, sql, ...params) {
          if (
            sql === "COMMIT" &&
            this.filename === path &&
            raced === undefined &&
            this.query(
              "SELECT 1 FROM state_records WHERE key LIKE 'comment:%'",
            ).get()
          ) {
            raced = login(s);
          }
          return exec.call(this, sql, ...params);
        },
      );
      let commented: Awaited<ReturnType<typeof call>>;
      try {
        commented = await call("issue.comment", { id, body: "Before bind" });
      } finally {
        boundary.mockRestore();
        pin.mockRestore();
      }
      expect(raced).toEqual({ code: "UNAVAILABLE", retry: "safe" });
      expect(commented).toMatchObject({ ok: true });
      expect([existsSync(s.binding), existsSync(s.credentials)]).toEqual([
        false,
        false,
      ]);
      expect(status()).toBe(beforeStatus);
      expect(git(s.root, "check-ignore", ".forge/authority.lock")).toBe(
        ".forge/authority.lock",
      );
      expect(login(s)).toEqual({ binding: "created" });
      const committed = await history(path);
      const comments = ({ rows }: typeof before) =>
        rows.filter(({ key }) => key.startsWith("comment:"));
      expect(comments(committed)).toHaveLength(comments(before).length + 1);
      expect(() =>
        retained!.put(
          "forge/work",
          "test-after-login",
          true,
          { kind: "human", id: "h1" },
          { expectRevision: 0 },
        ),
      ).toThrow(
        expect.objectContaining({
          error: expect.objectContaining({
            code: "UNAVAILABLE",
            retry: "reconcile_first",
          }) as unknown,
        }),
      );
      expect(await history(path)).toEqual(committed);
    } finally {
      await assembly.close();
      s.close();
    }
  });
}

test("credential readback still excludes a peer at binding publication", async () => {
  const s = fx.sandbox();
  const lock = await openAuthorityLock(s.root);
  try {
    const store = credentialStore(openCloudFiles(s.home));
    const home = join(s.dir, "peer-home");
    mkdirSync(home);
    let raced: unknown;
    const result = await store.save(
      fx.entry(Date.now()),
      () => {
        expect(existsSync(s.credentials)).toBe(true);
        expect(existsSync(s.binding)).toBe(false);
        raced = login({ ...s, home });
        return writeBinding(s.root, fx.bindingFor());
      },
      () => lock.enter(() => {}),
    );
    expect(raced).toEqual({ code: "UNAVAILABLE", retry: "safe" });
    expect(result).toBe("created");
  } finally {
    lock.close();
    s.close();
  }
});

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
    const authority = () => {
      opens++;
      if (failure === "abort") abort.abort(fault);
      return Promise.resolve({
        enter: () => () => {},
        close: () => {
          closes++;
        },
      });
    };
    const store: StorePort = {
      open() {
        if (failure !== "unavailable") return Promise.reject(fault);
        return Promise.resolve({
          ok: false,
          unavailable: {
            kind: "unavailable",
            reason: "injected",
            remedy: "retry",
          },
        });
      },
    };
    const s = fx.sandbox();
    const writer = new LocalState(
      STORE(s),
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      authority,
    );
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
