import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cloudBinding } from "../../src/assembly/cloud-binding.ts";
import { refuseUnsupportedProjectWrite } from "../../src/assembly/cloud-authority.ts";
import {
  credentialStore,
  openCloudFiles,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { createAssemblyProviders } from "../../src/assembly/providers.ts";
import { LocalState as SourceState } from "../../src/assembly/state.ts";
import { wireDeviceId } from "../../src/assembly/wire-device.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import { laneCommands } from "../blocks/l7-work/lane-repository-fixture.ts";
import {
  evidenceInput,
  openEvidenceStore,
} from "../blocks/work/lane-evidence-fixture.ts";
import { cliFixture, seededDevice } from "../tools/lane-seeded-fixture.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(30_000);
type Box = fx.Sandbox;
const NOW = Date.UTC(2026, 10, 11);
const OWN_TOKEN = "O".repeat(43);
const BOUND = {
  kind: "bound",
  identity: fx.PROJECT_ID,
  origin: fx.ORIGIN,
  project: fx.PROJECT,
} as const;

/** Every path under `dir`, with the text of each file. */
const tree = (dir: string) =>
  (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((p) => {
    const full = join(dir, p);
    return fs.statSync(full).isFile()
      ? [p, fs.readFileSync(full, "base64")]
      : [p];
  });
async function boxed(run: (s: Box) => unknown) {
  const s = fx.sandbox();
  try {
    await run(s);
  } finally {
    s.close();
  }
}
function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure)
      return { code: error.error.code, message: error.error.message };
    throw error;
  }
  return undefined;
}
const bind = (s: Box, change = {}) =>
  fs.writeFileSync(s.binding, `${JSON.stringify(fx.bindingFor(change))}\n`);
const save = (s: Box, saved: CredentialEntry) =>
  credentialStore(openCloudFiles(s.home)).save(saved);
const manifest = (s: Box) => join(s.root, ".forge", "project.json");
const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
    { cwd, encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  expect(run.error ?? ((run.status ?? 2) > 1 ? run.stderr : "")).toBe("");
  return run.status;
};
test("a project with no binding and no remembered credential is unbound, and inspecting it creates nothing", () =>
  boxed((s) => {
    const before = tree(s.dir);
    const absent = join(s.dir, "absent-home");
    for (const home of [s.home, absent, undefined])
      expect(cloudBinding(s.root, home)).toEqual({ kind: "unbound" });
    expect(tree(s.dir)).toEqual(before);
    expect(fs.existsSync(join(s.home, ".forge"))).toBe(false);
    expect(fs.existsSync(absent)).toBe(false);
    fs.rmSync(manifest(s));
    expect(cloudBinding(s.root, s.home)).toEqual({ kind: "unbound" });
  }));

test("a binding that matches the manifest is bound, with exactly its fields, and nothing is written", () =>
  boxed(async (s) => {
    bind(s);
    expect(cloudBinding(s.root, s.home)).toEqual(BOUND);
    // A remembered credential that agrees changes nothing, and no token is read into the result.
    await save(s, fx.entry(NOW));
    const saved = tree(s.dir);
    const got = cloudBinding(s.root, s.home);
    expect(got).toEqual(BOUND);
    expect(JSON.stringify(got)).not.toContain(OWN_TOKEN);
    expect(tree(s.dir)).toEqual(saved);
  }));

test("a nested folder and a linked worktree resolve to the same binding", () =>
  boxed((s) => {
    bind(s);
    const linked = join(s.dir, "linked");
    for (const args of [
      ["init", "--quiet"],
      ["add", ".forge/project.json", ".forge/cloud.json"],
      ["commit", "--quiet", "-m", "x"],
      ["worktree", "add", "--quiet", "--detach", linked, "HEAD"],
    ])
      expect([args[0], git(s.root, ...args)]).toEqual([args[0], 0]);
    for (const base of [s.root, linked]) {
      const nested = join(base, "src", "deep");
      fs.mkdirSync(nested, { recursive: true });
      expect([base, cloudBinding(nested, s.home)]).toEqual([base, BOUND]);
      expect(cloudBinding(base, s.home)).toEqual(BOUND);
    }
  }));

const built = (module: string) =>
  new URL(`../../dist/src/${module}.js`, import.meta.url).href;

