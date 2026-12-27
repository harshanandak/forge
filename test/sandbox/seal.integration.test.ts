import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";
import { cloneFixture } from "./git-fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
const cli = fileURLToPath(new URL("forge-sandbox.mjs", sandboxUrl));
const launcher = fileURLToPath(
  new URL("../../dist/bin/forge.js", import.meta.url),
);
setDefaultTimeout(30_000);
afterEach(cleanFixtures);

function builtLauncher(box: ReturnType<typeof fixture>, before = "") {
  writeFileSync(
    join(box.bin, "forge"),
    "#!/bin/sh\n" +
      before +
      '\nexec "' +
      box.node +
      '" "' +
      launcher +
      '" "$@"\n',
    { mode: 0o755 },
  );
}

function seal(
  box: ReturnType<typeof fixture>,
  env = {},
  setup = "",
  killed = false,
) {
  const boot =
    shim +
    `const roots = ["/etc/environment", "/etc/profile", "/etc/bash.bashrc", "/etc/gitconfig", "/usr/local/etc/gitconfig",
    "/etc/profile.d", "/etc/environment.d", "/run/environment.d",
    "/usr/local/lib/environment.d", "/usr/lib/environment.d"];
    const mapped=p=>typeof p==="string"&&roots.some(root=>p===root||p.startsWith(root+"/"));
    const at=p=>mapped(p)?${JSON.stringify(box.dir)}+p:p;
    const lstat=fs.lstatSync; fs.lstatSync=(p,...args)=>{const stat=lstat(at(p),...args);if(mapped(p))stat.uid=0;return stat;};
    const open=fs.openSync; fs.openSync=(p,...args)=>open(at(p),...args);
    const list=fs.readdirSync; fs.readdirSync=(p,...args)=>list(at(p),...args);
    const real=fs.realpathSync.native; fs.realpathSync.native=(p,...args)=>mapped(p)?p:real(p,...args); syncBuiltinESMExports();`;
  const imports = [boot, setup]
    .filter(Boolean)
    .flatMap((source) => [
      "--import",
      "data:text/javascript," + encodeURIComponent(source),
    ]);
  const result = box.runNode(
    [...imports, cli, "seal", "--manifest", box.manifestPath],
    env,
  );
  expect(result.stderr).toBe("");
  if (killed) {
    expect(result.signal).toBe("SIGKILL");
    return { status: result.status, output: { ok: false } };
  }
  expect(result.stdout).not.toContain(marker);
  expect(result.stdout).not.toContain(box.dir);
  const output = JSON.parse(result.stdout) as {
    ok: boolean;
    code?: string;
    message?: string;
    sealed?: boolean;
    findings?: { kind: string; path: string; count: number }[];
  };
  return { status: result.status, output };
}

function refusal(
  box: ReturnType<typeof fixture>,
  kind: string,
  path: string,
  env = {},
  setup = "",
) {
  expect(seal(box, env, setup)).toEqual({
    status: 20,
    output: {
      ok: false,
      code: "SANDBOX_STATE_PRESENT",
      findings: [{ kind, path, count: 1 }],
    },
  });
}

const shim =
  'import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";';

function recordProbe(
  box: ReturnType<typeof fixture>,
  extra = "",
  name = "forge",
) {
  const logged = join(box.bin, "invoked");
  writeFileSync(
    join(box.bin, name),
    '#!/bin/sh\n: > "' +
      logged +
      '"\n' +
      extra +
      '\nprintf \'%s\\n\' \'{"ok":false,"error":{"code":"ACCOUNT_UNBOUND"}}\'\nexit 1\n',
    { mode: 0o755 },
  );
  return logged;
}

