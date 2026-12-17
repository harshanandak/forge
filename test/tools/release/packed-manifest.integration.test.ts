import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  nativeTarget,
  nativeTargets,
  packBasename,
} from "../../../tools/release/native-packages.ts";
import { addPackedManifest } from "../../../tools/release/packed-manifest.ts";

setDefaultTimeout(60_000);

type Result = {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
};
function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: Result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}
async function must(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<Result> {
  const result = await run(command, args, cwd, env);
  if (result.code !== 0) {
    const codes = `${result.stdout}\n${result.stderr}`.match(
      /(?<![\w./\\-])E(?:RR_[A-Z0-9_]+|[A-Z0-9]{3,})\b/g,
    );
    throw new Error(
      [
        ...[command, ...args].map((part) => basename(part)),
        `failed: ${result.error?.code ?? String(result.code)}`,
        ...new Set(codes),
      ].join(" "),
    );
  }
  return result;
}

const version = "1.2.3";
const standinName = "native-install-standin";
const root = mkdtempSync(join(tmpdir(), "forge-packed-install-proof-"));
const matchingKey = `${process.platform}-${process.arch}`;
const matching = nativeTarget(matchingKey);
const platformNames = Object.keys(nativeTargets).map(
  (key) => nativeTarget(key).package,
);
let node = "";
let npmCli = "";
let pnpmCli = "";
let standinTarball = "";
let platformBytes = Buffer.alloc(0);
let platformIntegrity = "";

async function pack(folder: string, filename: string): Promise<string> {
  await must(
    node,
    [npmCli, "pack", "--ignore-scripts", "--pack-destination", root],
    folder,
    {
      npm_config_registry: "http://127.0.0.1:9/",
      npm_config_cache: join(root, "pack-npm-cache"),
      npm_config_update_notifier: "false",
    },
  );
  return join(root, filename);
}

beforeAll(async () => {
  const foundNode = Bun.which("node");
  if (!foundNode) throw new Error("Node is required for the install proof");
  node = foundNode;
  const npmCandidates = [
    join(dirname(node), "node_modules/npm/bin/npm-cli.js"),
    join(dirname(node), "../lib/node_modules/npm/bin/npm-cli.js"),
  ];
  npmCli = npmCandidates.find((candidate) => existsSync(candidate)) ?? "";
  if (!npmCli) throw new Error("npm-cli.js is required for the install proof");

  const standin = join(root, "standin");
  mkdirSync(standin);
  writeFileSync(
    join(standin, "package.json"),
    `${JSON.stringify({ name: standinName, version, bin: { standin: "bin.js" } }, null, 2)}\n`,
  );
  const bin = join(standin, "bin.js");
  writeFileSync(bin, '#!/usr/bin/env node\nconsole.log("standin-ran")\n');
  chmodSync(bin, 0o755);
  mkdirSync(join(standin, "dist", "bin"), { recursive: true });
  writeFileSync(join(standin, "dist", "bin", "install-native.js"), "");
  addPackedManifest(join(standin, "package.json"));
  standinTarball = await pack(standin, `${standinName}-${version}.tgz`);

  const platform = join(root, "platform");
  mkdirSync(platform);
  writeFileSync(
    join(platform, "package.json"),
    `${JSON.stringify({ name: matching.package, version, os: [matching.os], cpu: [matching.cpu] }, null, 2)}\n`,
  );
  writeFileSync(join(platform, "marker"), matchingKey);
  const platformTarball = await pack(
    platform,
    `${packBasename(matching.package)}-${version}.tgz`,
  );
  platformBytes = readFileSync(platformTarball);
  platformIntegrity = `sha512-${createHash("sha512").update(platformBytes).digest("base64")}`;

  pnpmCli = process.env.FORGE_PNPM_CLI ?? "";
  if (!pnpmCli || !existsSync(pnpmCli))
    throw new Error("FORGE_PNPM_CLI must name the provisioned pnpm CLI");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Registry = {
  port: number;
  requests: string[];
  close: () => Promise<void>;
};
async function startRegistry(serveMatching: boolean): Promise<Registry> {
  const requests: string[] = [];
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const parts = (request.url ?? "/")
      .split("?")[0]!
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const requestedPackage =
      parts.length === 1
        ? parts[0]
        : parts.length === 2
          ? `${parts[0]}/${parts[1]}`
          : undefined;
    const tarballPackage =
      parts.length >= 3 &&
      parts.at(-2) === "-" &&
      parts.at(-1) === "platform.tgz"
        ? parts.slice(0, -2).join("/")
        : undefined;
    if (serveMatching && requestedPackage === matching.package) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: matching.package,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              name: matching.package,
              version,
              os: [matching.os],
              cpu: [matching.cpu],
              dist: {
                tarball: `http://127.0.0.1:${port}/${matching.package}/-/platform.tgz`,
                integrity: platformIntegrity,
              },
            },
          },
        }),
      );
      return;
    }
    if (serveMatching && tarballPackage === matching.package) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(platformBytes);
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("registry did not bind a TCP port");
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function consumer(port: number): string {
  const folder = mkdtempSync(join(root, "consumer-"));
  writeFileSync(
    join(folder, "package.json"),
    `${JSON.stringify({ name: "consumer", version: "0.0.0", private: true })}\n`,
  );
  writeFileSync(
    join(folder, ".npmrc"),
    `registry=http://127.0.0.1:${port}/\naudit=false\nfund=false\nupdate-notifier=false\n`,
  );
  return folder;
}