test("an older linked checkout sees main's binding while its local lease is live", async () => {
  const [
    { createAssembly, localContext },
    { LocalState },
    { createProcessPort },
    launch,
    { dispatch },
  ] = await Promise.all([
    import(built("assembly/index")) as Promise<
      typeof import("../../src/assembly/index.ts")
    >,
    import(built("assembly/state")) as Promise<
      typeof import("../../src/assembly/state.ts")
    >,
    import(built("adapters/process/index")) as Promise<
      typeof import("../../src/adapters/process/index.ts")
    >,
    import(built("adapters/process/run")) as Promise<
      typeof import("../../src/adapters/process/run.ts")
    >,
    import(built("surface/dispatch")) as Promise<
      typeof import("../../src/surface/dispatch.ts")
    >,
  ]);
  const dir = fs.realpathSync(
    fs.mkdtempSync(join(tmpdir(), "forge-authority-")),
  );
  const assemblies: Awaited<ReturnType<typeof createAssembly>>[] = [];
  try {
    const { repo, request, forge } = cliFixture(dir);
    const { workspace, issue } = request;
    const deviceRoot = join(dir, "device");
    const manifest = ".forge/project.json";
    const binding = ".forge/cloud.json";
    const home = join(dir, "isolated-home");
    const lease = forge(["lane", "show", issue]).lease as LeaseRecord;
    expect(lease.generation).toBeGreaterThan(0);
    expect(Date.parse(lease.expiresAt)).toBeGreaterThan(Date.now());
    expect(fs.existsSync(join(repo, ".forge", "state.sqlite"))).toBe(true);
    for (const path of [manifest, binding]) {
      expect(fs.existsSync(join(repo, path))).toBe(false);
      expect(fs.existsSync(join(workspace, path))).toBe(false);
    }
    expect(cloudBinding(workspace, home)).toEqual({ kind: "unbound" });
    fs.mkdirSync(home);
    const localDevice = seededDevice;
    await credentialStore(openCloudFiles(home)).save(
      fx.entry(NOW, { localDevice, device: wireDeviceId(localDevice) }),
    );
    const cloudIssue = {
      ...forge(["issue", "show", issue]),
      title: "Served by cloud",
    };
    const issueRead = () =>
      fx.json({
        ok: true,
        op: "issue.show",
        status: "OK",
        result: cloudIssue,
        warnings: [],
      });
    const net = fx.network(issueRead, issueRead);
    const config = fs.readFileSync(join(repo, ".forge/config.yaml"), "utf8");
    const open = async (root: string) => {
      const assembly = await createAssembly({
        root,
        deviceRoot,
        providers: {
          env: {
            PATH: process.env.PATH ?? process.env.Path ?? "",
            PATHEXT: process.env.PATHEXT ?? "",
            SystemRoot: process.env.SystemRoot ?? "",
            WINDIR: process.env.WINDIR ?? "",
            TEMP: process.env.TEMP ?? "",
            TMP: process.env.TMP ?? "",
            HOME: home,
            FORGE_DEVICE_ID: localDevice,
          },
          cloudLogin: { fetch: net.fetch, now: () => NOW },
        },
      });
      assemblies.push(assembly);
      return assembly;
    };
    const call = (
      assembly: (typeof assemblies)[number],
      op: string,
      input: object,
    ) =>
      dispatch(assembly.catalog, op, input, {
        caller: "human",
        context: {
          ...localContext(
            assembly,
            lease.holder.actor,
            lease.holder.session.id,
          ),
          session: lease.holder.session,
          leaseGeneration: lease.generation,
        },
      });
    const configure = (root: string) => {
      fs.mkdirSync(join(root, ".forge"), { recursive: true });
      fs.writeFileSync(join(root, ".forge/config.yaml"), config);
    };
    configure(workspace);
    const nested = join(workspace, "src", "deep");
    configure(nested);
    const readback = async () => {
      const db = await openEvidenceStore(repo, ".forge/state.sqlite", true);
      try {
        expect(db.owner.lease("forge/work", lease.subject)).toEqual(lease);
        return db.snapshot();
      } finally {
        await db.close();
      }
    };
    const cached = await open(workspace);
    type ProjectState = InstanceType<typeof LocalState>;
    let reacquire: (() => ReturnType<ProjectState["acquire"]>) | undefined;
    const acquire = Object.getOwnPropertyDescriptor(
      LocalState.prototype,
      "acquire",
    )!.value as ProjectState["acquire"];
    const pinned = spyOn(LocalState.prototype, "acquire").mockImplementation(
      async function (this: ProjectState, write, signal) {
        const owned = await acquire.call(this, write, signal);
        if (write && owned.value?.lease("forge/work", lease.subject)) {
          await this.open(true);
          reacquire = () => this.acquire(true);
        }
        return owned;
      },
    );
    try {
      expect(
        await call(cached, "issue.comment", {
          id: issue,
          body: "Pin the writable owner",
        }),
      ).toMatchObject({ ok: true });
      expect(reacquire).toBeDefined();
    } finally {
      pinned.mockRestore();
    }
    fs.writeFileSync(
      join(repo, manifest),
      JSON.stringify({ schema: 1, id: BOUND.identity }),
    );
    fs.writeFileSync(join(repo, binding), JSON.stringify(fx.bindingFor()));
    const before = await readback();
    expect(
      before.events.filter(({ key }) => key.startsWith("lane-evidence:")),
    ).toEqual([]);
    const files = [tree(repo), tree(deviceRoot)];
    expect(cloudBinding(repo, home)).toEqual(BOUND);
    expect(cloudBinding(workspace, home)).toEqual(BOUND);
    expect(cloudBinding(nested, home)).toEqual(BOUND);
    const fresh = await open(nested);
    const reserve = {
      ...evidenceInput,
      id: issue,
      workspace,
      branch: request.branch,
      head: request.expectedHead,
      digest: request.brief.digest,
      generation: lease.generation,
    };
    const writes = spyOn(LocalState.prototype, "acquire").mockImplementation(
      () => {
        throw new Error("Bound work operation reached the local state owner");
      },
    );
    const processes = spyOn(launch, "runProcess");
    try {
      const probe = await createProcessPort({
        supervision: {
          cleanupTimeoutMs: 1_000,
          pollIntervalMs: 25,
          drainTimeoutMs: 100,
          maxConcurrent: 1,
        },
      }).run(
        { kind: "resolved", path: process.execPath },
        ["-e", "process.exit(0)"],
        {
          cwd: dir,
          env: { SystemRoot: process.env.SystemRoot ?? "" },
          timeoutMs: 5_000,
          maxOutputBytes: 256,
        },
      );
      expect(probe.exitCode).toBe(0);
      expect(processes.mock.calls).toHaveLength(1);
      processes.mockClear();
      for (const assembly of [cached, fresh]) {
        expect(await call(assembly, "lane.evidence", reserve)).toMatchObject({
          ok: false,
          error: {
            code: "INPUT_INVALID",
            message:
              "lane.evidence is not served by the cloud authority of a cloud-bound project yet.",
          },
        });
        expect(net.calls).toHaveLength(0);
      }
      expect(writes.mock.calls).toEqual([]);
      expect(processes.mock.calls).toEqual([]);
    } finally {
      processes.mockRestore();
      writes.mockRestore();
    }
    await expect(
      reacquire!().then((owned) => owned.close()),
    ).rejects.toMatchObject({
      error: { code: "UNAVAILABLE" },
    });
    expect(await readback()).toEqual(before);
    expect([tree(repo), tree(deviceRoot)]).toEqual(files);
    for (const assembly of [cached, fresh]) {
      expect(await call(assembly, "issue.show", { id: issue })).toMatchObject({
        ok: true,
        result: { id: issue, title: cloudIssue.title },
      });
    }
    expect(net.calls).toHaveLength(2);
  } finally {
    for (const assembly of assemblies) await assembly.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linked binding conflicts and unverified Git metadata refuse without changes", () =>
  boxed((s) => {
    bind(s);
    const linked = join(s.dir, "linked");
    for (const args of [
      ["init", "--quiet"],
      ["add", ".forge/project.json", ".forge/cloud.json"],
      ["commit", "--quiet", "-m", "fixture"],
      ["worktree", "add", "--quiet", "--detach", linked, "HEAD"],
    ])
      expect(git(s.root, ...args)).toBe(0);
    const local = join(linked, ".forge/cloud.json");
    const manifest = join(linked, ".forge/project.json");
    const verifyRefusal = (code: string) => {
      const before = tree(s.dir);
      expect(refusal(() => cloudBinding(linked, s.home))?.code).toBe(code);
      expect(tree(s.dir)).toEqual(before);
    };
    expect(cloudBinding(linked, s.home)).toEqual(BOUND);
    for (const change of [{ origin: fx.OTHER_ORIGIN }, { project: "other" }]) {
      fs.writeFileSync(local, JSON.stringify(fx.bindingFor(change)));
      verifyRefusal("INPUT_CONFLICT");
    }
    fs.writeFileSync(local, JSON.stringify(fx.bindingFor()));
    fs.rmSync(manifest);
    verifyRefusal("CONTEXT_MISSING");
    fs.copyFileSync(join(s.root, ".forge/project.json"), manifest);
    fs.rmSync(s.binding);
    verifyRefusal("INPUT_CONFLICT");
    bind(s);
    fs.writeFileSync(
      manifest,
      JSON.stringify({ schema: 1, id: fx.OTHER_PROJECT_ID }),
    );
    fs.rmSync(local);
    verifyRefusal("INPUT_CONFLICT");
    fs.rmSync(manifest);
    expect(cloudBinding(linked, s.home)).toEqual(BOUND);
    const other = join(s.dir, "other-linked");
    expect(
      git(s.root, "worktree", "add", "--quiet", "--detach", other, "HEAD"),
    ).toBe(0);
    const admin = adminDirectory(linked);
    const backlink = join(admin, "gitdir");
    const original = fs.readFileSync(backlink);
    fs.writeFileSync(backlink, join(other, ".git") + "\n");
    verifyRefusal("CONTEXT_MISSING");
    fs.writeFileSync(backlink, original);
    const common = join(admin, "commondir");
    const normal = fs.readFileSync(common, "utf8");
    expect(cloudBinding(linked, s.home)).toEqual(BOUND);
    fs.writeFileSync(
      common,
      "./".repeat(2_049) + relative(admin, resolve(admin, normal.trimEnd())),
    );
    verifyRefusal("CONTEXT_MISSING");
  }));

test("bare and separate Git directories have no verified shared checkout", () =>
  boxed((s) => {
    const bare = join(s.dir, "bare");
    fs.mkdirSync(bare);
    expect(git(bare, "init", "--quiet", "--bare")).toBe(0);
    expect(
      git(
        s.root,
        "init",
        "--quiet",
        "--separate-git-dir",
        join(s.dir, "admin"),
      ),
    ).toBe(0);
    const before = tree(s.dir);
    for (const root of [bare, s.root])
      expect(refusal(() => cloudBinding(root, s.home))?.code).toBe(
        "CONTEXT_MISSING",
      );
    expect(tree(s.dir)).toEqual(before);
  }));

test("a linked checkout refuses cloud login before any request or credential setup", () =>
  boxed(async (s) => {
    const linked = join(s.dir, "linked");
    for (const args of [
      ["init", "--quiet"],
      ["add", ".forge/project.json"],
      ["commit", "--quiet", "-m", "fixture"],
      ["worktree", "add", "--quiet", "--detach", linked, "HEAD"],
    ])
      expect(git(s.root, ...args)).toBe(0);
    const net = fx.network();
    const providers = createAssemblyProviders(linked, {
      deviceRoot: s.deviceRoot,
      env: { HOME: s.home },
      cloudLogin: { fetch: net.fetch },
    });
    const service = providers.cloudLogin!({
      op: "cloud.login",
      effects: ["files:write", "external:forge-cloud"],
      signal: new AbortController().signal,
      deadline: Date.now() + 15_000,
      processContainment: "supervised",
    });
    const before = tree(s.dir);
    await expect(
      Promise.resolve().then(() =>
        service.login({ origin: fx.ORIGIN, project: fx.PROJECT }),
      ),
    ).rejects.toMatchObject({
      error: {
        code: "CONTEXT_MISSING",
        message:
          "Run forge auth login from the main checkout that owns the shared state.",
      },
    });
    expect(net.calls).toEqual([]);
    expect(tree(s.dir)).toEqual(before);
  }));

test("a submodule keeps its own authority and refuses writes from its linked worktree", () =>
  boxed(async (s) => {
    const library = join(s.dir, "library");
    const linked = join(s.dir, "linked");
    fs.mkdirSync(library);
    expect(git(library, "init", "--quiet")).toBe(0);
    expect(
      git(library, "commit", "--quiet", "--allow-empty", "-m", "library"),
    ).toBe(0);
    bind(s);
    for (const args of [
      ["init", "--quiet"],
      [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--quiet",
        library,
        "sub#one",
      ],
      ["add", "-A"],
      ["commit", "--quiet", "-m", "fixture"],
      ["worktree", "add", "--quiet", "--detach", linked, "HEAD"],
    ])
      expect(git(s.root, ...args)).toBe(0);
    expect(
      git(
        linked,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
      ),
    ).toBe(0);
    expect(cloudBinding(linked, s.home)).toEqual(BOUND);
    const submodule = join(linked, "sub#one");
    expect(
      fs.readFileSync(join(adminDirectory(submodule), "config"), "utf8"),
    ).toMatch(/worktree\s*=\s*"[^"]*sub#one"/);
    expect(cloudBinding(submodule, s.home)).toEqual({
      kind: "unbound",
    });
    const detached = join(linked, "submodule-worktree");
    expect(
      git(
        submodule,
        "worktree",
        "add",
        "--quiet",
        "--detach",
        detached,
        "HEAD",
      ),
    ).toBe(0);
    configureWork(detached);
    const admin = adminDirectory(detached);
    const common = join(admin, "commondir");
    expect(
      fs.realpathSync(resolve(admin, fs.readFileSync(common, "utf8").trim())),
    ).toBe(fs.realpathSync(adminDirectory(submodule)));
    for (const layout of ["intact", "missing common directory"] as const) {
      if (layout !== "intact") fs.rmSync(common);
      expect(
        refusal(() => cloudBinding(detached, s.home)),
        layout,
      ).toEqual(missingAuthority.error);
      await expectNativeWriteRefusal(s, detached);
    }
  }));

function adminDirectory(linked: string): string {
  const pointer = fs.readFileSync(join(linked, ".git"), "utf8");
  return resolve(linked, pointer.trimEnd().slice("gitdir: ".length));
}

function configureWork(root: string): void {
  fs.mkdirSync(join(root, ".forge"), { recursive: true });
  fs.writeFileSync(join(root, ".forge/config.yaml"), "blocks:\n  work: {}\n");
}

function worktree(s: Box, bare: boolean): string {
  const linked = join(s.dir, "linked");
  const seed = bare ? join(s.dir, "seed") : s.root;
  if (bare) fs.mkdirSync(seed);
  expect(git(seed, "init", "--quiet")).toBe(0);
  expect(git(seed, "commit", "--quiet", "--allow-empty", "-m", "fixture")).toBe(
    0,
  );
  if (bare)
    expect(git(s.root, "clone", "--quiet", "--bare", seed, ".git")).toBe(0);
  const args = bare ? ["--git-dir=.git"] : [];
  expect(
    git(
      s.root,
      ...args,
      "worktree",
      "add",
      "--quiet",
      "--detach",
      linked,
      "HEAD",
    ),
  ).toBe(0);
  configureWork(linked);
  return linked;
}

const missingAuthority = {
  ok: false,
  error: {
    code: "CONTEXT_MISSING",
    message:
      "Cannot verify the checkout that owns this project's shared state.",
  },
};

test("a large common Git config preserves linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    const config = join(s.root, ".git", "config");
    const branches = Array.from(
      { length: 1_600 },
      (_, index) =>
        `[branch "feature-${index}"]\n\tremote = origin\n\tmerge = refs/heads/main\n`,
    );
    fs.appendFileSync(config, `\n${branches.join("")}`);
    expect(fs.statSync(config).size).toBeGreaterThan(96 * 1024);
    expect(cloudBinding(linked, s.home, undefined, s.root)).toEqual({
      kind: "unbound",
    });
  }));