linux(
  "seal accepts a boot-only image and rejects invalid manifest input",
  () => {
    const box = fixture();
    expect(seal(box)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
    writeFileSync(box.manifestPath, "{}");
    expect(seal(box)).toEqual({
      status: 40,
      output: { ok: false, code: "SANDBOX_MANIFEST_INVALID" },
    });
  },
);

linux("seal accepts a guarded checkout with separate Git metadata", () => {
  const box = cloneFixture();
  builtLauncher(box);
  expect(seal(box)).toEqual({ status: 0, output: { ok: true, sealed: true } });
  const metadata = join(box.dir, "metadata");
  renameSync(box.common, metadata);
  writeFileSync(box.common, "gitdir: " + metadata + "\n");
  expect(seal(box)).toEqual({ status: 0, output: { ok: true, sealed: true } });
  expect(readdirSync(box.home)).toEqual([]);
});

linux("seal refuses a checkout with no reviewed commit", () => {
  const box = cloneFixture();
  const { url, dir, cloneAt } = box.manifest.repo;
  writeFileSync(
    box.manifestPath,
    JSON.stringify({ ...box.manifest, repo: { url, dir, cloneAt } }),
  );
  const invoked = recordProbe(box);
  refusal(box, "git:COMMIT_MISMATCH", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses changes to the reviewed tree and another HEAD", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  writeFileSync(join(box.repo, "untracked"), marker);
  refusal(box, "git:CHECKOUT_DIRTY", "[checkout]");
  box.git(box.repo, "add", "untracked");
  refusal(box, "git:CHECKOUT_DIRTY", "[checkout]");
  box.git(
    box.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Move HEAD",
  );
  refusal(box, "git:COMMIT_MISMATCH", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses Git inspection warnings", () => {
  const box = cloneFixture();
  recordProbe(box);
  for (const operation of ["status", "rev-parse"]) {
    const setup = `import child from "node:child_process"; import {syncBuiltinESMExports} from "node:module";
      const spawn=child.spawnSync; child.spawnSync=(name,args,options)=>{const result=spawn(name,args,options);
      if(name==="git"&&args.includes(${JSON.stringify(operation)})) result.stderr=Buffer.from("fixture warning");
      return result;}; syncBuiltinESMExports();`;
    refusal(box, "git:UNINSPECTABLE", "[checkout]", {}, setup);
  }
});

linux("seal refuses Git settings that can hide checkout changes", () => {
  for (const [key, value] of [
    ["core.filemode", "false"],
    ["core.ignorecase", "true"],
  ] as const) {
    const box = cloneFixture();
    recordProbe(box);
    box.git(box.repo, "config", key, value);
    refusal(box, "git:config", "[git common dir]/config");
    box.git(
      box.repo,
      "config",
      "--add",
      key,
      value === "true" ? "false" : "true",
    );
    refusal(box, "git:config", "[git common dir]/config");
  }
});

linux(
  "seal accepts the Git configuration written by a fresh default clone",
  () => {
    const box = cloneFixture();
    expect(box.git(box.repo, "config", "--get", "core.filemode")).toBe("true");
    builtLauncher(box);
    expect(seal(box)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
  },
);

linux("seal refuses Git config files writable by another user", () => {
  for (const [file, label] of [
    [".git/config", "[git common dir]/config"],
    [".git/config.worktree", "[git common dir]/config.worktree"],
  ] as const) {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    const path = join(box.repo, file);
    if (!existsSync(path)) writeFileSync(path, "");
    chmodSync(path, 0o664);
    refusal(box, "git:config-untrusted", label);
    expect(existsSync(invoked)).toBe(false);
  }
});

linux("seal refuses Git replacement refs even when they are packed", () => {
  const box = cloneFixture();
  recordProbe(box);
  const head = box.git(box.repo, "rev-parse", "HEAD");
  const tree = box.git(box.repo, "rev-parse", "HEAD^{tree}");
  const replacement = box.git(
    box.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit-tree",
    tree,
    "-m",
    "Replacement fixture",
  );
  box.git(box.repo, "update-ref", "refs/replace/" + head, replacement);
  box.git(box.repo, "pack-refs", "--all");
  refusal(box, "git:replace-refs", "[checkout]");
});

linux("seal refuses submodule markers in the tree and Git metadata", () => {
  for (const file of [".gitmodules", ".git/modules/fixture/config"]) {
    const box = cloneFixture();
    recordProbe(box);
    if (file === ".gitmodules") writeFileSync(join(box.repo, file), "");
    else {
      mkdirSync(join(box.common, "modules", "fixture"), { recursive: true });
      writeFileSync(join(box.repo, file), "");
    }
    refusal(box, "git:submodules", "[checkout]");
  }
});

linux("seal disables system attributes in every Git probe", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  const setup = `import child from "node:child_process"; import {syncBuiltinESMExports} from "node:module";
    const spawn=child.spawnSync;
    child.spawnSync=(file,args,options)=>{
      if(file==="git"&&options.env?.GIT_ATTR_NOSYSTEM!=="1") throw new Error("System attributes enabled");
      return spawn(file,args,options);
    }; syncBuiltinESMExports();`;
  expect(seal(box, {}, setup)).toEqual({
    status: 0,
    output: { ok: true, sealed: true },
  });
  expect(existsSync(invoked)).toBe(true);
});

linux("seal refuses local Git attributes that normalize tracked bytes", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  const file = join(box.repo, "sample.txt");
  writeFileSync(file, "key=$Id$\n");
  box.git(box.repo, "add", "sample.txt");
  box.git(
    box.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Reviewed sample",
  );
  box.manifest.repo.commit = box.git(box.repo, "rev-parse", "HEAD");
  writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
  writeFileSync(join(box.common, "info", "attributes"), "sample.txt ident\n");
  writeFileSync(file, `key=$Id: ${marker} $\n`);
  box.git(box.repo, "add", "sample.txt");
  expect(box.git(box.repo, "status", "--porcelain")).toBe("");
  refusal(box, "git:attributes", "[git common dir]/info/attributes");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses writable Git info directories and attributes files", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  const info = join(box.common, "info");
  chmodSync(info, 0o775);
  refusal(box, "git:attributes-untrusted", "[git common dir]/info");
  chmodSync(info, 0o755);
  const attributes = join(info, "attributes");
  writeFileSync(attributes, "");
  chmodSync(attributes, 0o664);
  refusal(box, "git:attributes-untrusted", "[git common dir]/info/attributes");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses conversion rules in reviewed .gitattributes", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  writeFileSync(join(box.repo, ".gitattributes"), "*.yaml ident\n");
  box.git(box.repo, "add", ".gitattributes");
  box.git(
    box.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Reviewed attributes",
  );
  box.manifest.repo.commit = box.git(box.repo, "rev-parse", "HEAD");
  writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
  refusal(box, "git:attributes", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses a committed gitlink without submodule metadata", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  const target = box.git(box.repo, "rev-parse", "HEAD");
  box.git(
    box.repo,
    "update-index",
    "--add",
    "--cacheinfo",
    "160000," + target + ",nested",
  );
  box.git(
    box.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Gitlink fixture",
  );
  mkdirSync(join(box.repo, "nested"));
  box.manifest.repo.commit = box.git(box.repo, "rev-parse", "HEAD");
  writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
  refusal(box, "git:submodules", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux(
  "seal refuses a dangling checkout symlink in boot and image modes",
  () => {
    const box = fixture();
    symlinkSync(join(box.dir, "missing"), box.repo);
    for (const cloneAt of ["boot", "image"]) {
      box.manifest.repo.cloneAt = cloneAt;
      writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
      refusal(box, "sandbox:checkout", "[checkout]");
    }
    box.manifest.repo.cloneAt = "boot";
    box.manifest.repo.dir += "/";
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    refusal(box, "sandbox:checkout", "[checkout]");
  },
);

linux("seal refuses NUL bytes in startup text", () => {
  const box = fixture();
  mkdirSync(join(box.dir, "etc"));
  writeFileSync(join(box.dir, "etc", "environment"), "LANG=C\0\n");
  refusal(box, "sandbox:environment-uninspectable", "[persistent environment]");
});

linux("seal refuses when the Git index can conceal modified files", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  const file = ".forge/config.yaml";
  box.git(box.repo, "update-index", "--assume-unchanged", file);
  writeFileSync(join(box.repo, file), marker);
  refusal(box, "git:CHECKOUT_DIRTY", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux(
  "seal propagates Git account files, include markers and config sidecars as refusals",
  () => {
    for (const [file, contents, kind, label] of [
      [
        "forge/accounts.applied.json",
        "{}",
        "forge:account-file",
        "/forge/accounts.applied.json",
      ],
      [
        "config.worktree",
        "# forge accounts owned include\n",
        "forge:account-include",
        "/config.worktree",
      ],
      ["config.lock", "", "git:config-sidecar", ""],
    ] as const) {
      const box = cloneFixture();
      const invoked = recordProbe(box);
      if (file.startsWith("forge/")) mkdirSync(join(box.common, "forge"));
      writeFileSync(join(box.common, file), contents);
      refusal(box, kind, "[git common dir]" + label);
      expect(existsSync(invoked)).toBe(false);
    }
  },
);

linux("seal refuses a writable sibling Git directory without config", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box);
  box.git(box.repo, "worktree", "add", "--detach", join(box.dir, "sibling"));
  const store = join(box.common, "worktrees", "sibling");
  expect(existsSync(join(store, "config"))).toBe(false);
  expect(existsSync(join(store, "config.worktree"))).toBe(false);
  chmodSync(store, 0o775);
  refusal(box, "git:UNINSPECTABLE", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses unmanaged configuration in a sibling worktree", () => {
  const box = cloneFixture();
  box.git(box.repo, "worktree", "add", "--detach", join(box.dir, "sibling"));
  writeFileSync(
    join(box.common, "worktrees", "sibling", "config"),
    "[credential]\n helper = store\n",
  );
  const invoked = recordProbe(box);
  refusal(box, "git:config", "[git worktrees]/config");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses external Git stores with untrusted path components", () => {
  const box = cloneFixture();
  const parent = join(box.dir, "external");
  mkdirSync(parent);
  const metadata = join(parent, "metadata");
  renameSync(box.common, metadata);
  const invoked = recordProbe(box);
  const alias = join(box.dir, "alias");
  symlinkSync(parent, alias);
  writeFileSync(box.common, "gitdir: " + join(alias, "metadata") + "\n");
  refusal(box, "git:UNINSPECTABLE", "[checkout]");
  writeFileSync(box.common, "gitdir: " + metadata + "\n");
  chmodSync(parent, 0o777);
  refusal(box, "git:UNINSPECTABLE", "[checkout]");
  expect(existsSync(invoked)).toBe(false);
});

linux(
  "seal never launches the account check when Git preflight refuses",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    box.git(box.repo, "config", "include.path", "outside");
    refusal(box, "git:config", "[git common dir]/config");
    expect(existsSync(invoked)).toBe(false);
  },
);

linux(
  "seal refuses when a launcher writes checkout state and reports unbound",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box, ": > unexpected-file");
    refusal(box, "guard:CHECKOUT_CHANGED", "[checkout]");
    expect(existsSync(invoked)).toBe(true);
  },
);

linux("seal suppresses launcher output and requires an unbound refusal", () => {
  const box = cloneFixture();
  const probe = join(box.bin, "forge");
  for (const [reply, status, kind] of [
    ['{"ok":true,"error":{"code":"ACCOUNT_UNBOUND"}}', 1, "UNEXPECTED_RESULT"],
    ['{"ok":false,"error":{"code":"ACCOUNT_UNBOUND"}}', 0, "UNEXPECTED_RESULT"],
    [
      '{"ok":false,"error":{"code":"PRIVATE_FIXTURE_CODE"}}',
      1,
      "UNEXPECTED_RESULT",
    ],
    [marker, 1, "INVALID_RESPONSE"],
  ]) {
    writeFileSync(
      probe,
      `#!/bin/sh\nprintf '%s\\n' '${marker}' >&2\nprintf '%s\\n' '${reply}'\nexit ${status}\n`,
      { mode: 0o755 },
    );
    refusal(box, "guard:" + kind, "[checkout]");
  }
  writeFileSync(probe, "#!/missing-fixture-interpreter\n", { mode: 0o755 });
  refusal(box, "guard:UNAVAILABLE", "[checkout]");
  writeFileSync(probe, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
  refusal(box, "guard:UNAVAILABLE", "[checkout]");
});

test.skipIf(process.platform !== "linux" || process.getuid?.() !== 0)(
  "a root builder can seal a checkout owned by the manifest user",
  () => {
    const box = cloneFixture();
    const invocation = join(box.dir, "effective-identity");
    writeFileSync(invocation, "");
    chmodSync(invocation, 0o666);
    builtLauncher(
      box,
      `{ id -u; id -g; printf '%s\\n' "$@"; } > '${invocation}'`,
    );
    chmodSync(box.dir, 0o755);
    chmodSync(box.bin, 0o755);
    chmodSync(join(box.bin, "forge"), 0o755);
    for (const entry of readdirSync(box.repo, {
      recursive: true,
      withFileTypes: true,
    }))
      chownSync(join(entry.parentPath, entry.name), 65534, 65534);
    chownSync(box.repo, 65534, 65534);
    expect(seal(box)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
    expect(readFileSync(invocation, "utf8").trim().split("\n")).toEqual([
      "65534",
      "65534",
      "accounts",
      "check",
      "--json",
    ]);
  },
);

linux("seal refuses changed startup files before running the launcher", () => {
  const box = cloneFixture();
  writeFileSync(join(box.skeleton, ".profile"), "export LANG=C\n");
  writeFileSync(join(box.home, ".profile"), "export GH_TOKEN=" + marker + "\n");
  const invoked = recordProbe(box);
  refusal(box, "sandbox:state", "[home]");
  expect(existsSync(invoked)).toBe(false);
});

linux("seal refuses launcher aliases and writable launcher ancestors", () => {
  const box = cloneFixture();
  const invoked = recordProbe(box, "", "real-forge");
  const probe = join(box.bin, "forge");
  symlinkSync("real-forge", probe);
  refusal(box, "guard:UNTRUSTED_LAUNCHER", "[launcher]");
  expect(existsSync(invoked)).toBe(false);
  renameSync(probe, join(box.bin, "old-alias"));
  recordProbe(box);
  chmodSync(box.bin, 0o777);
  try {
    refusal(box, "guard:UNTRUSTED_LAUNCHER", "[launcher]");
    expect(existsSync(invoked)).toBe(false);
  } finally {
    chmodSync(box.bin, 0o755);
  }
});

linux(
  "seal refuses checkout aliases and other-writable checkout directories",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    const alias = join(box.dir, "alias");
    symlinkSync(box.repo, alias);
    box.manifest.repo.dir = alias;
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    refusal(box, "sandbox:checkout", "[checkout]");
    expect(existsSync(invoked)).toBe(false);
    box.manifest.repo.dir = box.repo;
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    chmodSync(box.repo, 0o777);
    try {
      refusal(box, "git:UNINSPECTABLE", "[checkout]");
      expect(existsSync(invoked)).toBe(false);
    } finally {
      chmodSync(box.repo, 0o755);
    }
  },
);

linux(
  "seal ignores TMPDIR inside the checkout and cleans the configured launcher's scratch",
  () => {
    const box = cloneFixture();
    const stamp = join(box.bin, "scratch-path");
    box.manifest.launcher.names = ["chosen", "forge"];
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    const invoked = recordProbe(
      box,
      `printf '%s\\n' "$HOME" "$FORGE_DEVICE_ROOT" > '${stamp}'`,
      "chosen",
    );
    expect(seal(box, { TMPDIR: box.repo })).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
    expect(existsSync(invoked)).toBe(true);
    const [scratch = "", device] = readFileSync(stamp, "utf8")
      .trim()
      .split("\n");
    expect(scratch).not.toBe("");
    expect(device).toBe(scratch);
    expect(scratch.startsWith(box.repo + "/")).toBe(false);
    expect(existsSync(scratch)).toBe(false);
  },
);

linux("seal refuses an invalid UTF-8 Git pointer", () => {
  const box = cloneFixture();
  renameSync(box.common, join(box.dir, "metadata"));
  writeFileSync(
    box.common,
    Buffer.concat([Buffer.from("gitdir: /"), Buffer.from([255])]),
  );
  refusal(box, "git:TEXT_INVALID", "[checkout]");
});

linux("seal refuses saved system Git configuration", () => {
  const box = cloneFixture();
  const file = join(box.dir, "system-git-config");
  writeFileSync(file, "[credential]\n helper = store\n");
  const invoked = recordProbe(box);
  const setup =
    shim +
    `const at=p=>p==="/etc/gitconfig"?${JSON.stringify(file)}:p;
  const system=new Set();
  const open=fs.openSync; fs.openSync=(p,...args)=>{const fd=open(at(p),...args);if(p==="/etc/gitconfig")system.add(fd);return fd;};
  const close=fs.closeSync; fs.closeSync=fd=>{system.delete(fd);return close(fd);};
  const fstat=fs.fstatSync; fs.fstatSync=(fd,...args)=>{const stat=fstat(fd,...args);if(system.has(fd))stat.uid=0;return stat;};
  const lstat=fs.lstatSync; fs.lstatSync=(p,...args)=>{const stat=lstat(at(p),...args);if(p==="/etc/gitconfig")stat.uid=0;return stat;};
  syncBuiltinESMExports();`;
  refusal(box, "git:config", "[system git]/gitconfig", {}, setup);
  expect(existsSync(invoked)).toBe(false);
});

linux(
  "seal refuses persistent credential variable names without printing values",
  () => {
    const box = cloneFixture();
    const files = [
      "/etc/environment",
      "/etc/profile.d/fixture.sh",
      "/etc/bash.bashrc",
    ];
    const etc = join(box.dir, "etc");
    mkdirSync(join(etc, "profile.d"), { recursive: true });
    for (const file of files) writeFileSync(join(box.dir, file), "LANG=C\n");
    const invoked = recordProbe(box);
    expect(seal(box).status).toBe(0);
    renameSync(invoked, join(box.bin, "previous-invocation"));
    for (const file of files) {
      const prefix = file === "/etc/environment" ? "" : "export ";
      writeFileSync(join(box.dir, file), `${prefix}GH_TOKEN=${marker}\n`);
      refusal(box, "sandbox:environment", "[persistent environment]");
      writeFileSync(join(box.dir, file), "LANG=C\n");
    }
    chmodSync(join(box.dir, "/etc/profile.d/fixture.sh"), 0o666);
    refusal(
      box,
      "sandbox:environment-uninspectable",
      "[persistent environment]",
    );
    expect(existsSync(invoked)).toBe(false);
  },
);

linux(
  "seal checks state before and after an unbound probe with unchanged checkout",
  () => {
    const box = cloneFixture();
    const approval = (box.manifest.account.approvalFile = join(
      box.dir,
      "approval",
    ));
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    const invoked = recordProbe(box, `touch '${approval}'`);
    writeFileSync(approval, "fixture");
    refusal(box, "sandbox:state", "[approval file]");
    expect(existsSync(invoked)).toBe(false);
    renameSync(approval, join(box.dir, "previous"));
    refusal(box, "sandbox:state", "[approval file]");
    expect(existsSync(invoked)).toBe(true);
  },
);

linux(
  "seal rechecks the home after an unbound probe with unchanged checkout",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box, `touch '${join(box.home, marker)}'`);
    refusal(box, "sandbox:state", "[home]");
    expect(existsSync(invoked)).toBe(true);
  },
);

linux(
  "seal rechecks Git after an unbound probe with unchanged checkout metadata",
  () => {
    const box = cloneFixture();
    const bad = join(box.dir, "disallowed-config");
    writeFileSync(bad, "[user]\n email=fixture@example.test\n");
    const invoked = recordProbe(box);
    const setup =
      shim +
      `const open=fs.openSync; fs.openSync=(p,...args)=>open(p===${JSON.stringify(join(box.common, "config"))}&&fs.existsSync(${JSON.stringify(invoked)})?${JSON.stringify(bad)}:p,...args); syncBuiltinESMExports();`;
    refusal(box, "git:config", "[git common dir]/config", {}, setup);
    expect(existsSync(invoked)).toBe(true);
  },
);

linux(
  "seal runs the pinned launcher when its absolute path is replaced",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    const executable = join(box.bin, "forge");
    const replacement = join(box.bin, "replacement");
    const substituted = join(box.bin, "substituted");
    writeFileSync(replacement, `#!/bin/sh\n: > '${substituted}'\nexit 1\n`, {
      mode: 0o755,
    });
    const setup =
      shim +
      `import child from "node:child_process";
    const spawn = child.spawnSync;
    child.spawnSync = (name, args, options) => {
      if (args[0] === "accounts" && args[1] === "check")
        fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(executable)});
      return spawn(name, args, options);
    };
    syncBuiltinESMExports();`;
    expect(seal(box, {}, setup)).toEqual({
      status: 0,
      output: { ok: true, sealed: true },
    });
    expect(existsSync(invoked)).toBe(true);
    expect(existsSync(substituted)).toBe(false);
  },
);

linux(
  "seal refuses a launcher selected from inside the reviewed checkout",
  () => {
    const box = cloneFixture();
    const bin = join(box.repo, "bin");
    mkdirSync(bin);
    const invoked = join(box.dir, "checkout-launcher-invoked");
    writeFileSync(
      join(bin, "forge"),
      `#!/bin/sh\n: > '${invoked}'\nprintf '%s\\n' '{"ok":false,"error":{"code":"ACCOUNT_UNBOUND"}}'\nexit 1\n`,
      { mode: 0o755 },
    );
    box.git(box.repo, "add", "bin/forge");
    box.git(
      box.repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-m",
      "Add checkout-local launcher",
    );
    box.manifest.repo.commit = box.git(box.repo, "rev-parse", "HEAD");
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    recordProbe(box);
    const env = { PATH: bin + ":" + box.env.PATH };
    expect(seal(box, env).status).toBe(0);
    expect(existsSync(invoked)).toBe(false);
    box.manifest.launcher.bin = bin;
    writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
    refusal(box, "guard:UNTRUSTED_LAUNCHER", "[launcher]", env);
    expect(existsSync(invoked)).toBe(false);
  },
);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "seal requires a non-root scratch parent owned by the seal operator",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    const setup =
      shim +
      `import {dirname} from "node:path";
      const roots = new Set();
      for (let p = ${JSON.stringify(box.home)}; !roots.has(p); p = dirname(p))
        roots.add(p);
      const lstat = fs.lstatSync;
      fs.lstatSync = (p,...args) => {
        const stat = lstat(p,...args);
        if (roots.has(p)) stat.uid = 0;
        return stat;
      };
      syncBuiltinESMExports();`;
    refusal(box, "guard:UNTRUSTED_SCRATCH", "[launcher]", {}, setup);
    expect(existsSync(invoked)).toBe(false);
    expect(seal(box).status).toBe(0);
    expect(existsSync(invoked)).toBe(true);
  },
);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "seal refuses a scratch parent replaced after its initial inspection",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    const moved = join(box.dir, "original-home");
    const created = join(box.dir, "scratch-created");
    const setup =
      shim +
      `import child from "node:child_process";
      let inspectedCheckout = false;
      const spawn = child.spawnSync;
      child.spawnSync = (name, args, options) => {
        const result = spawn(name, args, options);
        if (name === "git" && args.includes("status")) inspectedCheckout = true;
        return result;
      };
      const lstat = fs.lstatSync;
      fs.lstatSync = (path, ...args) => {
        const entry = lstat(path, ...args);
        if (inspectedCheckout && path === ${JSON.stringify(box.home)}) {
          inspectedCheckout = false;
          fs.renameSync(path, ${JSON.stringify(moved)});
          fs.mkdirSync(path, { mode: 0o700 });
        }
        return entry;
      };
      const mkdtemp = fs.mkdtempSync;
      fs.mkdtempSync = (...args) => {
        const directory = mkdtemp(...args);
        fs.writeFileSync(${JSON.stringify(created)}, directory);
        return directory;
      };
      syncBuiltinESMExports();`;
    refusal(box, "guard:UNTRUSTED_SCRATCH", "[launcher]", {}, setup);
    expect(existsSync(moved)).toBe(true);
    expect(existsSync(created)).toBe(false);
    expect(existsSync(invoked)).toBe(false);
    expect(readdirSync(box.home)).toEqual([]);
  },
);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "seal refuses and preserves a scratch directory replaced during the probe",
  () => {
    const box = cloneFixture();
    const scratchPath = join(box.dir, "scratch-path");
    const invoked = recordProbe(
      box,
      `printf '%s' "$TMPDIR" > '${scratchPath}'
mv "$TMPDIR" "$TMPDIR.original"
mkdir "$TMPDIR"
printf '%s' '${marker}' > "$TMPDIR/replacement"`,
    );
    refusal(box, "guard:UNTRUSTED_SCRATCH", "[launcher]");
    expect(existsSync(invoked)).toBe(true);
    const scratch = readFileSync(scratchPath, "utf8");
    expect(readFileSync(join(scratch, "replacement"), "utf8")).toBe(marker);
  },
);

