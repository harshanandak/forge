import { expect, mock, test } from "bun:test";
import { ok } from "node:assert/strict";
import { LIMITS } from "../../src/contract/mcp.ts";
import { HubConfigError } from "../../src/contract/runtime.ts";
import { mainWithServices, type MainServices } from "../../src/main.ts";
import { FakeChatPort } from "../fakes/fake-chat.ts";
import { mainFixture, stdinFixture, timeout } from "./main-fixture.ts";

function adminFixture(overrides: Partial<MainServices> = {}) {
  const f = mainFixture(overrides);
  const createHubCore = mock<
    Awaited<ReturnType<MainServices["loadCore"]>>["createHubCore"]
  >(() => f.core);
  const openHubDb = mock(() => f.db);
  const nullTracker = { issue: () => Promise.resolve(undefined) };
  f.services.loadCore = () =>
    Promise.resolve({ createHubCore, openHubDb, nullTracker });
  return { ...f, createHubCore, openHubDb };
}

for (const argv of [
  ["token", "create", "--person", "per_fixture"],
  ["host", "revoke", "--host", "hst_fixture"],
  ["inbox", "--project", "P1"],
  ["send", "--project", "P1"],
]) {
  test(
    "MN6 dispatches " + argv.join(" ") + " without starting the service",
    async () => {
      const runAdminCommand = mock<MainServices["runAdminCommand"]>(() =>
        Promise.resolve(17),
      );
      const f = adminFixture({ runAdminCommand });
      expect(await f.run(argv)).toBe(17);
      expect(runAdminCommand).toHaveBeenCalledTimes(1);
      const call = runAdminCommand.mock.calls[0];
      ok(call);
      const [actualArgv, { readStdin, ...adminDeps }] = call;
      expect(actualArgv).toEqual(argv);
      expect(typeof readStdin).toBe("function");
      expect(adminDeps).toEqual({
        config: f.config,
        core: f.core,
        protectPath: f.services.protectPath,
      });
      expect(f.openHubDb).toHaveBeenCalledTimes(1);
      expect(f.createHubCore).toHaveBeenCalledTimes(1);
      const deps = f.createHubCore.mock.calls[0]?.[0];
      expect(deps).not.toHaveProperty("chat");
      expect(deps?.doorbell.configured("per_fixture", "P1")).toBe(false);
      expect(f.calls).toEqual(["loadConfig", "core.close", "db.close"]);
    },
    timeout,
  );
}

test.each(["token", "host", "inbox", "send"])(
  "%s validates config before accessing the store",
  async (command) => {
    const runAdminCommand = mock(() => Promise.resolve(17));
    const f = adminFixture({ runAdminCommand });
    const loadCore = mock(f.services.loadCore);
    const loadConfig = mock(f.services.loadConfig);
    const services = { ...f.services, loadCore, loadConfig };
    const env = { FORGE_HUB_CONFIG: "ambient.json" };
    const run = (...flags: string[]) =>
      mainWithServices([command, ...flags], env, services);
    const invalid = [
      ["--config"],
      ["--config", ""],
      ["--config="],
      ["--config", "--unknown"],
      ["--config", "a.json", "--config", "b.json"],
      ["--config", "a.json", "--config=b.json"],
      ["--config=a.json", "--config", "b.json"],
      ["--config=a.json", "--config=b.json"],
    ];
    for (const flags of invalid) expect(await run(...flags)).toBe(2);
    expect(f.stdout).toEqual([]);
    expect(f.stderr).toEqual(invalid.map(() => "usage: forge-hub <command>\n"));
    for (const call of [
      loadConfig,
      loadCore,
      f.openHubDb,
      f.createHubCore,
      runAdminCommand,
    ])
      expect(call).not.toHaveBeenCalled();
    expect(await run("--config", "-")).toBe(17);
    expect(await run("--config=-")).toBe(17);
    expect(loadConfig.mock.calls).toEqual([["-"], ["-"]]);
  },
  timeout,
);

for (const command of ["init", "doctor"]) {
  test(
    "MN14 dispatches " + command + " with only setup dependencies",
    async () => {
      const runSetupCommand = mock<MainServices["runSetupCommand"]>(() =>
        Promise.resolve(19),
      );
      const f = mainFixture({ runSetupCommand });
      const argv = [command, "--config", "fixture.json"];
      expect(await f.run(argv)).toBe(19);
      expect(runSetupCommand).toHaveBeenCalledTimes(1);
      const call = runSetupCommand.mock.calls[0];
      ok(call);
      const [actualArgv, { loadConfig, ...setupDeps }] = call;
      expect(actualArgv).toEqual(argv);
      expect(setupDeps).toEqual({
        inspectStorage: f.services.inspectStorage,
        protectPath: f.services.protectPath,
      });
      expect(f.calls).toEqual([]);
      expect(loadConfig("fixture.json")).toBe(f.config);
      expect(f.calls).toEqual(["loadConfig"]);
    },
    timeout,
  );
}

const t3 = {
  urlEnv: "FORGE_T3_FIXTURE_URL",
  tokenEnv: "FORGE_T3_FIXTURE_TOKEN",
} as const;
const t3Url = "ws://127.0.0.1:3776";
const t3Token = "fixture-private-credential";