test("a common Git config over 1 MiB refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      "\n# branch metadata\n".repeat(60_000),
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

test("invalid UTF-8 in the common Git config refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      Buffer.from([0x0a, 0x23, 0xff, 0x0a]),
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

for (const style of ["quoted", "unquoted"] as const) {
  test(`a long ${style} worktree setting still refuses linked checkout authority`, () =>
    boxed((s) => {
      const linked = worktree(s, false);
      const path = "a".repeat(64 * 1024);
      const value = style === "quoted" ? `"${path}"` : path;
      fs.appendFileSync(
        join(s.root, ".git", "config"),
        `\n[core]\n\tworktree = ${value}\n`,
      );
      expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
        missingAuthority.error,
      );
    }));
}

test("a malformed worktree setting refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      '\n[core]\n\tworktree = "unfinished\n',
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

test("a long whitespace-prefixed unfinished worktree value refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      `\n[core]\n\tworktree = ${" ".repeat(64 * 1024)}"\n`,
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

test("a long section header with an internal line separator refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      `\n[branch]${" ".repeat(64 * 1024)}x\u2028x\n`,
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

test("a long core setting with an internal line separator refuses linked checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    fs.appendFileSync(
      join(s.root, ".git", "config"),
      `\n[core]\n\tworktree${" ".repeat(64 * 1024)}x\u2028x\n`,
    );
    expect(refusal(() => cloudBinding(linked, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

test("only the Forge accounts Git include preserves checkout authority", () =>
  boxed((s) => {
    const linked = worktree(s, false);
    const admin = join(s.root, ".git");
    const config = join(admin, "config");
    const original = fs.readFileSync(config, "utf8");
    const accounts = "forge/accounts.gitconfig";
    fs.mkdirSync(join(admin, "forge"));
    const include = (path: string) =>
      fs.writeFileSync(
        config,
        original +
          `\n# forge accounts owned include\n[include]\n\tpath = "${path}"\n# end forge accounts owned include\n`,
      );
    include(accounts);
    const identity =
      "[user]\n\tname = Forge Test\n\temail = forge@example.test\n\tuseConfigOnly = true\n";
    fs.writeFileSync(join(admin, accounts), identity);
    for (const checkout of [s.root, linked])
      expect(cloudBinding(checkout, s.home)).toEqual({ kind: "unbound" });
    for (const extra of [
      "[core] worktree = ../../other\n",
      "[core] bare = true\n",
      '[include] path = "other.gitconfig"\n',
    ]) {
      fs.writeFileSync(join(admin, accounts), identity + extra);
      expect(refusal(() => cloudBinding(s.root, s.home))).toEqual(
        missingAuthority.error,
      );
    }
    fs.writeFileSync(join(admin, accounts), identity);
    include("other.gitconfig");
    expect(refusal(() => cloudBinding(s.root, s.home))).toEqual(
      missingAuthority.error,
    );
  }));