for (const layout of ["separate", "linked"] as const)
  linux(
    `seal refuses a launcher in ${layout} Git metadata outside the checkout`,
    () => {
      const box = cloneFixture();
      let metadata = box.common;
      if (layout === "separate") {
        metadata = join(box.dir, "metadata");
        renameSync(box.common, metadata);
        writeFileSync(box.common, "gitdir: " + metadata + "\n");
      } else {
        const linked = join(box.dir, "linked");
        box.git(box.repo, "worktree", "add", "--detach", linked);
        box.manifest.repo.dir = linked;
      }
      const invoked = recordProbe(box);
      const bin = join(metadata, "bin");
      mkdirSync(bin);
      renameSync(join(box.bin, "forge"), join(bin, "forge"));
      box.manifest.launcher.bin = bin;
      writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
      refusal(box, "guard:UNTRUSTED_LAUNCHER", "[launcher]");
      expect(existsSync(invoked)).toBe(false);
    },
  );

linux(
  "seal refuses a launcher descriptor pointing at another absolute path",
  () => {
    const box = cloneFixture();
    const invoked = recordProbe(box);
    recordProbe(box, "", "other-forge");
    const setup =
      shim +
      `const open = fs.openSync;
    fs.openSync = (path, ...args) => open(
      path === ${JSON.stringify(join(box.bin, "forge"))}
        ? ${JSON.stringify(join(box.bin, "other-forge"))} : path,
      ...args,
    );
    syncBuiltinESMExports();`;
    refusal(box, "guard:UNTRUSTED_LAUNCHER", "[launcher]", {}, setup);
    expect(existsSync(invoked)).toBe(false);
  },
);

