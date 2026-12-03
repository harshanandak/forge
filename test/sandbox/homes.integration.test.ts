import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { cleanFixtures, fixture, sandboxUrl } from "./fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const script =
  'import {sandboxUser,scanHomes} from "' +
  sandboxUrl +
  'homes.mjs"; const user=sandboxUser(process.argv[1]); if (!user) process.exit(1); const findings=[]; scanHomes(process.env.HOME,user.home,findings); console.log(JSON.stringify(findings));';

linux(
  "home scan detects saved state in invoking and real passwd homes",
  () => {
    const { home, runNode } = fixture();
    writeFileSync(join(home, ".profile"), "");
    for (const name of [".netrc", ".gitconfig", ".config"])
      mkdirSync(join(home, name));
    const user = userInfo();
    const entry = mkdtempSync(join(user.homedir, "forge-seal-passwd-"));
    try {
      const result = runNode([
        "--input-type=module",
        "-e",
        script,
        user.username,
      ]);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain(user.homedir);
      const paths = (JSON.parse(result.stdout) as { path: string }[]).map(
        ({ path }) => path,
      );
      for (const name of [".netrc", ".gitconfig", ".config"])
        expect(paths).toContain("[home]/" + name);
      expect(paths).toContain("[manifest home]/" + basename(entry));
      expect(paths).not.toContain("[home]/.profile");
    } finally {
      rmSync(entry, { recursive: true });
    }
  },
  30_000,
);

linux(
  "passwd resolution ignores callers' PATH shims",
  () => {
    const { bin, dir, env, runNode } = fixture();
    const fakeHome = join(dir, "fake-home");
    mkdirSync(fakeHome);
    mkdirSync(join(fakeHome, ".forge"));
    writeFileSync(
      join(bin, "getent"),
      "#!/bin/sh\nprintf '%s\\n' 'nobody:x:65534:65534::" +
        fakeHome +
        ":/bin/false'\n",
      { mode: 0o755 },
    );
    const result = runNode(["--input-type=module", "-e", script, "nobody"], {
      PATH: bin + ":" + env.PATH,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("[]");
  },
  30_000,
);