async function expectNativeWriteRefusal(
  s: Box,
  root: string,
  inject?: () => void,
) {
  const { LocalState } = (await import(
    built("assembly/state")
  )) as typeof import("../../src/assembly/state.ts");
  const cli = await laneCommands(s.dir, root);
  const acquire = spyOn(LocalState.prototype, "acquire").mockImplementation(
    () => {
      throw new Error("Unexpected local store open");
    },
  );
  try {
    inject?.();
    const before = tree(s.dir);
    expect(
      await cli.call("issue.create", { title: "Must refuse" }),
    ).toMatchObject(missingAuthority);
    expect(acquire.mock.calls).toEqual([]);
    expect(tree(s.dir)).toEqual(before);
  } finally {
    acquire.mockRestore();
    await cli.dispose();
  }
}

test("a cached assembly refuses a repaired worktree until it selects the moved store again", () =>
  boxed(async (s) => {
    const linked = worktree(s, false);
    const cached = await laneCommands(s.dir, linked);
    const moved = join(s.dir, "moved");
    const open = mock(() => Promise.reject(new Error("unexpected store open")));
    const waiting = new SourceState(
      join(s.root, ".forge/state.sqlite"),
      { open },
      undefined,
      () =>
        Promise.resolve().then(() => {
          fs.renameSync(s.root, moved);
          expect(git(moved, "worktree", "repair", linked)).toBe(0);
        }),
      s.root,
      () => refuseUnsupportedProjectWrite(linked, s.home, s.root),
    );
    try {
      await expect(
        waiting.acquire(true).then((owned) => owned.close()),
      ).rejects.toMatchObject({ error: missingAuthority.error });
      expect(fs.existsSync(moved)).toBe(true);
      expect(open).not.toHaveBeenCalled();
      const nested = join(linked, "component");
      fs.mkdirSync(nested);
      expect(
        cloudBinding(nested, s.home, undefined, join(moved, "component")),
      ).toEqual({ kind: "unbound" });
      expect(
        refusal(() =>
          cloudBinding(nested, s.home, undefined, join(moved, "Component")),
        ),
      ).toEqual(missingAuthority.error);
      const before = tree(s.dir);
      expect(
        await cached.call("issue.create", { title: "Stale store" }),
      ).toMatchObject(missingAuthority);
      expect(tree(s.dir)).toEqual(before);
      const fresh = await laneCommands(s.dir, linked);
      try {
        expect(
          await fresh.call("issue.create", { title: "Moved store" }),
        ).toMatchObject({ ok: true });
        expect(fs.existsSync(join(moved, ".forge/state.sqlite"))).toBe(true);
        expect(fs.existsSync(s.root)).toBe(false);
      } finally {
        await fresh.dispose();
      }
    } finally {
      await waiting.close();
      await cached.dispose();
    }
  }));

