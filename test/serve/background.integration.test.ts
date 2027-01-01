import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { control } from "../../src/assembly/serve/background.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";

function fixture(noun = "serve") {
  const root = mkdtempSync(join(tmpdir(), "forge-background-"));
  const data = join(root, "data");
  const log = join(data, "serve.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    FORGE_HOME: join(root, "home"),
    FORGE_DEVICE_ROOT: join(root, "device"),
    FORGE_DAEMON: "0",
  };
  for (const key of [...AGENT_MARKERS, "FORGE_HARNESS"]) delete env[key];
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        serve: {
          source: { builtin: "forge/serve" },
          ...(noun === "serve" ? {} : { rename: { serve: noun } }),
        },
      },
    }),
  );
  const run = (verb: string, success = true, port = 0, stdin = false) => {
    const child = spawnSync(
      "node",
      [
        resolve("dist/bin/forge.js"),
        noun,
        verb,
        "--json",
        ...(stdin
          ? ["--input", "-"]
          : [
              "--data-dir",
              data,
              ...(verb === "up"
                ? ["--project", "demo", "--background", "--port", String(port)]
                : []),
            ]),
      ],
      {
        cwd: root,
        env,
        input: stdin
          ? JSON.stringify({
              dataDir: data,
              project: "demo",
              port,
              background: true,
            })
          : "",
        encoding: "utf8",
        timeout: 30000,
      },
    );
    expect(child.status, child.stdout + child.stderr).toBe(success ? 0 : 1);
    return child.stdout + child.stderr;
  };
  return { root, data, log, run };
}

