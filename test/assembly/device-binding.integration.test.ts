import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateLocation } from "../../src/adapters/fs/private-location.ts";
import { refuseUnsupportedProjectWrite } from "../../src/assembly/cloud-authority.ts";
import { cloudBinding } from "../../src/assembly/cloud-binding.ts";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import {
  bindingFor as agreedBinding,
  isDeviceOrigin,
  moveBinding,
  readBinding,
  writeBinding,
  type CloudBinding,
} from "../../src/assembly/cloud-profile.ts";
import { runCli } from "../../src/surface/cli.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  bindingFor,
  ORIGIN,
  OTHER_ORIGIN,
  OTHER_PROJECT_ID,
  PROJECT,
  PROJECT_ID,
  readEmptyProject,
} from "./cloud-fixture.ts";

setDefaultTimeout(60_000);

const LAN = "http://192.168.1.10:8787";
const TAILNET = "http://servebox.tailnet.ts.net:8787";
const TOKEN = `fct_0123456789abcdef.${"S".repeat(43)}`;
const opened: string[] = [];
afterEach(() => {
  for (const dir of opened.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const text = (binding: CloudBinding) => `${JSON.stringify(binding, null, 2)}\n`;

function device(committed?: CloudBinding) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-device-")));
  opened.push(dir);
  const root = join(dir, "clone");
  const home = join(dir, "home");
  const env = {
    PATH: process.env.PATH ?? process.env.Path ?? "",
    PATHEXT: process.env.PATHEXT ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    HOME: home,
    USERPROFILE: home,
    FORGE_DEVICE_ROOT: join(dir, "device"),
    FORGE_DEVICE_ID: "dev-1",
    FORGE_DAEMON: "0",
    FORGE_NO_BROWSER: "1",
    FORGE_SESSION: "device-binding-test",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  const at = (name: string) => join(root, ".forge", name);
  writeFileSync(at("config.yaml"), "blocks:\n  work: {}\n");
  writeFileSync(
    at("project.json"),
    JSON.stringify({ schema: 1, id: PROJECT_ID }),
  );
  if (committed !== undefined) writeFileSync(at("cloud.json"), text(committed));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
  git("init", "--quiet");
  git("add", "-A");
  git(
    ...["-c", "user.name=T", "-c", "user.email=t@example.invalid"],
    ...["commit", "--quiet", "-m", "fixture"],
  );
  const lines: string[] = [];
  const location = privateLocation(env, home);
  const service = (from = root) =>
    createCloudLogin({
      fetch: readEmptyProject,
      root: from,
      home,
      deviceRoot: env.FORGE_DEVICE_ROOT,
      env,
      signal: new AbortController().signal,
      readStdin: () => Promise.resolve(TOKEN),
      healthCheck: () => Promise.resolve(true),
      progress: (line) => lines.push(line),
      handles: { kind: "unavailable", reason: "none", remedy: "none" },
    });
  return {
    dir,
    root,
    location,
    at,
    git,
    lines,
    service,
    connect: (url: string) =>
      service().remoteConnect({ url, project: PROJECT, tokenStdin: true }),
    bound: (from = root) => cloudBinding(from, location),
    write: async () => {
      const { createAssembly, localContext } = (await import(
        new URL("../../dist/src/assembly/index.js", import.meta.url).href
      )) as typeof import("../../src/assembly/index.ts");
      const assembly = await createAssembly({
        root,
        deviceRoot: env.FORGE_DEVICE_ROOT,
        providers: { env },
      });
      try {
        const actor = { kind: "agent" as const, id: "tester" };
        const reply = await runCli(
          assembly.catalog,
          ["issue", "create", "--title", "Kept", "--kind", "task"],
          { caller: "agent", context: localContext(assembly, actor, "s1") },
        );
        return JSON.parse(reply.stdout) as {
          ok: boolean;
          error?: { code: string; message: string };
        };
      } finally {
        await assembly.close();
      }
    },
  };
}

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  throw new Error("expected a refusal");
}
const later = async (run: () => Promise<unknown>) =>
  run().then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) =>
      refusal(() => {
        throw error;
      }),
  );