const invalidT3: { field: string; env: Record<string, string> }[] = [
  { field: "urlEnv", env: { [t3.tokenEnv]: t3Token } },
  {
    field: "urlEnv",
    env: { [t3.urlEnv]: "ws://fixture.invalid", [t3.tokenEnv]: t3Token },
  },
  { field: "tokenEnv", env: { [t3.urlEnv]: t3Url } },
  {
    field: "tokenEnv",
    env: { [t3.urlEnv]: t3Url, [t3.tokenEnv]: t3Token + "\ninvalid" },
  },
];
test.each(invalidT3)(
  "serve refuses invalid configured T3 values at $field before starting Slack",
  async ({ field, env }) => {
    const createChatPort = mock(() => Promise.resolve(new FakeChatPort("T1")));
    const f = adminFixture({ createChatPort });
    f.services.loadConfig = () => ({
      ...f.config,
      t3,
      doorbells: [],
      mcp: { enabled: false },
      hooks: { enabled: false },
    });
    expect(await f.run(["serve"], env)).toBe(1);
    expect(f.stderr).toEqual([
      "invalid T3 reader configuration at /t3/" + field + "\n",
    ]);
    expect(f.createHubCore).not.toHaveBeenCalled();
    expect(createChatPort).not.toHaveBeenCalled();
  },
  timeout,
);

const privateDetail = "fixture-private-detail";

test(
  "serve identifies the refused member name field without echoing config data",
  async () => {
    const f = mainFixture({
      loadConfig() {
        throw new HubConfigError("/people/1/displayName", privateDetail);
      },
    });
    expect(await f.run(["serve"])).toBe(1);
    expect(f.stderr).toEqual([
      "could not load hub configuration at /people/1/displayName\n",
    ]);
  },
  timeout,
);

function refuseFixture(): never {
  throw new Error(privateDetail);
}

for (const [kind, stderr, fixture] of [
  [
    "configuration",
    "could not load hub configuration\n",
    () => mainFixture({ loadConfig: refuseFixture }),
  ],
  [
    "database",
    "could not access the hub database\n",
    () => {
      const f = adminFixture();
      f.openHubDb.mockImplementation(refuseFixture);
      return f;
    },
  ],
  [
    "stdin",
    "could not read stdin\n",
    () =>
      adminFixture({
        stdin: () =>
          new ReadableStream({
            pull(controller) {
              controller.error(new Error(privateDetail));
            },
          }),
        runAdminCommand: async (_, deps) => {
          await deps.readStdin();
          return 0;
        },
      }),
  ],
  ...["not_built", "invalid_invocation", privateDetail].map(
    (reason) =>
      [
        "admin command throwing " + reason,
        "hub command failed\n",
        () =>
          adminFixture({
            runAdminCommand: () => Promise.reject(new Error(reason)),
          }),
      ] as const,
  ),
] as const) {
  test(
    "reports a sanitized failure for " + kind,
    async () => {
      const f = fixture();
      const code = await f.run(["send", "--config", "fixture.json"]);
      expect(f.stderr).toEqual([stderr]);
      expect(code).toBe(1);
      expect(f.stdout).toEqual([]);
    },
    timeout,
  );
}

test(
  "NB2 rejects the first byte over the cap, releases the reader and does not echo input",
  async () => {
    const prefix = new TextEncoder().encode("é".repeat(LIMITS.bodyBytes / 2));
    const source = stdinFixture([prefix, Uint8Array.of(42), Uint8Array.of(43)]);
    const f = adminFixture({
      stdin: () => source.stream,
      runAdminCommand: async (_, deps) => {
        await deps.readStdin();
        return 0;
      },
    });
    expect(await f.run(["send"])).toBe(1);
    expect(f.stdout).toEqual([]);
    expect(f.stderr).toEqual(["stdin exceeds 1048576 bytes\n"]);
    expect(source.pulls()).toBe(2);
    expect(source.cancels()).toBe(1);
    expect(source.stream.locked).toBe(false);
    expect(f.calls).toEqual(["loadConfig", "core.close", "db.close"]);
  },
  timeout,
);

for (const body of [" café\n東京\n", "é".repeat(LIMITS.bodyBytes / 2)]) {
  test(
    "NB2 returns unchanged UTF-8 " +
      (body.startsWith(" ") ? "below" : "at") +
      " the cap",
    async () => {
      const bytes = new TextEncoder().encode(body);
      const split = body.startsWith(" ") ? 5 : 1;
      const source = stdinFixture([
        bytes.subarray(0, split),
        bytes.subarray(split),
      ]);
      const read: string[] = [];
      const f = adminFixture({
        stdin: () => source.stream,
        runAdminCommand: async (_, deps) => {
          read.push(await deps.readStdin());
          return 0;
        },
      });
      expect(await f.run(["send"])).toBe(0);
      expect(read).toEqual([body]);
      expect(source.cancels()).toBe(0);
      expect(source.stream.locked).toBe(false);
    },
    timeout,
  );
}
