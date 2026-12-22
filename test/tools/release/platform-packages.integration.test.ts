import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  failureText,
  nativeTarget,
  nativeTargets,
  packBasename,
} from "../../../tools/release/native-packages.ts";
import { packedOptionalDependencies } from "../../../tools/release/packed-manifest.ts";
import {
  npmDetail,
  verifyPlatformPackages,
} from "../../../tools/release/platform-packages.ts";

setDefaultTimeout(10_000);
const posixRelease = test.skipIf(process.platform === "win32");

type Entry = { name: string; mode: number; data: Buffer };
const root = mkdtempSync(join(tmpdir(), "forge-platform-release-test-"));
const { version } = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };
const keys = Object.keys(nativeTargets);
const folder = join(root, "artifacts");
const mainTarball = join(root, "southbrick-forge.tgz");
let digest = "";
const rows = new Map<string, { bytes: Buffer; integrity: string }>();
afterAll(() => rmSync(root, { recursive: true, force: true }));

function field(header: Buffer, value: number, offset: number, length: number) {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1);
}
function tar(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    field(header, entry.mode, 100, 8);
    field(header, 0, 108, 8);
    field(header, 0, 116, 8);
    field(header, entry.data.length, 124, 12);
    field(header, 0, 136, 12);
    header.write("        ", 148, 8);
    header.write("0", 156, 1);
    header.write("ustar\0", 257, 6);
    header.write("00", 263, 2);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    const padding = Buffer.alloc((512 - (entry.data.length % 512)) % 512);
    parts.push(header, entry.data, padding);
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
function elf(machine: number): Buffer {
  const data = Buffer.alloc(64);
  data.writeUInt32BE(0x7f454c46, 0);
  data[4] = 2;
  data[5] = 1;
  data.writeUInt16LE(machine, 18);
  data.writeBigUInt64LE(64n, 32);
  data.writeUInt16LE(64, 52);
  data.writeUInt16LE(56, 54);
  return data;
}
function macho(machine: number): Buffer {
  const data = Buffer.alloc(28);
  data.writeUInt32LE(0xfeedfacf, 0);
  data.writeUInt32LE(machine, 4);
  return data;
}
function pe(machine: number): Buffer {
  const data = Buffer.alloc(0x400);
  data[0] = 0x4d;
  data[1] = 0x5a;
  data.writeUInt32LE(0x80, 0x3c);
  data.writeUInt32BE(0x50450000, 0x80);
  data.writeUInt16LE(machine, 0x84);
  return data;
}
function binary(key: string): Buffer {
  const target = nativeTarget(key);
  if (target.format === "elf") return elf(target.machine);
  if (target.format === "macho") return macho(target.machine);
  return pe(target.machine);
}
function platformTar(key: string, packageVersion = version): Buffer {
  const spec = nativeTarget(key);
  const manifest = {
    name: spec.package,
    version: packageVersion,
    description: "fixture",
    license: "MIT",
    repository: { type: "git", url: "https://example.invalid/repo.git" },
    publishConfig: { access: "public" },
    os: [spec.os],
    cpu: [spec.cpu],
    files: [spec.executable],
  };
  return tar([
    { name: "package/LICENSE", mode: 0o644, data: Buffer.from("MIT\n") },
    {
      name: "package/package.json",
      mode: 0o644,
      data: Buffer.from(JSON.stringify(manifest)),
    },
    {
      name: `package/${spec.executable}`,
      mode: 0o755,
      data: binary(key),
    },
  ]);
}
function writePlatformTar(key: string, packageVersion = version): string {
  const spec = nativeTarget(key);
  const bytes = platformTar(key, packageVersion);
  const file = join(
    folder,
    `${packBasename(spec.package)}-${packageVersion}.tgz`,
  );
  writeFileSync(file, bytes);
  rows.set(spec.package, {
    bytes,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  });
  return file;
}
function writeMain(): void {
  const manifest = {
    name: "@southbrick/forge",
    version,
    publishConfig: { access: "public" },
    scripts: { postinstall: "node dist/bin/install-native.js" },
    optionalDependencies: packedOptionalDependencies(version),
  };
  writeFileSync(
    mainTarball,
    tar([
      {
        name: "package/package.json",
        mode: 0o644,
        data: Buffer.from(JSON.stringify(manifest)),
      },
    ]),
  );
}
function makeFixtures(): void {
  mkdirSync(folder, { recursive: true });
  for (const key of keys) writePlatformTar(key);
  writeMain();
  digest = verifyPlatformPackages(folder, mainTarball);
}
makeFixtures();

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return failureText(error);
  }
  throw new Error("expected a failure");
}
function independentDigest(): string {
  const hash = createHash("sha256");
  for (const key of keys) {
    const name = nativeTarget(key).package;
    const file = `${packBasename(name)}-${version}.tgz`;
    const sha256 = createHash("sha256")
      .update(readFileSync(join(folder, file)))
      .digest("hex");
    hash.update(`${sha256}  ${file}\n`);
  }
  return hash.digest("hex");
}