test("only a public HTTPS origin is an address every device can share", () => {
  for (const origin of [
    LAN,
    TAILNET,
    "https://servebox.tailnet.ts.net",
    "http://127.0.0.1:18787",
    "http://localhost:8787",
    "http://[::1]:8787",
    "http://100.64.1.2:8787",
    "https://10.0.0.4",
    "https://unit-test.trycloudflare.com",
  ])
    expect([origin, isDeviceOrigin(origin)]).toEqual([origin, true]);
  for (const origin of [ORIGIN, "https://forge.example.workers.dev"])
    expect([origin, isDeviceOrigin(origin)]).toEqual([origin, false]);
});

test("a checkout that was never connected still writes its local store", async () => {
  const d = device();
  expect((await d.write()).ok).toBe(true);
  expect(existsSync(d.at("state.sqlite"))).toBe(true);
});

test("connecting to a device address leaves the shared binding unwritten and git status clean", async () => {
  const d = device();
  const result = await d.connect(LAN);
  expect(result.guidance).toBeUndefined();
  expect(readFileSync(d.at("local.json"), "utf8")).toBe(
    text(bindingFor({ origin: LAN })),
  );
  expect(existsSync(d.at("cloud.json"))).toBe(false);
  expect(d.git("status", "--porcelain")).toBe("");
  expect(d.bound()).toMatchObject({ kind: "bound", origin: LAN });
});

test("a public server still goes into the shared binding", async () => {
  const d = device();
  await d.connect(ORIGIN);
  expect(readFileSync(d.at("cloud.json"), "utf8")).toBe(text(bindingFor()));
  expect(existsSync(d.at("local.json"))).toBe(false);
});

test("an address file Git already tracks is reported with the command that untracks it", async () => {
  const d = device();
  writeFileSync(d.at("local.json"), text(bindingFor({ origin: LAN })));
  d.git("add", "-f", ".forge/local.json");
  expect((await d.connect(LAN)).guidance).toContain(
    "git rm --cached --ignore-unmatch .forge/local.json",
  );
});

test("a clone that carries another device's address keeps working and connects to its own", async () => {
  const theirs = bindingFor({ origin: "http://127.0.0.1:18787" });
  const d = device(theirs);
  expect(d.bound()).toMatchObject({ kind: "bound", origin: theirs.origin });
  const result = await d.connect(TAILNET);
  expect(result.guidance).toContain("git rm .forge/cloud.json");
  expect(readFileSync(d.at("cloud.json"), "utf8")).toBe(text(theirs));
  expect(d.git("status", "--porcelain")).toBe("");
  expect(d.bound()).toMatchObject({ kind: "bound", origin: TAILNET });
  await d.service().remoteDisconnect({});
  expect(existsSync(d.at("local.json"))).toBe(false);
  expect(readFileSync(d.at("cloud.json"), "utf8")).toBe(text(theirs));
  expect(d.lines.join("\n")).toContain("does not use the local store");
});

test("a carried address still fixes the project name", async () => {
  const d = device(bindingFor({ origin: LAN, project: "another" }));
  expect((await later(() => d.connect(TAILNET))).code).toBe("INPUT_CONFLICT");
  expect(existsSync(d.at("local.json"))).toBe(false);
});

test("connecting never replaces a public server in the shared binding, nor a carried address with a public one", async () => {
  for (const [committed, url] of [
    [bindingFor(), LAN],
    [bindingFor(), OTHER_ORIGIN],
    [bindingFor({ origin: LAN }), ORIGIN],
  ] as const) {
    const d = device(committed);
    expect((await later(() => d.connect(url))).code).toBe("INPUT_CONFLICT");
    expect(existsSync(d.at("local.json"))).toBe(false);
    expect(d.git("status", "--porcelain")).toBe("");
  }
});

test("a public shared server and another device address are refused until this device disconnects", async () => {
  const d = device();
  await d.connect(LAN);
  writeFileSync(d.at("cloud.json"), text(bindingFor()));
  const refused = refusal(() => d.bound());
  expect(refused.code).toBe("INPUT_CONFLICT");
  expect(refused.message).toContain(ORIGIN);
  expect(refused.message).toContain(LAN);
  expect(refused.repair).toContain("forge remote disconnect");
  expect((await later(() => d.connect(LAN))).code).toBe("INPUT_CONFLICT");
  await d.service().remoteDisconnect({});
  expect(existsSync(d.at("local.json"))).toBe(false);
  expect(readFileSync(d.at("cloud.json"), "utf8")).toBe(text(bindingFor()));
  expect(d.bound()).toMatchObject({ kind: "bound", origin: ORIGIN });
  expect(agreedBinding(d.root, ORIGIN)).toEqual(bindingFor());
});