linux("seal runs the built Node shebang launcher directly", () => {
  const box = cloneFixture();
  const dist = dirname(dirname(launcher));
  const install = join(box.dir, "installed");
  cpSync(dist, join(install, "dist"), { recursive: true });
  cpSync(join(dirname(dist), "package.json"), join(install, "package.json"));
  symlinkSync(
    join(dirname(dist), "node_modules"),
    join(install, "node_modules"),
  );
  box.manifest.launcher.bin = join(install, "dist", "bin");
  box.manifest.launcher.names = ["forge.js"];
  chmodSync(join(box.manifest.launcher.bin, "forge.js"), 0o755);
  writeFileSync(box.manifestPath, JSON.stringify(box.manifest));
  const diagnostic = join(box.dir, "launcher-diagnostic");
  const setup =
    shim +
    `import child from "node:child_process";
    const spawn = child.spawnSync;
    child.spawnSync = (path, args, options) => {
      const accountCheck = args[0] === "accounts" && args[1] === "check";
      if (accountCheck)
        options.env.PATH = ${JSON.stringify(dirname(box.node) + ":")} + options.env.PATH;
      const result = spawn(path, args, options);
      if (accountCheck)
        fs.writeFileSync(${JSON.stringify(diagnostic)}, result.stderr ?? "");
      return result;
    };
    syncBuiltinESMExports();`;
  const result = seal(box, {}, setup);
  expect(
    result,
    existsSync(diagnostic) ? readFileSync(diagnostic, "utf8") : "",
  ).toEqual({
    status: 0,
    output: { ok: true, sealed: true },
  });
});