for (const kind of [
  "foreign checkout",
  "project junction",
  "bare common",
  "inline bare common",
  "inline redirected checkout",
  "broken backlink",
] as const)
  test(`a native write refuses ${kind} without opening a local store`, () =>
    boxed(async (s) => {
      const bare = kind.endsWith("bare common");
      const linked = worktree(s, bare);
      let root = linked;
      if (kind === "foreign checkout" || kind === "project junction") {
        root = join(linked, "component");
        configureWork(root);
        const projected = join(s.root, "component");
        const foreign =
          kind === "foreign checkout" ? projected : join(s.dir, "foreign");
        fs.mkdirSync(foreign);
        expect(git(foreign, "init", "--quiet")).toBe(0);
        fs.mkdirSync(join(foreign, ".forge"));
        fs.writeFileSync(
          join(foreign, ".forge/project.json"),
          JSON.stringify({ schema: 1, id: BOUND.identity }),
        );
        fs.writeFileSync(
          join(foreign, ".forge/cloud.json"),
          JSON.stringify(fx.bindingFor()),
        );
        if (kind === "project junction") fx.directoryLink(foreign, projected);
      }
      const config = join(s.root, ".git/config");
      if (kind === "inline bare common")
        fs.writeFileSync(
          config,
          "[core] bare = true\nrepositoryformatversion = 0\n[forge]\nbare = false\n",
        );
      if (kind === "inline redirected checkout")
        fs.appendFileSync(config, "\n[core] worktree = ../../linked\n");
      if (bare || kind === "inline redirected checkout")
        expect(refusal(() => cloudBinding(s.root, s.home))).toEqual(
          missingAuthority.error,
        );
      await expectNativeWriteRefusal(
        s,
        root,
        kind === "broken backlink"
          ? () =>
              fs.writeFileSync(
                join(adminDirectory(linked), "gitdir"),
                join(linked, ".forge/config.yaml"),
              )
          : undefined,
      );
    }));