function installEnv(registryPort: number, folder: string): NodeJS.ProcessEnv {
  const registry = `http://127.0.0.1:${registryPort}/`;
  return {
    npm_config_registry: registry,
    npm_config_cache: join(folder, "npm-cache"),
    npm_config_update_notifier: "false",
    BUN_CONFIG_REGISTRY: registry,
    BUN_INSTALL_CACHE_DIR: join(folder, "bun-cache"),
    COREPACK_ENABLE_PROJECT_SPEC: "0",
    NO_PROXY: "127.0.0.1,localhost",
  };
}

function expectAllPlatformMetadataRequests(requests: string[]): void {
  const wanted = platformNames.map((name) => `/${name}`).sort();
  const normalized = requests.map((request) =>
    decodeURIComponent(request.split("?")[0]!),
  );
  const seen = [
    ...new Set(normalized.filter((request) => wanted.includes(request))),
  ].sort();
  expect(seen).toEqual(wanted);
}

type Manager = "npm" | "bun" | "pnpm";
async function installProof(
  manager: Manager,
  serveMatching: boolean,
): Promise<{ folder: string; requests: string[] }> {
  const registry = await startRegistry(serveMatching);
  const folder = consumer(registry.port);
  const env = installEnv(registry.port, folder);
  const localTarball = join(folder, "standin.tgz");
  copyFileSync(standinTarball, localTarball);
  try {
    if (manager === "npm") {
      await must(
        node,
        [npmCli, "install", "./standin.tgz", "--no-audit", "--no-fund"],
        folder,
        env,
      );
      const executed = await must(
        node,
        [npmCli, "exec", "--no", "--", "standin"],
        folder,
        env,
      );
      expect(executed.stdout.trim()).toBe("standin-ran");
    } else if (manager === "bun") {
      await must(process.execPath, ["add", "./standin.tgz"], folder, env);
      const executed = await must(
        process.execPath,
        ["x", "--no-install", "standin"],
        folder,
        env,
      );
      expect(executed.stdout.trim()).toBe("standin-ran");
    } else {
      await must(node, [pnpmCli, "add", "./standin.tgz"], folder, env);
      const executed = await must(
        node,
        [pnpmCli, "exec", "standin"],
        folder,
        env,
      );
      expect(executed.stdout.trim()).toBe("standin-ran");
    }
    expectAllPlatformMetadataRequests(registry.requests);
    return { folder, requests: [...registry.requests] };
  } finally {
    await registry.close();
  }
}

test("a failed subprocess reports names and error codes without absolute paths", async () => {
  const folder = join(root, "looks-like-a-code-EN5UTU", "E2BIG");
  mkdirSync(folder, { recursive: true });
  const script = join(folder, "fails.cjs");
  writeFileSync(
    script,
    'console.error("npm error code E404 in " + __filename); process.exit(3);\n',
  );
  const failure = await must(node, [script], root).catch(
    (error: Error) => error.message,
  );
  expect(failure).toBe(`${basename(node)} fails.cjs failed: 3 E404`);
});

for (const manager of ["npm", "bun", "pnpm"] as const)
  test(`missing platform packages do not break the ${manager} install and its bin runs`, async () => {
    const { folder } = await installProof(manager, false);
    try {
      for (const name of platformNames)
        expect(existsSync(join(folder, "node_modules", name))).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

test("npm installs only the matching platform package when the registry serves it", async () => {
  const { folder, requests } = await installProof("npm", true);
  try {
    expect(existsSync(join(folder, "node_modules", matching.package))).toBe(
      true,
    );
    for (const key of Object.keys(nativeTargets)) {
      const name = nativeTarget(key).package;
      if (name !== matching.package)
        expect(existsSync(join(folder, "node_modules", name))).toBe(false);
    }
    expect(requests).toContain(`/${matching.package}/-/platform.tgz`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