linux("seal explains a separate store named .git", () => {
  const box = cloneFixture();
  const store = join(box.dir, "store");
  mkdirSync(store);
  box.git(box.repo, "init", "--separate-git-dir", join(store, ".git"));
  refusal(box, "git:SEPARATE_DOT_GIT_UNSUPPORTED", "[checkout]");
});

linux("seal reports the minimum version for old Git", () => {
  const box = cloneFixture();
  writeFileSync(
    join(box.bin, "git"),
    '#!/bin/sh\necho "git version 2.41.9"\n',
    { mode: 0o755 },
  );
  const setup =
    shim +
    `import child from "node:child_process";
    const spawn = child.spawnSync;
    child.spawnSync = (name,args,options) => {
      if (name === "git") options.env = {...options.env, PATH: process.env.PATH};
      return spawn(name,args,options);
    };
    syncBuiltinESMExports();`;
  expect(seal(box, { PATH: box.bin + ":" + process.env.PATH }, setup)).toEqual({
    status: 30,
    output: {
      ok: false,
      code: "SANDBOX_PREREQUISITE_MISSING",
      message: "Git 2.42 or newer is required",
    },
  });
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "seal explains interrupted scratch creation without deleting the folder",
  () => {
    const box = cloneFixture();
    builtLauncher(box);
    const setup =
      shim +
      `const create = fs.mkdtempSync;
      fs.mkdtempSync = (prefix, ...args) => {
        const path = create(prefix, ...args);
        if (prefix.includes("forge-sandbox-seal-")) process.kill(process.pid, "SIGKILL");
        return path;
      };
      syncBuiltinESMExports();`;
    expect(seal(box, {}, setup, true).status).toBeNull();
    const [name] = readdirSync(box.home);
    if (!name) throw new Error("Missing interrupted scratch directory");
    refusal(
      box,
      "sandbox:state",
      `[home]/${name} (remove by hand once no seal is running)`,
    );
    expect(existsSync(join(box.home, name))).toBe(true);
  },
);

linux("seal reclaims killed scratch while preserving a live seal", () => {
  const box = cloneFixture();
  builtLauncher(box);
  const stamp = join(box.dir, "live");
  const setup =
    shim +
    `import child from "node:child_process";
    const spawn = child.spawnSync;
    child.spawnSync = (name,args,options) => {
      if (name === "/proc/self/fd/3") {
        const path = options.env.TMPDIR;
        const nested = spawn(process.execPath, [...process.execArgv.slice(0,2), ...process.argv.slice(1)], {timeout: 3000});
        fs.writeFileSync(${JSON.stringify(stamp)}, JSON.stringify([nested.status,path,fs.existsSync(path)]));
        process.kill(process.pid, "SIGKILL");
      }
      return spawn(name,args,options);
    };
    syncBuiltinESMExports();`;
  const killed = seal(box, {}, setup, true);
  expect(killed.status).toBeNull();
  const [status, path, live] = JSON.parse(readFileSync(stamp, "utf8")) as [
    number,
    string,
    boolean,
  ];
  expect([status, live]).toEqual([process.getuid?.() === 0 ? 0 : 20, true]);
  expect(existsSync(path)).toBe(true);
  symlinkSync(box.repo, join(path, "link"));
  const moved = path + "-original";
  renameSync(path, moved);
  symlinkSync(moved, path);
  const blocked = process.getuid?.() === 0 ? 0 : 20;
  expect(seal(box).status).toBe(blocked);
  expect(existsSync(join(moved, ".seal-owner"))).toBe(true);
  rmSync(path);
  cpSync(moved, path, { recursive: true });
  expect(seal(box).status).toBe(blocked);
  expect(existsSync(join(path, ".seal-owner"))).toBe(true);
  rmSync(path, { recursive: true });
  renameSync(moved, path);
  expect(seal(box).status).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(box.common)).toBe(true);
});