test("a native write refuses a case-only mismatch in the canonical backlink", () =>
  boxed(async (s) => {
    const linked = worktree(s, false);
    const native = fs.realpathSync.native;
    const pointer = join(native(linked), ".git");
    const distinct = join(native(s.dir), "Linked", ".git");
    const canonical = spyOn(fs.realpathSync, "native").mockImplementation(
      new Proxy(native, {
        apply(target, receiver, args: Parameters<typeof native>) {
          return String(args[0]) === pointer
            ? distinct
            : Reflect.apply<
                unknown,
                Parameters<typeof native>,
                ReturnType<typeof native>
              >(target, receiver, args);
        },
      }),
    );
    try {
      await expectNativeWriteRefusal(s, linked);
      expect(canonical.mock.calls.some(([path]) => path === pointer)).toBe(
        true,
      );
    } finally {
      canonical.mockRestore();
    }
  }));

const own = (s: Box) => save(s, fx.entry(NOW));
const lapse = (s: Box) =>
  save(s, fx.entry(NOW, { expiresAt: new Date(NOW - fx.DAY).toISOString() }));
const other = (s: Box) => bind(s, { identity: fx.OTHER_PROJECT_ID });
const bad = (text: string) => (s: Box) => fs.writeFileSync(s.binding, text);
const gone = (s: Box) => {
  bind(s);
  fs.rmSync(manifest(s));
};
const broken = async (s: Box) => {
  await own(s);
  fs.writeFileSync(s.credentials, "{");
};
/** A second saved credential for the same project identity, written straight into the file. */
const two = (change: Partial<CredentialEntry>) => async (s: Box) => {
  await own(s);
  const id = "bbbbbbbbbbbbbbbb";
  const file = JSON.parse(fs.readFileSync(s.credentials, "utf8")) as {
    entries: object;
  };
  const second = fx.entry(NOW, {
    id,
    token: fx.tokenFor(id, "P".repeat(43)),
    ...change,
  });
  Object.assign(file.entries, {
    [`${second.origin}|${second.identity}|${second.project}`]: second,
  });
  fs.writeFileSync(s.credentials, JSON.stringify(file));
};
const origins = two({ origin: fx.OTHER_ORIGIN });
const names = two({ project: "other" });
const extra = bad(JSON.stringify({ ...fx.bindingFor(), x: 1 }));
const login = "forge auth login";
const refused: [string, (s: Box) => unknown, string, string?][] = [
  ["another identity", other, "INPUT_CONFLICT"],
  ["no manifest", gone, "CONTEXT_MISSING"],
  ["text that is not JSON", bad("nope"), "INPUT_INVALID"],
  ["an extra key", extra, "INPUT_INVALID"],
  ["a live credential, no binding", own, "INPUT_CONFLICT", login],
  ["an expired credential, no binding", lapse, "INPUT_CONFLICT", login],
  ["credentials for two origins", origins, "INPUT_CONFLICT"],
  ["credentials for two project names", names, "INPUT_CONFLICT"],
  ["an unreadable credential store", broken, "ACCOUNT_INTEGRITY"],
];
const link = (s: Box) => fs.symlinkSync(manifest(s), s.binding);
if (process.platform !== "win32")
  refused.push(["a symlink", link, "INPUT_INVALID"]);
