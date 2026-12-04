import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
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
  setup = "",
) {
  const result = box.runNode(
    ["--input-type=module", "-e", setup + script, user, skeleton],
    env,
  );
  expect(result.stdout + result.stderr).not.toContain(box.dir);
  expect(result.stdout + result.stderr).not.toContain(marker);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as Finding[];
}

const unexpected = (count: number) => [
  { kind: "sandbox:state", path: "[home]", count },
];
const uninspectableHome = {
  kind: "sandbox:state-uninspectable",
  path: "[home]",
  count: 1,
};
const patchFs =
  'const {createRequire,syncBuiltinESMExports}=await import("node:module");' +
  'const fs=createRequire(import.meta.url)("node:fs"); const open=fs.openSync; const stat=fs.fstatSync;';

linux(
  "home scan refuses a dangling home symlink without disclosing it",
  () => {
    const box = fixture();
    const link = join(box.dir, marker);
    symlinkSync(join(box.dir, "missing"), link);
    expect(scan(box, "nobody", { HOME: link })).toEqual([uninspectableHome]);
  },
  30_000,
);

linux(
  "home scan refuses ancestors writable by another user",
  () => {
    const box = fixture();
    expect(scan(box)).toEqual([]);
    chmodSync(box.dir, 0o777);
    try {
      expect(scan(box)).toEqual([uninspectableHome]);
    } finally {
      chmodSync(box.dir, 0o700);
    }
  },
  30_000,
);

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
  "home scan validates the opened skeleton directory after a replacement",
  () => {
    const box = fixture();
    const profile = "export GH_TOKEN=" + marker + "\n";
    writeFileSync(join(box.home, ".profile"), profile);
    writeFileSync(join(box.skeleton, ".profile"), "");
    const replacement = box.skeleton + "-replacement";
    mkdirSync(replacement);
    chmodSync(replacement, 0o777);
    writeFileSync(join(replacement, ".profile"), profile);
    const swap =
      patchFs +
      'fs.openSync=(path,...args)=>{if(path===process.argv[2]){fs.renameSync(path,path+"-old");' +
      'fs.renameSync(path+"-replacement",path);}return open(path,...args);};syncBuiltinESMExports();';
    expect(scan(box, "nobody", {}, box.skeleton, swap)).toEqual([
      { kind: "sandbox:skeleton", path: "[skeleton]", count: 1 },
    ]);
  },
  30_000,
);

linux(
  "home scan validates the owner of the opened reference file",
  () => {
    const box = fixture();
    writeFileSync(
      join(box.home, ".profile"),
      "export GH_TOKEN=" + marker + "\n",
    );
    writeFileSync(join(box.skeleton, ".profile"), "");
    const swap =
      patchFs +
      'let reference; fs.openSync=(path,...args)=>{if(path.startsWith("/proc/self/fd/")&&path.endsWith("/.profile")){' +
      'fs.renameSync(process.argv[2]+"/.profile",process.argv[2]+"/.profile-old");' +
      'fs.copyFileSync(process.env.HOME+"/.profile",path);reference=open(path,...args);return reference;}' +
      "return open(path,...args);};fs.fstatSync=(fd,...args)=>{const result=stat(fd,...args);" +
      "if(fd===reference)result.uid=process.getuid()===10001?10002:10001;return result;};syncBuiltinESMExports();";
    expect(scan(box, "nobody", {}, box.skeleton, swap)).toEqual(unexpected(1));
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
    const box = fixture(tmpdir());
    const user = userInfo();
    const HOME = join(user.homedir, basename(box.dir));
    mkdirSync(join(box.home, marker));
    const fixtureEntries = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const readdir = fs.readdirSync;
      const passwdHome = ${JSON.stringify(user.homedir)};
      const fixtureHome = ${JSON.stringify(box.home)};
      fs.readdirSync = (path, options) =>
        readdir(path === passwdHome ? fixtureHome : path, options);
      syncBuiltinESMExports();
    `;
    expect(
      scan(box, user.username, { HOME }, box.skeleton, fixtureEntries),
    ).toEqual([{ kind: "sandbox:state", path: "[manifest home]", count: 1 }]);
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