posixRelease(
  "verify binds every platform filename and sha256 in one digest",
  () => {
    expect(digest).toBe(independentDigest());
  },
);

posixRelease("verify refuses a missing platform tarball", () => {
  const broken = mkdtempSync(join(tmpdir(), "forge-platform-missing-"));
  try {
    for (const key of keys.slice(1))
      writeFileSync(
        join(
          broken,
          `${packBasename(nativeTarget(key).package)}-${version}.tgz`,
        ),
        platformTar(key),
      );
    expect(failure(() => verifyPlatformPackages(broken, mainTarball))).toBe(
      `native package: platform packages: expected one tarball for ${nativeTarget(keys[0]!).package}`,
    );
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});

posixRelease("verify refuses a duplicate platform tarball", () => {
  const broken = join(root, "duplicate-artifacts");
  mkdirSync(broken);
  try {
    for (const key of keys)
      writeFileSync(
        join(
          broken,
          `${packBasename(nativeTarget(key).package)}-${version}.tgz`,
        ),
        platformTar(key),
      );
    const first = nativeTarget(keys[0]!).package;
    writeFileSync(
      join(broken, `${packBasename(first)}-duplicate.tgz`),
      platformTar(keys[0]!),
    );
    expect(failure(() => verifyPlatformPackages(broken, mainTarball))).toBe(
      `native package: platform packages: expected one tarball for ${first}`,
    );
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});

posixRelease("verify refuses an extra artifact file", () => {
  const broken = join(root, "extra-artifacts");
  mkdirSync(broken);
  try {
    for (const key of keys)
      writeFileSync(
        join(
          broken,
          `${packBasename(nativeTarget(key).package)}-${version}.tgz`,
        ),
        platformTar(key),
      );
    writeFileSync(join(broken, "unexpected"), "x");
    expect(failure(() => verifyPlatformPackages(broken, mainTarball))).toBe(
      "native package: platform packages: unexpected artifact file",
    );
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});

posixRelease(
  "verify refuses a platform version different from @southbrick/forge",
  () => {
    const broken = join(root, "wrong-version-artifacts");
    mkdirSync(broken);
    try {
      for (const key of keys)
        writeFileSync(
          join(
            broken,
            `${packBasename(nativeTarget(key).package)}-${key === keys[0] ? "9.9.9" : version}.tgz`,
          ),
          platformTar(key, key === keys[0] ? "9.9.9" : version),
        );
      expect(failure(() => verifyPlatformPackages(broken, mainTarball))).toBe(
        `native package: platform packages: version does not match for ${nativeTarget(keys[0]!).package}`,
      );
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  },
);

type Registry = {
  url: string;
  close: () => Promise<void>;
  exact: Map<string, string>;
  tagsFile: string;
  status: number | undefined;
};
async function registry(): Promise<Registry> {
  const state = mkdtempSync(join(tmpdir(), "forge-platform-registry-"));
  const exact = new Map<string, string>();
  const tagsFile = join(state, "tags.json");
  writeFileSync(tagsFile, "{}");
  let status: number | undefined;
  const server: Server = createServer((request, response) => {
    const parts = (request.url ?? "/")
      .split("?")[0]!
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    response.setHeader("CF-Cache-Status", "DYNAMIC");
    if (parts[0] === "-" && parts[1] === "package") {
      const name = parts[2]!;
      const tags = JSON.parse(readFileSync(tagsFile, "utf8")) as Record<
        string,
        string
      >;
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(tags))
        if (key.startsWith(`${name}\n`)) result[key.split("\n")[1]!] = value;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
      return;
    }
    if (status !== undefined) {
      response.writeHead(status);
      response.end();
      return;
    }
    const key = `${parts[0]}@${parts[1]}`;
    const integrity = exact.get(key);
    if (integrity === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        name: parts[0],
        version: parts[1],
        dist: { integrity },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          rmSync(state, { recursive: true, force: true });
          resolve();
        });
        server.closeAllConnections();
      }),
    exact,
    tagsFile,
    get status() {
      return status;
    },
    set status(value: number | undefined) {
      status = value;
    },
  };
}
function npmStub(bin: string): string {
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "npm");
  writeFileSync(
    file,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$NPM_LOG"
[ -z "$GH_TOKEN" ] && [ -z "$GITHUB_TOKEN" ] || exit 99
if [ "$1" = dist-tag ]; then
  SPEC="$3" TAG="$4" node -e 'const fs=require("fs"); const file=process.env.TAG_STATE; const tags=JSON.parse(fs.readFileSync(file,"utf8")); const spec=process.env.SPEC; const at=spec.lastIndexOf("@"); tags[spec.slice(0,at)+"\\n"+process.env.TAG]=spec.slice(at+1); fs.writeFileSync(file,JSON.stringify(tags))'
fi
`,
  );
  chmodSync(file, 0o755);
  return file;
}
function failingNpm(bin: string, lines: string[]): void {
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$NPM_LOG"
${lines.join("\n")}
exit 1
`,
  );
}
async function runTool(
  action: "publish" | "promote",
  registryUrl: string,
  bin: string,
  tagsFile: string,
  approved = digest,
) {
  const log = join(
    root,
    `npm-${action}-${Math.random().toString(36).slice(2)}.log`,
  );
  writeFileSync(log, "");
  const child = Bun.spawn(
    [
      process.execPath,
      "tools/release/platform-packages.ts",
      action,
      folder,
      approved,
    ],
    {
      env: {
        ...process.env,
        NPM_CONFIG_REGISTRY: registryUrl,
        PATH: `${bin}:${process.env.PATH}`,
        NPM_LOG: log,
        TAG_STATE: tagsFile,
        GH_TOKEN: "fixture-token",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const timeout = setTimeout(() => child.kill(), 9_000);
  const [, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timeout);
  return {
    code,
    stderr,
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}
async function withRegistry(
  run: (server: Registry, bin: string) => Promise<void>,
): Promise<void> {
  const server = await registry();
  const bin = mkdtempSync(join(tmpdir(), "forge-platform-npm-"));
  npmStub(bin);
  try {
    await run(server, bin);
  } finally {
    await server.close();
    rmSync(bin, { recursive: true, force: true });
  }
}

posixRelease(
  "publish sends the five platform tarballs in native target order with release flags",
  async () => {
    await withRegistry(async (server, bin) => {
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(result.calls).toEqual(
        keys.map(
          (key) =>
            `publish ${join(folder, `${packBasename(nativeTarget(key).package)}-${version}.tgz`)} --provenance --tag next --access public --ignore-scripts`,
        ),
      );
    });
  },
);

posixRelease(
  "publish refuses bytes changed after approval before any registry write",
  async () => {
    await withRegistry(async (server, bin) => {
      const file = join(
        folder,
        `${packBasename(nativeTarget(keys[0]!).package)}-${version}.tgz`,
      );
      const before = readFileSync(file);
      writeFileSync(file, Buffer.concat([before, Buffer.from("x")]));
      try {
        const result = await runTool(
          "publish",
          server.url,
          bin,
          server.tagsFile,
        );
        expect(result.code).toBe(1);
        expect(result.stderr).toBe(
          "native package: platform packages: approved digest mismatch\n",
        );
        expect(result.calls).toEqual([]);
      } finally {
        writeFileSync(file, before);
      }
    });
  },
);

posixRelease(
  "publish skips matching bytes and resumes with only unpublished packages",
  async () => {
    await withRegistry(async (server, bin) => {
      for (const key of keys.slice(0, 2)) {
        const name = nativeTarget(key).package;
        server.exact.set(`${name}@${version}`, rows.get(name)!.integrity);
      }
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(0);
      expect(result.calls.map((call) => call.split(" ")[0])).toEqual([
        "publish",
        "publish",
        "publish",
      ]);
      expect(result.calls[0]).toContain(
        packBasename(nativeTarget(keys[2]!).package),
      );
    });
  },
);

posixRelease(
  "publish refuses a package already present with other bytes",
  async () => {
    await withRegistry(async (server, bin) => {
      const name = nativeTarget(keys[0]!).package;
      server.exact.set(`${name}@${version}`, "sha512-other");
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: registry bytes differ for ${name}\n`,
      );
      expect(result.calls).toEqual([]);
    });
  },
);

posixRelease("publish names npm's E error code", async () => {
  await withRegistry(async (server, bin) => {
    failingNpm(bin, [
      "printf 'npm error code E403\\n' >&2",
      "printf 'npm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug-0.log\\n' >&2",
    ]);
    const result = await runTool("publish", server.url, bin, server.tagsFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: code E403 exit 1\n`,
    );
    expect(result.stderr).not.toContain("/home/runner");
    expect(result.calls).toHaveLength(1);
  });
});

posixRelease("publish names npm's ERR_ error code", async () => {
  await withRegistry(async (server, bin) => {
    failingNpm(bin, ["printf 'npm error code ERR_SOMETHING\\n' >&2"]);
    const result = await runTool("publish", server.url, bin, server.tagsFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: code ERR_SOMETHING exit 1\n`,
    );
    expect(result.calls).toHaveLength(1);
  });
});

posixRelease(
  "publish reports an npm HTTP status without response text",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, [
        "printf 'npm error 404 Not Found - PUT https://registry.npmjs.org/southbrick - Not found\\n' >&2",
        "printf 'npm error registry refused the publish\\n' >&2",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: http 404 exit 1\n`,
      );
      expect(result.stderr).not.toContain("https://registry.npmjs.org");
      expect(result.stderr).not.toContain("Not Found");
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease("publish reads an npm HTTP status from stdout", async () => {
  await withRegistry(async (server, bin) => {
    failingNpm(bin, ["printf 'npm error 503 Registry unavailable\\n'"]);
    const result = await runTool("publish", server.url, bin, server.tagsFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: http 503 exit 1\n`,
    );
    expect(result.stderr).not.toContain("Registry unavailable");
    expect(result.calls).toHaveLength(1);
  });
});

posixRelease(
  "publish quotes npm error lines without a structured code",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, ["printf 'npm error OIDC token exchange failed\\n' >&2"]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error OIDC token exchange failed\n`,
      );
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish reads unstructured npm error lines from stdout",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, [
        "printf 'npm error trusted publisher exchange failed\\n'",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error trusted publisher exchange failed\n`,
      );
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish bounds fallback detail to the last npm error lines",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, [
        `node -e 'process.stdout.write("x".repeat(${1024 * 1024 - 2_000})+"\\n")'`,
        `node -e 'process.stderr.write(Array.from({length:12},function(_,index){return "npm error tail "+index+" "+"y".repeat(80)}).join("\\n")+"\\n")'`,
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      const marker = "no npm error code (exit 1): ";
      expect(result.stderr).toContain(marker);
      const excerpt = result.stderr
        .slice(result.stderr.indexOf(marker) + marker.length)
        .trimEnd();
      const tail = (index: number) =>
        `npm error tail ${index} ${"y".repeat(80)}`;
      expect(excerpt.length).toBeLessThanOrEqual(600);
      expect(excerpt).toBe([6, 7, 8, 9, 10, 11].map(tail).join(" / "));
      expect(excerpt).not.toContain("xxxx");
      expect(excerpt).not.toContain("\n");
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish redacts credential material in unstructured npm output",
  async () => {
    await withRegistry(async (server, bin) => {
      const authToken = "registry-auth-secret";
      const bearerToken = "bearer-token-secret";
      const npmToken = "npm_abcd1234abcd1234";
      const jwt =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6InRva2VuIn0.SflKxwRJS66w8Vg6c5Y5s0e4y0p5o5r5e5r5e5r5e5r5";
      failingNpm(bin, [
        `printf '%s\\n' 'npm error publish failed //registry.npmjs.org/:_authToken=${authToken} Bearer ${bearerToken} ${npmToken} ${jwt}' >&2`,
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error publish failed [redacted] [redacted] [redacted] [redacted]\n`,
      );
      expect(result.stderr).not.toContain(authToken);
      expect(result.stderr).not.toContain(bearerToken);
      expect(result.stderr).not.toContain(npmToken);
      expect(result.stderr).not.toContain(jwt);
      expect(result.calls).toHaveLength(1);
    });
  },
);

test("npmDetail redacts npm_config__ auth env entries in any case, quoted or unquoted", () => {
  const cases = [
    ["npm_config__authtoken=fake-value-1", "fake-value-1"],
    ["NPM_CONFIG__AUTHTOKEN=fake-value-2", "fake-value-2"],
    ['Npm_Config__AuthToken="fake-value-3"', "fake-value-3"],
    ["npm_config__auth='fake-value-4'", "fake-value-4"],
    ["NPM_CONFIG__AUTH=fake-value-5", "fake-value-5"],
    ['Npm_Config__Auth="fake-value-6"', "fake-value-6"],
    ["npm_config__password=fake-value-7", "fake-value-7"],
    ["NPM_CONFIG__PASSWORD='fake-value-8'", "fake-value-8"],
    ['Npm_Config__Password="fake-value-9"', "fake-value-9"],
  ] as const;
  for (const [entry, secret] of cases) {
    const detail = npmDetail({
      status: 1,
      stderr: Buffer.from(`npm error ${entry}\n`),
    });
    expect(detail).toBe("no npm error code (exit 1): npm error [redacted]");
    expect(detail).not.toContain(secret);
  }
  const kept = "npm error npm_config__auth_mode=keep-value-1";
  expect(npmDetail({ status: 1, stderr: Buffer.from(`${kept}\n`) })).toBe(
    `no npm error code (exit 1): ${kept}`,
  );
}, 1000);

posixRelease(
  "publish redacts npm auth keys for any registry host, bare keys and quoted values",
  async () => {
    await withRegistry(async (server, bin) => {
      const host = "//npm.example.test:8443/team/";
      const fakeAuthToken = ["fake", "host", "token"].join("-");
      const fakeAuth = ["fake", "host", "auth"].join("-");
      const fakePassword = ["fake", "host", "pass"].join("-");
      const fakeBareToken = ["fake", "bare", "token"].join("-");
      const fakeQuoted = ["fake", "quoted", "value"].join(" ");
      failingNpm(bin, [
        `printf '%s\\n' 'npm error ${host}:_authToken=${fakeAuthToken} ${host}:_auth=${fakeAuth} ${host}:_password=${fakePassword}' >&2`,
        `printf '%s\\n' 'npm error :_authToken=${fakeBareToken} _password = "${fakeQuoted}"' >&2`,
        "printf '%s\\n' 'npm error publishing package metadata timed out' >&2",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error [redacted] [redacted] [redacted] / npm error [redacted] [redacted] / npm error publishing package metadata timed out\n`,
      );
      expect(result.stderr).not.toContain(fakeAuthToken);
      expect(result.stderr).not.toContain(fakeAuth);
      expect(result.stderr).not.toContain(fakePassword);
      expect(result.stderr).not.toContain(fakeBareToken);
      expect(result.stderr).not.toContain(fakeQuoted);
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish redacts Bearer auth values and keeps lines intact after empty values",
  async () => {
    await withRegistry(async (server, bin) => {
      const host = "//npm.example.test:8443/team/";
      const fakeHostBearer = ["fake", "host", "bearer"].join("-");
      const fakeBareBearer = ["fake", "bare", "bearer"].join("-");
      const fakeLowerBearer = ["fake", "lower", "bearer"].join("-");
      const fakeQuotedBearer = ["fake", "quoted", "bearer"].join("-");
      failingNpm(bin, [
        `printf '%s\\n' 'npm error ${host}:_authToken=Bearer ${fakeHostBearer} _authToken=Bearer ${fakeBareBearer}' >&2`,
        `printf '%s\\n' 'npm error :_authToken=bearer ${fakeLowerBearer} _authToken="Bearer ${fakeQuotedBearer}"' >&2`,
        "printf '%s\\n' 'npm error _password=' >&2",
        "printf '%s\\n' 'npm error registry connection failed' >&2",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error [redacted] [redacted] / npm error [redacted] [redacted] / npm error _password= / npm error registry connection failed\n`,
      );
      expect(result.stderr).not.toContain(fakeHostBearer);
      expect(result.stderr).not.toContain(fakeBareBearer);
      expect(result.stderr).not.toContain(fakeLowerBearer);
      expect(result.stderr).not.toContain(fakeQuotedBearer);
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish redacts POSIX absolute paths and keeps registry URLs in unstructured npm output",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, [
        "printf '%s\\n' 'npm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug-0.log' >&2",
        "printf '%s\\n' 'npm error audit endpoint https://registry.npmjs.org/-/npm/v1/security/advisories/bulk unreachable' >&2",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error A complete log of this run can be found in: [path] / npm error audit endpoint https://registry.npmjs.org/-/npm/v1/security/advisories/bulk unreachable\n`,
      );
      expect(result.stderr).not.toContain("/home/runner");
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish redacts Windows absolute paths with spaces in unstructured npm output",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, [
        "printf '%s\\n' 'npm error A complete log of this run can be found in: C:\\Users\\runner user\\.npm\\_logs\\debug-0.log' >&2",
      ]);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1): npm error A complete log of this run can be found in: [path]\n`,
      );
      expect(result.stderr).not.toContain("C:\\Users");
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease(
  "publish leaves fallback detail empty when npm is silent",
  async () => {
    await withRegistry(async (server, bin) => {
      failingNpm(bin, []);
      const result = await runTool("publish", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: publish failed for ${nativeTarget(keys[0]!).package}: no npm error code (exit 1)\n`,
      );
      expect(result.calls).toHaveLength(1);
    });
  },
);

posixRelease("publish refuses an unexpected registry status", async () => {
  await withRegistry(async (server, bin) => {
    server.status = 503;
    const result = await runTool("publish", server.url, bin, server.tagsFile);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("registry HTTP 503");
    expect(result.calls).toEqual([]);
  });
});

posixRelease(
  "promote writes the five tags in native target order and confirms them",
  async () => {
    await withRegistry(async (server, bin) => {
      const result = await runTool("promote", server.url, bin, server.tagsFile);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(result.calls).toEqual(
        keys.map(
          (key) =>
            `dist-tag add ${nativeTarget(key).package}@${version} latest`,
        ),
      );
    });
  },
);

posixRelease(
  "promote refuses a downgrade on one platform package before any tag write",
  async () => {
    await withRegistry(async (server, bin) => {
      const tags = Object.fromEntries(
        keys.map((key, index) => [
          `${nativeTarget(key).package}\nlatest`,
          index === 2 ? "99.0.0" : "0.0.1",
        ]),
      );
      writeFileSync(server.tagsFile, JSON.stringify(tags));
      const result = await runTool("promote", server.url, bin, server.tagsFile);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        `native package: platform packages: refusing to downgrade latest for ${nativeTarget(keys[2]!).package}\n`,
      );
      expect(result.calls).toEqual([]);
    });
  },
);