for (const [name, setup, code, hint] of refused)
  test(`${name} is refused, writes nothing and echoes no token`, () =>
    boxed(async (s) => {
      await setup(s);
      const before = tree(s.dir);
      const got = refusal(() => cloudBinding(s.root, s.home));
      expect([name, got?.code]).toEqual([name, code]);
      if (hint !== undefined) expect(got?.message).toContain(hint);
      expect(got?.message).not.toContain(OWN_TOKEN);
      expect(tree(s.dir)).toEqual(before);
    }));

test("the repository gitignore tracks the binding and still ignores other local .forge files", () => {
  const repo = resolve(import.meta.dirname, "../..");
  const ignored = (path: string) =>
    git(repo, "check-ignore", "-q", "--no-index", "--", path);
  expect(ignored(".forge/cloud.json")).toBe(1);
  expect(ignored(".forge/scratch.json")).toBe(0);
  expect(ignored(".forge/state.sqlite")).toBe(0);
});

test("inspecting the credential folder verifies it but never rewrites its permissions", () =>
  boxed((s) => {
    fs.mkdirSync(join(s.home, ".forge", "cloud"), { recursive: true });
    const calls: string[] = [];
    const host = (acl: string) => () => ({
      sid: "S-1",
      owner: () => "S-1",
      read: () => (calls.push("read"), acl),
      protect: () => void calls.push("protect"),
    });
    const bound = cloudBinding(s.root, s.home, host("D:P(A;OICI;FA;;;S-1)"));
    expect(bound).toEqual({ kind: "unbound" });
    const got = refusal(() =>
      cloudBinding(s.root, s.home, host("D:(A;;FA;;;WD)")),
    );
    expect([got?.code, calls]).toEqual(["ACCOUNT_INTEGRITY", ["read", "read"]]);
  }));

type Assembly = Awaited<ReturnType<typeof createAssembly>>;

const aged = (s: Box) => {
  const past = new Date(Date.now() - 10_000);
  for (const file of [s.binding, manifest(s)]) fs.utimesSync(file, past, past);
};