test("background launch passes validated stdin input to the child", () => {
  const { root, log, run } = fixture();
  try {
    expect(run("up", true, 0, true)).toContain("serve.log");
    expect(run("status")).toContain("demo");
  } finally {
    try {
      if (existsSync(log)) run("stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 60000);

for (const mode of [0o2700, 0o1700]) {
  test.skipIf(process.platform === "win32")(
    "background control supports Home mode " + mode.toString(8),
    () => {
      const { root, data, run } = fixture();
      try {
        mkdirSync(data);
        chmodSync(data, mode);
        expect(run("up")).toContain("serve.log");
        expect(run("status")).toContain("demo");
        expect(run("stop")).toContain("stopped");
      } finally {
        chmodSync(data, 0o700);
        try {
          run("stop");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
    90000,
  );
}

test("a detached home survives its launcher, refuses reused ids and restarts after stop or crash", async () => {
  const { root, data, log, run } = fixture();
  try {
    expect(run("status")).toMatch(/"running":\s*false/);
    expect(existsSync(data)).toBe(false);
    const busy = createServer().listen(0, "127.0.0.1");
    await once(busy, "listening");
    try {
      const address = busy.address();
      if (!address || typeof address === "string")
        throw new Error("Missing test port");
      expect(run("up", false, address.port)).toContain("Port already in use");
      expect(run("status")).toMatch(/"running":\s*false/);
    } finally {
      busy.close();
    }
    expect(run("up")).toContain("serve.log");
    const raw = readFileSync(log, "utf8");
    const record = JSON.parse(raw) as { address: string };
    expect((await fetch(record.address + "/healthz")).ok).toBe(true);
    expect(run("status")).toContain("demo");
    expect(run("up", false)).toContain("already running");
    writeFileSync(log, JSON.stringify({ ...record, started: "reused" }));
    try {
      expect(run("stop", false)).toContain("identity");
    } finally {
      writeFileSync(log, raw);
    }
    expect(run("stop")).toContain("stopped");
    expect(run("stop")).toContain("not running");
    run("up");
    process.kill(
      (JSON.parse(readFileSync(log, "utf8")) as { pid: number }).pid,
      "SIGKILL",
    );
    expect(run("status")).toMatch(/"running":\s*false/);
    run("up");
  } finally {
    try {
      if (existsSync(log)) run("stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 120000);

test("renamed Home starts a detached child and controls it", () => {
  const { root, log, run } = fixture("home");
  try {
    expect(run("up")).toContain("forge home stop");
    expect(run("status")).toContain("demo");
    expect(run("stop")).toContain("stopped");
    expect(run("status")).toContain("not running");
    expect(existsSync(log)).toBe(false);
    expect(run("stop")).toContain("not running");
  } finally {
    try {
      if (existsSync(log)) run("stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 90000);

test("a launcher reading the previous message cannot block startup confirmation", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-confirm-"));
  try {
    const script = join(root, "launch.mjs");
    const source = pathToFileURL(resolve("src/assembly/serve/background.ts"));
    writeFileSync(
      script,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { setTimeout as delay } from "node:timers/promises";
      import { background, child, control, serveUntilStopped } from ${JSON.stringify(source.href)};
      if (child) {
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (!fs.existsSync(to)) return rename(from, to);
          const reader = fs.openSync(to, "r");
          try {
            if (process.platform !== "win32") throw Object.assign(new Error("busy"), { code: "EPERM" });
            rename(from, to);
          } finally {
            fs.closeSync(reader);
          }
        };
        syncBuiltinESMExports();
        await serveUntilStopped(process.cwd(), "local", [], undefined, (signal) =>
          delay(10000, undefined, { signal }).catch(() => {}));
      } else {
        console.log(await background(process.cwd(), {}, ["serve"], []));
        await control(process.cwd(), true);
      }
    `,
    );
    const result = spawnSync("node", [script], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        FORGE_HOME: root,
        TMP: root,
        TEMP: root,
        TMPDIR: root,
      },
      encoding: "utf8",
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("local");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 25000);

test.each([
  ["its own files", false],
  ["no file of the next Home", true],
])(
  "a Home keeps its record until its process ends, then removes %s",
  (_name, replaced) => {
    const { root, data, log } = fixture();
    try {
      mkdirSync(data, { mode: 0o700 });
      const stop = join(data, "serve.stop");
      const source = pathToFileURL(resolve("src/assembly/serve/background.ts"));
      const child = spawnSync(
        "node",
        [
          "--input-type=module",
          "-e",
          `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { serveUntilStopped } from ${JSON.stringify(source.href)};
      await serveUntilStopped(process.cwd(), "local", [], undefined, async () => {
        const id = ${replaced} ? "next" : JSON.parse(readFileSync("serve.log", "utf8")).id;
        if (${replaced}) writeFileSync("serve.log", JSON.stringify({ id }));
        writeFileSync("serve.stop", id, { mode: 0o600 });
      });
      console.log(existsSync("serve.log"));
    `,
        ],
        { cwd: data, encoding: "utf8", timeout: 10000 },
      );
      expect(child.stdout.trim(), child.stderr).toBe("true");
      expect(existsSync(log)).toBe(replaced);
      expect(existsSync(stop)).toBe(replaced);
      if (replaced) {
        expect(readFileSync(log, "utf8")).toBe(JSON.stringify({ id: "next" }));
        expect(readFileSync(stop, "utf8")).toBe("next");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  15000,
);

test("two stops share one shutdown without leaving a stop request", async () => {
  const { root, data, log } = fixture();
  try {
    mkdirSync(data, { mode: 0o700 });
    const source = pathToFileURL(resolve("src/assembly/serve/background.ts"));
    const home = spawn(
      "node",
      [
        "--input-type=module",
        "-e",
        `
      import { serveUntilStopped } from ${JSON.stringify(source.href)};
      await serveUntilStopped(process.cwd(), "local", [], undefined, signal => new Promise(resolve => {
        signal.addEventListener("abort", resolve);
        console.log("ready");
      }));
    `,
      ],
      { cwd: data, timeout: 8000 },
    );
    const closed = once(home, "close");
    try {
      await once(home.stdout, "data");
      const results = await Promise.all([
        control(data, true),
        control(data, true),
      ]);
      for (const result of results)
        expect(result).toMatchObject({ running: false });
      expect(existsSync(log)).toBe(false);
      expect(existsSync(join(data, "serve.stop"))).toBe(false);
    } finally {
      if (home.exitCode === null && home.signalCode === null) home.kill();
      await closed;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
