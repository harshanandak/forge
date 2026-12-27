import {
  unattendedEnv,
  writeOwnerPolicy,
} from "../../fixtures/owner-approval.mjs";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createAssembly,
  localContext,
  Runtime,
  Catalog,
  TrustStore,
  captureBlock,
  nodeFileCapture,
} from "@southbrick/forge/runtime";
import { StateOwner } from "@southbrick/forge/state";
import { sqliteStore } from "@southbrick/forge/adapters/sqlite";
const packageUrl = import.meta.resolve("@southbrick/forge/package.json");
const { LocalState } = await import(
  new URL("dist/src/assembly/state.js", packageUrl)
);
const { createStateClient } = await import(
  new URL("dist/src/assembly/state-client.js", packageUrl)
);
async function normalization() {
  const opened = await sqliteStore.open({
    path: join(work, "normalization.sqlite"),
    readOnly: false,
  });
  assert.ok(opened.ok);
  try {
    const owner = new StateOwner(opened.handle.value, { now: () => 1000 });
    owner.initialize();
    const client = createStateClient({
      owner,
      namespace: "example.org/normalization",
      context: {
        variant: "project",
        actor: { kind: "agent", id: "normalization" },
        project: { id: work },
      },
      write: true,
      requestId: "normalization",
    });
    // Exercise this public assembly seam without the runtime's independent snapshot layer.
    const value = runInNewContext("({version: '1.0.0'})");
    const written = client.put("record", value, { expectRevision: 0 });
    assert.equal(written.revision, 1);
    assert.equal(
      owner.get("example.org/normalization", "record").value.version,
      "1.0.0",
    );
    console.log(
      "PASS normalization: cross-realm JSON reaches durable state through the state client",
    );
  } finally {
    await opened.handle.close();
  }
}
const bin = fileURLToPath(new URL("dist/bin/forge.js", packageUrl));
const mode = process.argv[2] ?? "all";
const work = mkdtempSync(join(process.cwd(), "review-two-"));
if (process.platform === "win32") {
  const { windowsPrivateFiles } = await import(
    new URL("dist/src/adapters/process/windows-acl.js", packageUrl)
  );
  const native = windowsPrivateFiles();
  native.protect(work, `D:P(A;OICI;FA;;;${native.sid})`);
}
let cliCalls = 0;
let cliTime = 0;
function spawnCli(args, options) {
  const started = performance.now();
  try {
    return spawnSync(process.execPath, [bin, ...args], options);
  } finally {
    cliCalls++;
    cliTime += performance.now() - started;
  }
}
function phase(name) {
  const started = performance.now();
  const calls = cliCalls;
  const time = cliTime;
  return () =>
    console.log(
      `Second review ${name}: ${Math.round(performance.now() - started)} ms; ${cliCalls - calls} CLI calls, ${Math.round(cliTime - time)} ms in CLI`,
    );
}
const cli = (root, args, ...rest) => {
  if (["admit", "grant"].includes(args[1]))
    writeOwnerPolicy(join(root, "device"));
  return cliRaw(root, args, ...rest);
};
function cliRaw(root, args, expected = 0) {
  const result = spawnCli(args, {
    cwd: root,
    env: unattendedEnv({
      ...process.env,
      FORGE_DEVICE_ROOT: join(root, "device"),
    }),
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    expected,
    `${args.join(" ")}: ${result.stdout}\n${result.stderr}`,
  );
  return JSON.parse(result.stdout);
}
function block(path, noun) {
  mkdirSync(path, { recursive: true });
  const manifest = {
    schemaVersion: "forge.block/1",
    id: `example.org/${noun}`,
    version: "1.0.0",
    authorAbi: "forge.author/v1",
    profile: "trusted-action-sync/v1",
    entry: "index.cjs",
    docs: "docs.json",
    operations: {
      [`${noun}.echo`]: {
        input: "input.json",
        output: "output.json",
        args: ["value"],
        context: "stateless",
        timeoutMs: 15000,
        effects: [],
        idempotent: true,
        callers: ["human", "agent"],
        stability: "stable",
      },
    },
  };
  writeFileSync(join(path, "forge.block.json"), JSON.stringify(manifest));
  for (const name of ["input", "output"])
    writeFileSync(join(path, `${name}.json`), '{"type":"object"}');
  writeFileSync(
    join(path, "docs.json"),
    JSON.stringify({
      operations: { [`${noun}.echo`]: { title: "Echo", summary: "Echo." } },
    }),
  );
  writeFileSync(
    join(path, "index.cjs"),
    `module.exports = { '${noun}.echo': ({input}) => input };`,
  );
  return manifest;
}
const trackerOperations = (noun, operation) =>
  Object.fromEntries(
    [
      ["create", "project", undefined, "write", false],
      ["show", "project", undefined, "read", true],
      ["list", "project", undefined, "read", true],
      ["update", "leased", "held", "write", false],
      ["comment", "project", undefined, "write", false],
      ["claim", "leased", "acquire", "write", false],
      ["renew", "leased", "held", "write", false],
      ["release", "leased", "held", "write", false],
      ["close", "leased", "held", "write", false],
    ].map(([verb, context, leaseMode, access, idempotent]) => [
      `${noun}.${verb}`,
      {
        ...operation,
        args: undefined,
        context,
        leaseMode,
        effects: access === "write" ? [`${noun}:write`] : [],
        idempotent,
      },
    ]),
  );
const rewrite = (path, file, value) =>
  writeFileSync(join(path, file), JSON.stringify(value));
const cases = [
  ["missing-source", (path) => rmSync(path, { recursive: true, force: true })],
  [
    "unreadable-manifest",
    (path) => {
      rmSync(join(path, "forge.block.json"));
      mkdirSync(join(path, "forge.block.json"));
    },
  ],
  [
    "invalid-manifest-json",
    (path) => writeFileSync(join(path, "forge.block.json"), "{"),
  ],
  [
    "manifest-schema",
    (path, manifest) =>
      rewrite(path, "forge.block.json", { ...manifest, version: 123 }),
  ],
  ["invalid-docs-json", (path) => writeFileSync(join(path, "docs.json"), "{")],
  [
    "invalid-docs",
    (path) => rewrite(path, "docs.json", { operations: "invalid" }),
  ],
  [
    "missing-docs-operation",
    (path) => rewrite(path, "docs.json", { operations: {} }),
  ],
  [
    "config-schema-mismatch",
    (path, manifest) => {
      rewrite(path, "forge.block.json", {
        ...manifest,
        configSchema: "config.json",
      });
      rewrite(path, "config.json", {
        type: "object",
        required: ["enabled"],
        properties: { enabled: { type: "boolean" } },
      });
    },
  ],
  ["capture-error", (path) => rmSync(join(path, "index.cjs"))],
];
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function lifetime() {
  const marker = join(work, "existing.sqlite");
  writeFileSync(marker, "marker");
  function provider(gate) {
    const opened = [],
      entered = deferred();
    const port = {
      async open(options) {
        const record = { readOnly: options.readOnly, closed: 0 };
        opened.push(record);
        entered.resolve();
        if (gate) await gate.promise;
        const result = await sqliteStore.open({
          path: ":memory:",
          readOnly: false,
        });
        assert.ok(result.ok);
        new StateOwner(result.handle.value, { now: () => 1000 }).initialize();
        return {
          ok: true,
          handle: {
            ownership: "owned",
            value: result.handle.value,
            async close() {
              record.closed++;
              await result.handle.close();
            },
          },
        };
      },
    };
    return { opened, entered, port };
  }
  const gate = deferred(),
    fake = provider(gate),
    state = new LocalState(marker, fake.port);
  const left = state.acquire(true),
    right = state.acquire(true);
  await fake.entered.promise;
  const opensBeforeRelease = fake.opened.length;
  gate.resolve();
  const handles = await Promise.all([left, right]);
  try {
    assert.equal(
      opensBeforeRelease,
      1,
      "concurrent first opens must be serialized",
    );
    assert.equal(
      fake.opened.length,
      1,
      "two callers share one open connection",
    );
    assert.equal(handles[0].value, handles[1].value);
    await handles[0].close();
    assert.equal(
      fake.opened[0].closed,
      0,
      "first invocation cannot close the second invocation's connection",
    );
    assert.equal(
      handles[1].value.get("example.org/lifetime", "none"),
      undefined,
    );
    const closing = state.close();
    assert.equal(
      handles[1].value.get("example.org/lifetime", "none"),
      undefined,
      "shutdown waits for active invocation",
    );
    await handles[1].close();
    await closing;
    assert.equal(
      fake.opened[0].closed,
      1,
      "shared connection closes exactly once",
    );
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
    await state.close();
  }
  const modes = provider(),
    changing = new LocalState(marker, modes.port);
  const reader = await changing.acquire(false);
  const writer = await changing.acquire(true);
  try {
    assert.equal(
      modes.opened[0].closed,
      0,
      "promotion cannot close an active reader",
    );
    assert.equal(reader.value.get("example.org/lifetime", "none"), undefined);
    await writer.close();
    assert.equal(
      reader.value.get("example.org/lifetime", "none"),
      undefined,
      "reader survives writer release",
    );
    assert.equal(modes.opened[1].closed, 1);
  } finally {
    await reader.close();
    await writer.close();
    await changing.close();
  }
  assert.deepEqual(
    modes.opened.map((record) => record.closed),
    [1, 1],
  );
  console.log(
    "PASS lifetime: queued first opens, leased clients, mode promotion and shutdown barriers",
  );
}
async function directories() {
  for (const scenario of mode === "directory-retry"
    ? [0, 1, 2]
    : ["created", "raced", 0, 1, 2]) {
    const root = join(work, `directories-${scenario}`);
    const a = join(root, "a"),
      b = join(a, "b"),
      c = join(b, "c");
    const prefix = [];
    for (let path = root; dirname(path) !== path; path = dirname(path))
      prefix.unshift(path);
    const known = new Set([...prefix, dirname(prefix[0])]),
      descriptors = new Map(),
      events = [];
    let next = 0,
      failed = false,
      retrying = false,
      opened = false;
    const fs = {
      platform: "linux",
      statSync(path) {
        if (!known.has(path))
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { isDirectory: () => true };
      },
      mkdirSync(path, options) {
        assert.equal(options.mode, 0o700, "each new directory must be private");
        known.add(path);
        events.push(["mkdir", path]);
        if (scenario === "raced")
          throw Object.assign(new Error("created concurrently"), {
            code: "EEXIST",
          });
      },
      openSync(path, flags) {
        assert.equal(flags, "r");
        const fd = ++next;
        descriptors.set(fd, path);
        return fd;
      },
      fsyncSync(fd) {
        assert.ok(descriptors.has(fd));
        events.push(["fsync", descriptors.get(fd)]);
        if (
          typeof scenario === "number" &&
          descriptors.get(fd) === [root, a, b][scenario] &&
          !failed
        ) {
          failed = true;
          throw new Error("directory sync failed");
        }
      },
      closeSync(fd) {
        assert.ok(
          descriptors.delete(fd),
          "directory descriptors close exactly once",
        );
      },
    };
    const state = new LocalState(
      join(c, "state.sqlite"),
      {
        async open() {
          if (retrying)
            assert.ok(
              events.some(
                ([kind, path]) =>
                  kind === "fsync" && path === [root, a, b][scenario],
              ),
              "retry must re-sync the failed parent before opening storage",
            );
          opened = true;
          events.push(["store-open"]);
          return sqliteStore.open({ path: ":memory:", readOnly: false });
        },
      },
      fs,
    );
    try {
      if (typeof scenario === "number") {
        await assert.rejects(state.acquire(true), /directory sync failed/);
        assert.equal(
          opened,
          false,
          "a directory sync failure must prevent the first write",
        );
        assert.equal(descriptors.size, 0);
        retrying = true;
        events.length = 0;
      }
      const before = new Set(known);
      {
        const lease = await state.acquire(true);
        try {
          const record = lease.value.put(
            "example.org/directory",
            "first",
            { value: 1 },
            { kind: "human", id: "test" },
            { expectRevision: 0 },
          );
          assert.equal(record.revision, 1);
          events.push(["acknowledged"]);
          assert.deepEqual(
            events,
            [
              ...[...prefix, a, b, c].flatMap((path) => [
                ...(before.has(path) ? [] : [["mkdir", path]]),
                ["fsync", dirname(path)],
              ]),
              ["store-open"],
              ["acknowledged"],
            ],
            "each parent must be synced in order before acknowledging the first write",
          );
        } finally {
          await lease.close();
        }
      }
      assert.equal(descriptors.size, 0);
    } finally {
      await state.close();
    }
  }
  console.log(
    "PASS directories: every parent synced before acknowledgement, including retries after sync failure",
  );
}
async function declaredDeadline() {
  const directory = join(work, "deadline");
  const manifest = block(directory, "clock");
  writeFileSync(join(directory, "block.json"), JSON.stringify(manifest));
  const captured = captureBlock(directory, nodeFileCapture);
  const catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { clock: { source: { path: "./clock" } } },
    },
    new Map([["clock", captured]]),
  );
  const trustRecords = new Map();
  const trust = new TrustStore(trustRecords);
  trustRecords.set(captured.digest, { admitted: true, effects: [] });
  let now = 0;
  const runtime = new Runtime(catalog, trust, {
    clock: { now: () => now },
    services: () => {
      now += 2000;
      return Promise.resolve({ ownership: "borrowed", value: {} });
    },
    isolation: {
      open: () =>
        Promise.resolve({
          ok: true,
          handle: {
            ownership: "owned",
            close: () => Promise.resolve(),
            value: {
              run(options) {
                assert.equal(
                  options.timeoutMs,
                  15000,
                  "declared budget must survive a write taking more than one second",
                );
                now += 2000;
                return options.encode({ value: "written" });
              },
            },
          },
        }),
    },
  });
  const request = {
    schemaVersion: "forge.invocation/1",
    requestId: "deadline",
    op: "clock.echo",
    caller: "agent",
    context: {},
    input: { value: "ok" },
  };
  assert.equal(
    (await runtime.invoke(request)).ok,
    true,
    "declared durable budget must complete",
  );
  console.log("PASS declared deadlines with injected clock");
}
try {
  if (["all", "normalization"].includes(mode)) await normalization();
  if (["all", "deadline"].includes(mode)) await declaredDeadline();
  if (["all", "directories", "directory-retry"].includes(mode)) {
    const finished = phase("directories");
    await directories();
    finished();
  }
  if (mode === "all" || mode === "bootstrap") {
    const finished = phase("bootstrap");
    const root = join(work, "bootstrap");
    mkdirSync(join(root, "device/trust.sqlite"), { recursive: true });
    const env = { ...process.env, FORGE_DEVICE_ROOT: join(root, "device") };
    for (const flag of ["--version", "-v"]) {
      const result = spawnCli([flag], {
        cwd: root,
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      });
      assert.equal(
        result.status,
        0,
        `version must not open local state\n${result.stderr}`,
      );
      assert.match(result.stdout, /^\d+\.\d+\.\d+[^\r\n]*\r?\n$/);
      assert.equal(result.stderr, "");
    }
    const result = spawnCli(["config", "show"], {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    assert.match(result.stdout, /^\{/, "bootstrap must return a JSON failure");
    const failure = JSON.parse(result.stdout);
    assert.equal(result.status, 1, "broken trust store must fail loudly");
    assert.equal(failure.ok, false);
    assert.equal(failure.status, "FAIL");
    assert.equal(failure.error.code, "UNAVAILABLE");
    assert.equal(failure.error.retry, "never");
    assert.match(failure.error.message, /directory|EISDIR|unable to open/i);
    assert.deepEqual(failure.warnings, []);
    assert.doesNotMatch(
      result.stderr,
      /\n\s+at /,
      "bootstrap failure must be handled",
    );
    console.log(
      "PASS bootstrap: typed JSON failure and state-independent version",
    );
    finished();
  }
  if (mode === "all" || mode === "implicit-bindings") {
    const finished = phase("implicit-bindings");
    for (const order of ["unbound", "provider-first", "consumer-first"]) {
      const root = join(work, order);
      mkdirSync(root);
      const consumer = block(join(root, "client"), "client");
      consumer.requires = [
        { slot: "cache", interface: "forge.tracker@1", optional: true },
      ];
      rewrite(join(root, "client"), "forge.block.json", consumer);
      const provider = block(join(root, "provider"), "provider");
      provider.provides = [
        { interface: "forge.tracker@1.0.0", noun: "provider" },
      ];
      Object.assign(
        provider.operations,
        trackerOperations("provider", provider.operations["provider.echo"]),
      );
      rewrite(join(root, "provider"), "docs.json", {
        operations: Object.fromEntries(
          Object.keys(provider.operations).map((op) => [
            op,
            { title: "Echo", summary: "Echo." },
          ]),
        ),
      });
      rewrite(join(root, "provider"), "forge.block.json", provider);
      const entries = [
        [
          "client",
          {
            source: { path: "./client" },
            ...(order === "unbound" ? {} : { bind: { cache: "provider" } }),
          },
        ],
        ...(order === "unbound"
          ? []
          : [["provider", { source: { path: "./provider" } }]]),
      ];
      if (order === "provider-first") entries.reverse();
      mkdirSync(join(root, ".forge"));
      rewrite(join(root, ".forge"), "config.yaml", {
        schemaVersion: "forge.config/1",
        blocks: Object.fromEntries(entries),
      });
      const assembly = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
      });
      try {
        const advertised = assembly.catalog
          .list()
          .some((entry) => entry.op === "client.echo");
        if (order === "unbound") {
          assert.ok(advertised, "unbound optional slots remain optional");
          assert.deepEqual(assembly.catalog.unavailable(), []);
        } else {
          assert.equal(
            advertised,
            false,
            "unsupported implicit bindings must not be advertised",
          );
          assert.equal(
            assembly.catalog
              .unavailable()
              .find((entry) => entry.name === "client").error.code,
            "PROVIDER_MISSING",
          );
          assert.ok(
            assembly.catalog
              .list()
              .some((entry) => entry.op === "provider.echo"),
            "provider remains available",
          );
          assert.ok(
            cli(root, ["config", "show"], 6).result.problems.some(
              (problem) =>
                problem.includes("blocks.client.source:") &&
                problem.includes(
                  "Repair the source or configuration for client",
                ),
            ),
          );
        }
      } finally {
        await assembly.close();
      }
    }
    console.log(
      "PASS implicit-bindings: resolved optional providers checked in both config orders",
    );
    finished();
  }
  if (["all", "per-block", "bad-docs"].includes(mode)) {
    const finished = phase("per-block");
    for (const [name, breakBlock] of cases.filter(
      ([name]) => mode !== "bad-docs" || name === "invalid-docs",
    )) {
      const root = join(work, name);
      mkdirSync(root);
      writeFileSync(
        join(root, "package.json"),
        '{"name":"consumer","version":"1.0.0"}',
      );
      block(join(root, "good"), "good");
      const manifest = block(join(root, "bad"), "bad");
      breakBlock(join(root, "bad"), manifest);
      mkdirSync(join(root, ".forge"));
      const bytes = JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          bad: { source: { path: "./bad" } },
          good: { source: { path: "./good" } },
        },
      });
      writeFileSync(join(root, ".forge/config.yaml"), bytes);
      const show = cli(root, ["config", "show"], 6);
      assert.equal(show.ok, false);
      assert.ok(
        show.result,
        `${name}: config show must retain readable invalid configuration`,
      );
      assert.equal(show.result.valid, false);
      assert.equal(
        show.error.message,
        show.result.problems
          .map((problem) =>
            problem.startsWith(".forge/config.yaml")
              ? `Project ${name}: ${problem}`
              : problem,
          )
          .join("\n"),
      );
      assert.equal(
        show.result.instances.find((entry) => entry.name === "bad").enabled,
        false,
      );
      assert.equal(
        readFileSync(join(root, ".forge/config.yaml"), "utf8"),
        bytes,
      );
      const assembly = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
      });
      try {
        assert.equal(
          assembly.catalog.unavailable()[0].name,
          "bad",
          `${name}: typed catalog diagnostic`,
        );
        assert.ok(assembly.catalog.unavailable()[0].error.code);
        assert.ok(
          show.result.problems.some((problem) =>
            problem.includes(assembly.catalog.unavailable()[0].reason),
          ),
          `${name}: config show retains the typed unavailable reason`,
        );
        assert.ok(
          assembly.catalog.list().some((entry) => entry.op === "good.echo"),
          `${name}: healthy operations survive`,
        );
        assert.ok(
          !assembly.catalog.list().some((entry) => entry.op === "bad.echo"),
        );
      } finally {
        await assembly.close();
      }
      cli(root, [
        "config",
        "apply",
        "--input",
        JSON.stringify({
          expectRevision: show.result.revision,
          patch: [{ op: "remove", path: "/blocks/bad" }],
        }),
      ]);
      assert.equal(existsSync(join(root, ".forge/state.sqlite")), false);
    }
    console.log(
      "PASS per-block: nine source, manifest, docs, config and capture failure kinds remain repairable",
    );
    finished();
  }
  if (mode === "all" || mode === "bindings") {
    const finished = phase("bindings");
    const root = join(work, "bindings");
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(
      join(root, ".forge/project.json"),
      '{"schema":1,"id":"11111111-1111-4111-8111-111111111111"}',
    );
    writeFileSync(
      join(root, "package.json"),
      '{"name":"consumer","version":"1.0.0"}',
    );
    const path = join(root, "scopes"),
      manifest = block(path, "scopes");
    const base = manifest.operations["scopes.echo"];
    manifest.requires = [{ slot: "records", interface: "forge.state@1" }];
    manifest.operations = Object.fromEntries(
      ["stateless", "project", "device"].map((context) => [
        `scopes.${context}`,
        {
          ...base,
          context,
          effects: context === "stateless" ? [] : ["scopes:write"],
        },
      ]),
    );
    rewrite(path, "forge.block.json", manifest);
    rewrite(path, "docs.json", {
      operations: Object.fromEntries(
        Object.keys(manifest.operations).map((op) => [
          op,
          { title: op, summary: op },
        ]),
      ),
    });
    writeFileSync(
      join(path, "index.cjs"),
      `module.exports = Object.fromEntries(['stateless','project','device'].map(context => ['scopes.'+context, ({input,services}) => { const slots=Object.keys(services); const count=services.records.list().length; if(context==='stateless') return {slots,count}; const record=services.records.put('record', {value:context}, {expectRevision:0}); return {slots,revision:record.revision}; }]));`,
    );
    const added = cli(root, ["block", "add", "./scopes"]),
      digest = added.result.digest;
    cli(root, ["block", "admit", digest]);
    cli(root, [
      "config",
      "grant",
      "--input",
      JSON.stringify({ digest, effects: ["scopes:write"] }),
    ]);
    const assembly = await createAssembly({
      root,
      deviceRoot: join(root, "device"),
    });
    try {
      const operations = assembly.catalog
        .list()
        .filter((entry) => entry.op.startsWith("scopes."));
      assert.equal(operations.length, 3);
      for (const entry of operations) {
        const result = await assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: entry.op,
          op: entry.op,
          caller: "agent",
          context: localContext(assembly, { kind: "agent", id: "test" }),
          input: {},
        });
        assert.equal(
          result.ok,
          true,
          `${entry.op}: required service must be available: ${JSON.stringify(result)}`,
        );
        assert.deepEqual(
          result.result.slots,
          manifest.requires.map((required) => required.slot),
          "every advertised operation receives all required slots",
        );
      }
    } finally {
      await assembly.close();
    }
    for (const [db, expected] of [
      [join(root, ".forge/state.sqlite"), "project"],
      [join(root, "device/records.sqlite"), "device"],
    ]) {
      const opened = await sqliteStore.open({ path: db, readOnly: true });
      assert.ok(opened.ok);
      try {
        assert.equal(
          new StateOwner(opened.handle.value, { now: () => 1000 }).get(
            "example.org/scopes",
            "record",
          ).value.value,
          expected,
        );
      } finally {
        await opened.handle.close();
      }
    }
    const processPath = join(root, "stateless-process"),
      processManifest = block(processPath, "stateless-process");
    processManifest.requires = [
      { slot: "records", interface: "forge.state@1" },
      { slot: "process", interface: "forge.process@1" },
      { slot: "environment", interface: "forge.environment@1" },
    ];
    processManifest.operations["stateless-process.echo"].effects = [
      "external:process",
      "environment:read",
    ];
    rewrite(processPath, "forge.block.json", processManifest);
    writeFileSync(
      join(processPath, "index.cjs"),
      `module.exports={"stateless-process.echo":async({input,services})=>{
      services.records.get("absent");
      const env=services.environment.select(input.names);
      const executable=services.process.resolve(input.value,env);
      const result=await services.process.run(executable,["-e","process.stdout.write('stateless-process-ok')"],{cwd:services.process.cwd,env,timeoutMs:5000,maxOutputBytes:1024});
      return {value:result.stdout};
    }};`,
    );
    assert.equal(
      cli(root, ["block", "check", "./stateless-process"]).ok,
      true,
      "stateless state-reader with non-state effects must compose",
    );
    const processAdded = cli(root, ["block", "add", "./stateless-process"]);
    const processDigest = processAdded.result.digest;
    cli(root, ["block", "admit", processDigest]);
    cli(root, [
      "config",
      "grant",
      "--input",
      JSON.stringify({
        digest: processDigest,
        effects: ["external:process", "environment:read"],
      }),
    ]);
    const processResult = cli(root, [
      "stateless-process",
      "echo",
      "--input",
      JSON.stringify({
        value: process.execPath,
        names: Object.keys(process.env).filter((key) =>
          ["path", "pathext", "systemroot", "windir", "tmp", "temp"].includes(
            key.toLowerCase(),
          ),
        ),
      }),
    ]);
    assert.equal(
      processResult.result.value,
      "stateless-process-ok",
      "stateless process with all required services must run",
    );

    // Leased bindings are covered separately; an actual stateless state write remains unsupported.
    for (const context of ["stateless"]) {
      const unsupported = join(root, `unsupported-${context}`),
        bad = block(unsupported, `unsupported-${context}`);
      bad.requires = [{ slot: "state", interface: "forge.state@1" }];
      bad.operations[`unsupported-${context}.echo`].context = context;
      bad.operations[`unsupported-${context}.echo`].effects = [
        `unsupported-${context}:write`,
      ];
      rewrite(unsupported, "forge.block.json", bad);
      const refused = cli(
        root,
        ["block", "check", `./unsupported-${context}`],
        1,
      );
      assert.equal(
        refused.error.code,
        "PROVIDER_MISSING",
        "stateless state-writer must be refused",
      );
      const current = cli(root, ["config", "show"]);
      cli(root, [
        "config",
        "apply",
        "--input",
        JSON.stringify({
          expectRevision: current.result.revision,
          patch: [
            {
              op: "set",
              path: `/blocks/unsupported-${context}`,
              value: { source: { path: `./unsupported-${context}` } },
            },
          ],
        }),
      ]);
      const configured = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
      });
      try {
        assert.equal(
          configured.catalog
            .unavailable()
            .find((entry) => entry.name === `unsupported-${context}`).error
            .code,
          "PROVIDER_MISSING",
        );
        assert.ok(
          !configured.catalog
            .list()
            .some((entry) => entry.op.startsWith(`unsupported-${context}.`)),
          "unsupported bindings must not be advertised",
        );
      } finally {
        await configured.close();
      }
    }
    console.log(
      "PASS bindings: every advertised operation has required slots; device and project owners are isolated; unsupported contexts are refused",
    );
    finished();
  }
  if (mode === "all" || mode === "report-namespace") {
    const root = join(work, "report-namespace");
    const path = join(root, "probe");
    const manifest = block(path, "inspect");
    const legacy = "forge/report";
    manifest.id = "acme/report";
    manifest.requires = [{ slot: "records", interface: "forge.state@1" }];
    manifest.operations["inspect.echo"].context = "device";
    rewrite(path, "forge.block.json", manifest);
    writeFileSync(
      join(path, "index.cjs"),
      'module.exports={"inspect.echo":({services:{records}})=>({value:records.get("row")?.value??null})};',
    );
    const state = LocalState.deviceRecords(join(root, "device"));
    const sentinel = "legacy report sentinel";
    try {
      const owner = await state.open(true);
      const actor = { kind: "human", id: "seed" };
      owner.put(legacy, "row", sentinel, actor, { expectRevision: 0 });
    } finally {
      await state.close();
    }
    const { digest } = cli(root, ["block", "add", "./probe"]).result;
    cli(root, ["block", "admit", digest]);
    const { value } = cli(root, ["inspect", "echo", "--input", "{}"]).result;
    assert.notEqual(
      value,
      sentinel,
      "packed report probe exposed legacy report sentinel",
    );
    assert.equal(value, null);
    console.log("PASS report-namespace: admitted path copy has private state");
  }
  if (mode === "all" || mode === "lifetime") {
    const finished = phase("lifetime");
    await lifetime();
    finished();
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
