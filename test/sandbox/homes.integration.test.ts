import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const script =
  'import {sandboxUser,scanHomes} from "' +
  sandboxUrl +
  'homes.mjs"; const user=sandboxUser(process.argv[1]); if (!user) process.exit(1);' +
  "const findings=[]; scanHomes(process.env.HOME,user.home,findings,process.argv[2]); console.log(JSON.stringify(findings));";

type Finding = { kind: string; path: string; count: number };
function scan(
  box: ReturnType<typeof fixture>,
  user = "nobody",
  env: Record<string, string> = {},
  skeleton = box.skeleton,
) {
  const result = box.runNode(
    ["--input-type=module", "-e", script, user, skeleton],
    env,
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.includes(box.dir)).toBe(false);
  expect(result.stdout.includes(marker)).toBe(false);
  return JSON.parse(result.stdout) as Finding[];
}

const unexpected = (count: number) => [
  { kind: "sandbox:state", path: "[home]", count },
];

linux(
  "startup files must be byte-identical to their trusted skeleton",
  () => {
    const box = fixture();
    const profile = join(box.home, ".profile");
    const reference = join(box.skeleton, ".profile");
    writeFileSync(reference, "export LANG=C\n");
    writeFileSync(profile, "export LANG=C\n");
    expect(scan(box)).toEqual([]);
    writeFileSync(profile, "export GH_TOKEN=" + marker + "\n");
    expect(scan(box)).toEqual(unexpected(1));
    writeFileSync(profile, "export LANG=C\n");
    chmodSync(reference, 0o666);
    expect(scan(box)).toEqual(unexpected(1));
  },
  30_000,
);

linux(
  "home scan refuses nonregular startup files and missing or untrusted skeletons",
  () => {
    const box = fixture();
    writeFileSync(join(box.skeleton, ".profile"), "");
    mkdirSync(join(box.home, ".profile"));
    symlinkSync(join(box.skeleton, ".profile"), join(box.home, ".bashrc"));
    mkdirSync(join(box.home, marker));
    expect(scan(box)).toEqual(unexpected(3));
    const rejected = [
      { kind: "sandbox:skeleton", path: "[skeleton]", count: 1 },
    ];
    expect(scan(box, "nobody", {}, "")).toEqual(rejected);
    expect(scan(box, "nobody", {}, box.home)).toEqual(rejected);
    chmodSync(box.skeleton, 0o777);
    expect(scan(box)).toEqual(rejected);
  },
  30_000,
);

linux(
  "home scan uses the real passwd home and emits only its constant label and count",
  () => {
    const box = fixture();
    const user = userInfo();
    const count = () =>
      scan(box, user.username).find(({ path }) => path === "[manifest home]")
        ?.count ?? 0;
    const before = count();
    const entry = mkdtempSync(join(user.homedir, marker + "-"));
    try {
      expect(count()).toBe(before + 1);
    } finally {
      rmSync(entry, { recursive: true });
    }
  },
  30_000,
);

linux(
  "passwd resolution ignores callers' PATH shims",
  () => {
    const box = fixture();
    const fakeHome = join(box.dir, "fake-home");
    mkdirSync(fakeHome);
    mkdirSync(join(fakeHome, ".forge"));
    writeFileSync(
      join(box.bin, "getent"),
      "#!/bin/sh\nprintf '%s\\n' 'nobody:x:65534:65534::" +
        fakeHome +
        ":/bin/false'\n",
      { mode: 0o755 },
    );
    expect(scan(box, "nobody", { PATH: box.bin + ":" + box.env.PATH })).toEqual(
      [],
    );
  },
  30_000,
);
