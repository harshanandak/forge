import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MAX_ARTIFACT_BYTES } from "../../../src/blocks/artifact/store.ts";
import { failure, workspace } from "./fixture.ts";

setDefaultTimeout(30_000);

const posix = test.skipIf(process.platform === "win32");
let space: ReturnType<typeof workspace>;
beforeEach(() => {
  space = workspace();
});
afterEach(() => space.close());

const stored = () => join(space.deviceRoot, "artifacts");
const put = async (name: string, content: string | Uint8Array) =>
  space.call("artifact.put", { file: space.file(name, content) });

posix(
  "binary content is stored privately and reported as not scanned",
  async () => {
    const content = randomBytes(200_000);
    const saved = await put("trace.bin", content);
    expect(saved).toMatchObject({
      name: "trace.bin",
      size: content.length,
      mediaType: "application/octet-stream",
      classification: "internal",
      created: true,
      secretScan: "not scanned: binary content",
    });
    const [name] = readdirSync(stored());
    expect(readFileSync(join(stored(), name!)).equals(content)).toBe(true);
    expect(statSync(join(stored(), name!)).mode & 0o777).toBe(0o600);
  },
);

posix(
  "a secret in the file name is refused, even for binary content",
  async () => {
    const name = "gh" + "p_" + "a1B2".repeat(10);
    expect((await failure(put(name, randomBytes(100)))).code).toBe(
      "SECRET_DENIED",
    );
    expect(existsSync(stored())).toBe(false);
  },
);

posix("secret text is refused before anything is stored", async () => {
  const secret = "gh" + "p_" + "a1B2".repeat(10);
  for (const content of [
    `log line\n${secret}\n`,
    "x\n".repeat(120_000) + secret,
  ]) {
    const error = await failure(put("log.txt", content));
    expect(error.code).toBe("SECRET_DENIED");
    expect(JSON.stringify(error)).not.toContain(secret);
  }
  expect(existsSync(stored())).toBe(false);
  expect(await put("ok.txt", "log line\n")).toMatchObject({
    mediaType: "text/plain",
    secretScan: "passed",
  });
});

posix(
  "a declared secret-denied or unknown classification is refused",
  async () => {
    const file = space.file("a.txt", "text");
    const call = (classification: string) =>
      space.call("artifact.put", { file, classification });
    expect((await failure(call("secret-denied"))).code).toBe("SECRET_DENIED");
    expect((await failure(call("private"))).code).toBe("INPUT_INVALID");
    expect(existsSync(stored())).toBe(false);
    expect(await call("team")).toMatchObject({ classification: "team" });
  },
);

posix("a file over the size cap is refused without storing it", async () => {
  const file = space.file("big.bin", "");
  truncateSync(file, MAX_ARTIFACT_BYTES + 1);
  expect((await failure(space.call("artifact.put", { file }))).code).toBe(
    "LIMIT_EXCEEDED",
  );
  expect(existsSync(stored())).toBe(false);
});

posix(
  "a hostile file name is escaped in results and never used as a path",
  async () => {
    const name = 'x\u001b[2J\n"; rm.txt';
    const saved = await put(name, "text");
    expect(saved.name).toBe('x\\u001b[2J\\u000a\\"; rm.txt');
    expect(readdirSync(stored()).join()).toMatch(/^[0-9a-f-]{36}$/);
  },
);

posix("errors do not show the full input path", async () => {
  const file = join(space.base, "absent.txt");
  const missing = await failure(space.call("artifact.put", { file }));
  expect(missing.code).toBe("INPUT_INVALID");
  expect(JSON.stringify(missing)).not.toContain(space.base);
});

test("a cloud-bound project is refused before any local row is written", async () => {
  writeFileSync(
    join(space.root, ".forge/cloud.json"),
    JSON.stringify({
      schema: 1,
      identity: space.id,
      origin: "https://example.com",
      project: "alpha",
    }),
  );
  const error = await failure(put("a.txt", "text"));
  expect(error).toMatchObject({ code: "UNAVAILABLE" });
  expect(error.message).toContain("connected to Forge cloud");
  expect(existsSync(space.deviceRoot)).toBe(false);
});

test("Windows is refused with a clear message before anything is written", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const file = space.file("a.txt", "text");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const error = await failure(space.call("artifact.put", { file }));
    expect(error).toMatchObject({ code: "UNAVAILABLE" });
    expect(error.message).toContain("Windows");
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  expect(existsSync(space.deviceRoot)).toBe(false);
});

test("a dry run is refused", async () => {
  const file = space.file("a.txt", "text");
  const run = space.call("artifact.put", { file }, space.root, true);
  expect((await failure(run)).code).toBe("UNAVAILABLE");
});