async function bound(s: Box): Promise<Assembly> {
  bind(s);
  aged(s);
  return createAssembly({
    root: s.root,
    deviceRoot: s.deviceRoot,
    providers: { env: { HOME: s.home } },
  });
}

const warm = (assembly: Assembly) =>
  refusal(() =>
    assembly.catalog.admit!("forge/work", "lane.dispatch", undefined, {
      id: "issue-1",
    }),
  );

const bindingReads = async () =>
  spyOn(await import("../../src/assembly/cloud-binding.ts"), "cloudBinding");

test("warm admissions of a bound project read the cloud binding once, not once per call", () =>
  boxed(async (s) => {
    const assembly = await bound(s);
    const reads = await bindingReads();
    try {
      for (let call = 0; call < 5; call++) warm(assembly);
      expect(reads.mock.calls).toHaveLength(1);
    } finally {
      reads.mockRestore();
      await assembly.close();
    }
  }));

test("a same-length edit to the cloud binding is read by the next warm admission", () =>
  boxed(async (s) => {
    const assembly = await bound(s);
    const reads = await bindingReads();
    try {
      warm(assembly);
      const edited = fs
        .readFileSync(s.binding, "utf8")
        .replace(`"project":"${fx.PROJECT}"`, `"project":"prod"`);
      expect(edited.length).toBe(fs.readFileSync(s.binding, "utf8").length);
      fs.writeFileSync(s.binding, edited);
      warm(assembly);
      expect(reads.mock.calls).toHaveLength(2);
      expect(reads.mock.results.at(-1)).toMatchObject({
        type: "return",
        value: { kind: "bound", project: "prod" },
      });
    } finally {
      reads.mockRestore();
      await assembly.close();
    }
  }));

test("a side-effecting operation drops the cached binding, so the next warm admission reads it again", () =>
  boxed(async (s) => {
    const assembly = await bound(s);
    const reads = await bindingReads();
    try {
      warm(assembly);
      warm(assembly);
      expect(reads.mock.calls).toHaveLength(1);
      const write = await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: "forge-2820-write",
        op: "memory.add",
        input: { text: "device note", level: "device", scope: "project" },
        caller: "agent",
        context: {
          actor: { kind: "agent", id: "test" },
          device: { id: assembly.deviceRoot },
        },
      });
      expect(write.ok).toBe(true);
      warm(assembly);
      expect(reads.mock.calls.length).toBeGreaterThan(1);
    } finally {
      reads.mockRestore();
      await assembly.close();
    }
  }));

test("a checkout that gains Git metadata is validated against its new layout on the next read", () =>
  boxed(async (s) => {
    const assembly = await bound(s);
    const reads = await bindingReads();
    try {
      const first = warm(assembly);
      git(s.root, "init", "--quiet");
      const past = new Date(Date.now() - 10_000);
      for (const path of [join(s.root, ".git"), join(s.root, ".git", "config")])
        fs.utimesSync(path, past, past);
      expect(warm(assembly)).toEqual(first);
      expect(reads.mock.calls).toHaveLength(2);
      fs.appendFileSync(
        join(s.root, ".git", "config"),
        "\n[core]\n\tworktree = ../elsewhere\n",
      );
      expect(warm(assembly)).toEqual(missingAuthority.error);
      expect(reads.mock.calls).toHaveLength(3);
    } finally {
      reads.mockRestore();
      await assembly.close();
    }
  }));

test("retargeting the checkout link makes the next read resolve the new checkout", () =>
  boxed(async (s) => {
    bind(s);
    aged(s);
    const other = join(s.dir, "other");
    fs.mkdirSync(join(other, ".forge"), { recursive: true });
    fs.writeFileSync(
      join(other, ".forge", "project.json"),
      JSON.stringify({ schema: 1, id: fx.OTHER_PROJECT_ID }),
    );
    fs.writeFileSync(
      join(other, ".forge", "cloud.json"),
      JSON.stringify(fx.bindingFor({ identity: fx.OTHER_PROJECT_ID })),
    );
    const link = join(s.dir, "link");
    fx.directoryLink(s.root, link);
    const assembly = await createAssembly({
      root: link,
      deviceRoot: s.deviceRoot,
      providers: { env: { HOME: s.home } },
    });
    const reads = await bindingReads();
    try {
      const first = warm(assembly);
      expect(reads.mock.calls).toHaveLength(1);
      if (process.platform === "win32") fs.rmdirSync(link);
      else fs.unlinkSync(link);
      fx.directoryLink(other, link);
      expect(warm(assembly)).toEqual(first);
      expect(reads.mock.calls).toHaveLength(2);
      expect(reads.mock.results.at(-1)).toMatchObject({
        type: "return",
        value: { kind: "bound", identity: fx.OTHER_PROJECT_ID },
      });
    } finally {
      reads.mockRestore();
      await assembly.close();
    }
  }));