const damage: Record<string, (d: ReturnType<typeof device>) => void> = {
  missing: (d) => rmSync(d.at("local.json")),
  malformed: (d) => writeFileSync(d.at("local.json"), "{"),
  "not a plain file": (d) => {
    rmSync(d.at("local.json"));
    mkdirSync(d.at("local.json"));
  },
  "extended with an unknown field": (d) =>
    writeFileSync(
      d.at("local.json"),
      JSON.stringify({ ...bindingFor({ origin: LAN }), note: "x" }),
    ),
  "of another project": (d) =>
    writeFileSync(
      d.at("local.json"),
      text(bindingFor({ origin: LAN, identity: OTHER_PROJECT_ID })),
    ),
  "left without the project identity": (d) => rmSync(d.at("project.json")),
  "contradicted by the shared binding": (d) =>
    writeFileSync(d.at("cloud.json"), text(bindingFor())),
};
for (const [name, harm] of Object.entries(damage))
  test(`a connected checkout never writes its local store when its address file is ${name}`, async () => {
    const d = device();
    await d.connect(LAN);
    harm(d);
    const refused = refusal(() =>
      refuseUnsupportedProjectWrite(d.root, d.location),
    );
    expect(refused.message).toContain(".forge/local.json");
    const written = await d.write();
    expect(written.ok).toBe(false);
    expect(written.error?.message).toContain(".forge/local.json");
    expect(existsSync(d.at("state.sqlite"))).toBe(false);
  });

test("a checkout whose address file is missing is told to connect again", async () => {
  const d = device();
  await d.connect(LAN);
  rmSync(d.at("local.json"));
  expect(refusal(() => d.bound()).message).toContain(
    "run forge remote connect again",
  );
  await d.connect(LAN);
  expect(d.bound()).toMatchObject({ kind: "bound", origin: LAN });
});

for (const origin of [ORIGIN, LAN])
  test(`a fresh clone of a project shared at ${origin} says how to connect and writes nothing locally`, async () => {
    const d = device(bindingFor({ origin }));
    const written = await d.write();
    expect(written.error?.code).toBe("AUTH_REQUIRED");
    expect(written.error?.message).toContain("forge remote connect");
    expect(existsSync(d.at("state.sqlite"))).toBe(false);
  });

test("a linked worktree shares its main checkout's address and disconnects it", async () => {
  const d = device(bindingFor({ origin: "http://127.0.0.1:18787" }));
  const linked = join(d.dir, "linked");
  d.git("worktree", "add", "--quiet", "--detach", linked);
  await d.connect(LAN);
  expect(d.bound(linked)).toMatchObject({ kind: "bound", origin: LAN });
  expect(await d.service(linked).remoteStatus({})).toMatchObject({
    status: "configured",
    origin: LAN,
  });
  writeFileSync(join(linked, ".forge/cloud.json"), text(bindingFor()));
  expect(refusal(() => d.bound(linked)).code).toBe("INPUT_CONFLICT");
  expect(await d.service(linked).logout({})).toMatchObject({
    status: "logged-out",
    origin: LAN,
  });
  expect(d.lines.join("\n")).toContain("still names a server");
  expect(existsSync(d.at("local.json"))).toBe(false);
});

test("a moved project drops the file that named its earlier server", () => {
  const d = device(bindingFor());
  const local = bindingFor({ origin: LAN });
  expect(moveBinding(d.root, local)).toBe("created");
  expect(existsSync(d.at("cloud.json"))).toBe(false);
  expect(readBinding(d.root)).toEqual(local);
  const shared = bindingFor({ origin: OTHER_ORIGIN });
  expect(moveBinding(d.root, shared)).toBe("created");
  expect(existsSync(d.at("local.json"))).toBe(false);
  expect(readBinding(d.root)).toEqual(shared);
});

test("a login to a tailnet HTTPS server binds this device only", () => {
  const d = device();
  writeBinding(d.root, bindingFor({ origin: "https://box.tailnet.ts.net" }));
  expect(existsSync(d.at("cloud.json"))).toBe(false);
  expect(readBinding(d.root)?.origin).toBe("https://box.tailnet.ts.net");
});
