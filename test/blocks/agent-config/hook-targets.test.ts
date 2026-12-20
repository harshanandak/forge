import { expect, setDefaultTimeout, test } from "bun:test";
import {
  isProtectedPath,
  isSessionStartHook,
  resolveHookTargets,
} from "../../../src/blocks/agent-config/hook-targets.ts";

setDefaultTimeout(15_000);

test("session-start recovery recognition is limited to input-only forms", () => {
  for (const command of [
    "forge --hook hook.session-start",
    "forge-next --hook hook.session-start",
    "forge --hook hook.session-start --json",
    "forge --hook hook.session-start < session.json",
  ]) {
    expect(isSessionStartHook(command)).toBe(true);
  }
  for (const command of [
    "forge --hook hook.session-start && cat f",
    "forge --hook hook.session-start > out",
    "forge --hook hook.session-start $(cat f)",
    "forge --hook hook.pre-tool-use",
    "sudo forge --hook hook.session-start",
    "forge --hook hook.session-start <<< '{}'",
    "forge --hook hook.session-start <<EOF\n{}\nEOF",
    "forge --hook hook.session-start << -EOF\n{}\n-EOF\necho x > /other/file\nEOF",
    "forge --hook hook.session-start # <<EOF\necho x > /other/file\nEOF",
    "forge --hook hook.session-start\necho x",
    "printf '%s' '{}' | forge --hook hook.session-start",
    "sed -n '$w /other/file' f | forge --hook hook.session-start",
    "cp a b | forge --hook hook.session-start",
    "echo '{}' > out | forge --hook hook.session-start",
    'printf x\\"; rm x\\" | forge --hook hook.session-start',
    "forge --hook hook.session-start <<EOF\n{}\nEOF\ncat f",
  ]) {
    expect(isSessionStartHook(command)).toBe(false);
  }
});

for (const [a, b, memory] of [
  ["/repo/a", "/repo/b", "/home/u/.codex/memories"],
  ["C:\\repo\\a", "D:\\repo\\b", "C:\\Users\\u\\.codex\\memories"],
] as const) {
  const file = (dir: string, name: string) =>
    dir.replaceAll("\\", "/") + "/" + name;
  const patch = (input: string) =>
    resolveHookTargets("apply_patch", { input }, a);
  const shell = (cmd: string) =>
    resolveHookTargets("exec_command", { cmd, workdir: memory }, a);

  test(
    "absolute patch update reports only the other repository from " + a,
    () => {
      expect(patch("*** Update File: " + b + "/file.ts")).toEqual({
        targets: [file(b, "file.ts")],
        unresolved: false,
        mayWrite: false,
      });
    },
  );
  test(
    "mixed patch reports add, delete and both sides of a move from " + a,
    () => {
      expect(
        patch(
          [
            "*** Begin Patch",
            "*** Add File: new",
            "+*** Delete File: fake",
            "*** Delete File: " + b + "/old",
            "*** Update File: before",
            "*** Move to: " + b + "/after",
            "*** End Patch",
          ].join("\r\n"),
        ),
      ).toEqual({
        targets: [
          file(a, "new"),
          file(b, "old"),
          file(a, "before"),
          file(b, "after"),
        ],
        unresolved: false,
        mayWrite: false,
      });
    },
  );
  test("relative patch header resolves against " + a, () => {
    expect(patch("*** Update File: src/../some file")).toEqual({
      targets: [file(a, "some file")],
      unresolved: false,
      mayWrite: false,
    });
  });
  test("relative redirect denies native memory in " + memory, () => {
    const result = shell("echo x > MEMORY.md");
    expect(result).toEqual({
      targets: [file(memory, "MEMORY.md")],
      unresolved: false,
      mayWrite: false,
    });
    expect(result.targets.some(isProtectedPath)).toBe(true);
  });
  test("tee append denies native memory in " + memory, () => {
    const result = shell("cat a | tee -a MEMORY.md");
    expect(result).toEqual({
      targets: [file(memory, "MEMORY.md")],
      unresolved: false,
      mayWrite: true,
    });
    expect(result.targets.some(isProtectedPath)).toBe(true);
  });
  test("read-only calls allow access in " + memory, () => {
    for (const cmd of [
      "cat MEMORY.md",
      "rg foo",
      "echo 'x > MEMORY.md'",
      "cat a 2>&1",
    ]) {
      expect(shell(cmd)).toEqual({
        targets: [],
        unresolved: false,
        mayWrite: false,
      });
    }
  });
}

test("relative patch without a workdir fails closed", () => {
  expect(resolveHookTargets("apply_patch", "*** Add File: missing")).toEqual({
    targets: [],
    unresolved: true,
    mayWrite: false,
  });
});

test("partial resolution preserves absolute destinations and fails closed", () => {
  expect(
    resolveHookTargets("apply_patch", {
      patch: "*** Update File: /a/x\n*** Move to: y",
    }),
  ).toEqual({ targets: ["/a/x"], unresolved: true, mayWrite: false });
});

test("direct edits resolve profile memory and notebook paths", () => {
  for (const [name, key] of [
    ["Write", "file_path"],
    ["NotebookEdit", "notebook_path"],
    ["replace_file_content", "TargetFile"],
    ["Edit", "path"],
  ] as const) {
    const result = resolveHookTargets(
      name,
      { [key]: "..\\memory\\x" },
      "C:\\u\\.claude_sub2\\projects\\p\\src",
    );
    expect(result.targets).toEqual(["C:/u/.claude_sub2/projects/p/memory/x"]);
    expect(result.targets.some(isProtectedPath)).toBe(true);
  }
  expect(isProtectedPath("/u/.gemini/a/b/memory.md")).toBe(true);
  expect(isProtectedPath("/repo/MEMORY.md")).toBe(false);
});

test("tee and redirects collect distinct quoted outputs across repositories", () => {
  expect(
    resolveHookTargets(
      "Bash",
      { command: 'cat x | tee -a "a b" ../b/y >>out 2>>out' },
      "/repo/a",
    ),
  ).toEqual({
    targets: ["/repo/a/a b", "/repo/b/y", "/repo/a/out"],
    unresolved: false,
    mayWrite: true,
  });
});

test("dynamic redirect and unparsed mutations fail closed", () => {
  for (const command of ["echo x > $file", "sed -i s/x/y/ file", "rm file"]) {
    expect(resolveHookTargets("Shell", { command }, "/a").unresolved).toBe(
      true,
    );
  }
});

test("tee input redirection stays read-only with a relative shell workdir", () => {
  expect(
    resolveHookTargets(
      "run_command",
      { CommandLine: "tee -a x < source", Cwd: "../b" },
      "/repo/a",
    ),
  ).toEqual({ targets: ["/repo/b/x"], unresolved: false, mayWrite: true });
});

test("shell directory changes invalidate later relative writes but preserve known destinations", () => {
  const bash = (command: string) =>
    resolveHookTargets("Bash", { command }, "/repo/a");
  expect(bash("cd /home/u/.codex/memories && echo x > MEMORY.md")).toEqual({
    targets: [],
    unresolved: true,
    mayWrite: false,
  });
  expect(
    bash("echo x > before; pushd ../b; cat a | tee -a relative /absolute"),
  ).toEqual({
    targets: ["/repo/a/before", "/absolute"],
    unresolved: true,
    mayWrite: true,
  });
  expect(bash("cd ../b; echo x > /absolute")).toEqual({
    targets: ["/absolute"],
    unresolved: false,
    mayWrite: false,
  });
});

test("tee and redirects collect distinct literal outputs across repositories", () => {
  expect(
    resolveHookTargets(
      "Bash",
      { command: "cat x | tee -a a-b ../b/y >>out 2>>out" },
      "/repo/a",
    ),
  ).toEqual({
    targets: ["/repo/a/a-b", "/repo/b/y", "/repo/a/out"],
    unresolved: false,
    mayWrite: true,
  });
});

test("escaped, partially quoted and expandable shell destinations fail closed before path normalization", () => {
  for (const destination of [
    "/home/u/.co\\dex/memories/MEMORY.md",
    "$HOME/x",
    'a"b"',
    '"a"b',
    '"a""b"',
    'a"b',
    '"$HOME/x"',
    "\x60pwd\x60/x",
    "*.md",
    "x?",
    "[ab]",
    "~/x",
    "{a,b}",
    "x}",
  ]) {
    for (const prefix of ["echo x > ", "cat x | tee -a "]) {
      expect(
        resolveHookTargets(
          "Bash",
          { command: prefix + destination },
          "/repo/a",
        ),
      ).toEqual({
        targets: [],
        unresolved: true,
        mayWrite: prefix.includes("tee"),
      });
    }
  }
  expect(
    resolveHookTargets(
      "Bash",
      { command: 'cat x | tee -a a"b" ../b/y >>out 2>>out' },
      "/repo/a",
    ),
  ).toEqual({
    targets: ["/repo/b/y", "/repo/a/out"],
    unresolved: true,
    mayWrite: true,
  });
});

test("P2 redirect echo x > /home/u/.co\\dex/memories/MEMORY.md stays unresolved", () => {
  expect(
    resolveHookTargets(
      "Bash",
      { command: "echo x > /home/u/.co\\dex/memories/MEMORY.md" },
      "/repo/a",
    ),
  ).toEqual({ targets: [], unresolved: true, mayWrite: false });
});

test("fully quoted literal filenames resolve for redirects and tee", () => {
  for (const prefix of ["echo x > ", "cat x | tee -a "]) {
    for (const [word, file] of [
      ['"a b"', "a b"],
      ["'x'", "x"],
    ] as const) {
      expect(
        resolveHookTargets("Bash", { command: prefix + word }, "/repo/a"),
      ).toEqual({
        targets: ["/repo/a/" + file],
        unresolved: false,
        mayWrite: prefix.includes("tee"),
      });
    }
  }
});

test("command tee and sudo tee -a x collect destinations after prefixes within each segment", () => {
  const bash = (command: string) =>
    resolveHookTargets("Bash", { command }, "/repo/a");
  const result = bash(
    "printf x | command tee /home/u/.codex/memories/MEMORY.md",
  );
  expect(result).toEqual({
    targets: ["/home/u/.codex/memories/MEMORY.md"],
    unresolved: false,
    mayWrite: true,
  });
  expect(result.targets.some(isProtectedPath)).toBe(true);
  expect(bash("sudo tee -a x")).toEqual({
    targets: ["/repo/a/x"],
    unresolved: false,
    mayWrite: true,
  });
  expect(
    bash(
      'env X=1 tee y; cat input && command /usr/bin/tee "a b" $HOME/x || cat other',
    ),
  ).toEqual({
    targets: ["/repo/a/y", "/repo/a/a b"],
    unresolved: true,
    mayWrite: true,
  });
});

const runShell = (command: string) =>
  resolveHookTargets("Bash", command, "/repo/a");
const protectedFile = "/home/u/.codex/memories/MEMORY.md";

for (const [command, unresolved] of [
  ["printf x | dd of=target.txt", false],
  ["cp a x", true],
  ["mv a x", true],
] as const) {
  test(command + " keeps target resolution and marks mayWrite", () => {
    expect(runShell(command)).toEqual({
      targets: [],
      unresolved,
      mayWrite: true,
    });
  });
}

for (const command of ["cat f", "grep x f", "rg x", "sed -n 1p f", "echo hi"]) {
  test(command + " remains classified read-only", () => {
    expect(runShell(command)).toEqual({
      targets: [],
      unresolved: false,
      mayWrite: false,
    });
  });
}

for (const [command, mayWrite] of [
  ["git status", false],
  ["git diff", false],
  ["git diff --output out", true],
  ["git commit -m x", true],
  ["git push", true],
  ["find .", false],
  ["find . -delete", true],
  ["find . -exec rm {} \\;", true],
] as const) {
  test(command + " classifies executable write capability", () => {
    expect(runShell(command).mayWrite).toBe(mayWrite);
  });
}

for (const command of ["printf x | command tee", '"tee"', "'/usr/bin/tee'"]) {
  test(command + " identifies protected memory writes", () => {
    const result = runShell(command + " " + protectedFile);
    expect(result).toEqual({
      targets: [protectedFile],
      unresolved: false,
      mayWrite: true,
    });
    expect(result.targets.some(isProtectedPath)).toBe(true);
  });
}

for (const command of [
  "sudo tee -a x",
  "env X=1 tee x",
  "/usr/bin/tee x",
  "sudo -u user command -p env -i -u NAME X=1 tee x",
]) {
  test(command + " resolves a relative output", () => {
    expect(runShell(command)).toEqual({
      targets: ["/repo/a/x"],
      unresolved: false,
      mayWrite: true,
    });
  });
}

for (const command of [
  "cat tee " + protectedFile,
  "grep tee MEMORY.md",
  "echo tee MEMORY.md",
  "rg tee " + protectedFile,
  "command -v tee",
  "env X=1 cat tee x",
]) {
  test(command + " stays read-only", () => {
    expect(runShell(command)).toEqual({
      targets: [],
      unresolved: false,
      mayWrite: false,
    });
  });
}

for (const command of [
  "sudo cd /x && echo y > rel",
  "command cd /home/u/.codex/memories; echo x > MEMORY.md",
  "env --chdir=/home/u/.codex/memories tee MEMORY.md",
  "env -C /home/u/.codex/memories tee MEMORY.md",
  "env --chdir /x tee rel",
  "env -C/x tee rel",
]) {
  test(command + " leaves relative writes unresolved", () => {
    expect(runShell(command)).toEqual({
      targets: [],
      unresolved: true,
      mayWrite: command.includes("tee"),
    });
  });
}

test("protected memory directories require a complete path component", () => {
  for (const path of [
    "/home/u/.codex/memories",
    "/u/.claude/projects/p/memory",
    "/u/.gemini/a/memory",
  ]) {
    expect(isProtectedPath(path)).toBe(true);
    expect(isProtectedPath(path + "-backup/x")).toBe(false);
  }
});

for (const wrapper of [
  "timeout 5",
  "timeout -s TERM -k 2s 5s",
  "nice -n 3",
  "nohup",
  "stdbuf -oL -e 0",
  "time -p",
  "exec",
  "sudo -u user /usr/bin/timeout -- 5 env X=1",
]) {
  test(
    wrapper + " tee " + protectedFile + " identifies a protected write",
    () => {
      expect(runShell(wrapper + " tee " + protectedFile)).toEqual({
        targets: [protectedFile],
        unresolved: false,
        mayWrite: true,
      });
    },
  );
}

test("unknown executables keep tee in argument position", () => {
  expect(runShell("unknown 5 tee " + protectedFile)).toEqual({
    targets: [],
    unresolved: false,
    mayWrite: true,
  });
});

for (const prefix of ["env -C /tmp", "sudo -D /tmp"]) {
  for (const separator of [";", " &&", " ||", " |"]) {
    const command = prefix + " true" + separator + " echo x > report.txt";
    test(command + " resolves against the parent workdir", () => {
      expect(runShell(command)).toEqual({
        targets: ["/repo/a/report.txt"],
        unresolved: false,
        mayWrite: false,
      });
    });
  }
  test(prefix + " invalidates only its own relative tee destination", () => {
    expect(runShell(prefix + " tee local; tee report.txt")).toEqual({
      targets: ["/repo/a/report.txt"],
      unresolved: true,
      mayWrite: true,
    });
  });
  test(prefix + " preserves an unknown parent directory after cd", () => {
    expect(runShell("cd /x; " + prefix + " true; echo x > report.txt")).toEqual(
      { targets: [], unresolved: true, mayWrite: false },
    );
  });
}

test("env -C /tmp true > report.txt redirects in the parent workdir", () => {
  expect(runShell("env -C /tmp true > report.txt")).toEqual({
    targets: ["/repo/a/report.txt"],
    unresolved: false,
    mayWrite: false,
  });
});

test("env -C /tmp tee out > report.txt resolves only the parent redirect", () => {
  expect(runShell("env -C /tmp tee out > report.txt")).toEqual({
    targets: ["/repo/a/report.txt"],
    unresolved: true,
    mayWrite: true,
  });
});

for (const command of [
  "if true; then tee /home/u/.codex/memories/MEMORY.md; fi",
  "while true; do tee x; done",
  "! tee x",
  "time tee x",
  "(tee x)",
  "{ tee x; }",
  "echo $(tee x)",
  'echo "$(tee x)"',
  "echo `tee x`",
  "cat <(tee x)",
  "cat >(tee x)",
  "cat <<EOF\nx\nEOF",
  "t\\ee " + protectedFile,
  "t''ee x",
  "$CMD x",
  "env -S 'tee x'",
  "env -S'tee x'",
  "env --split-string 'tee x'",
  "env --split-string='tee x'",
  "sudo --unknown role tee x",
  "sudo -u $USER_AND_COMMAND x",
  "time -pretend tee x",
  "env --unknown role tee x",
  "nice --unknown value tee x",
  "sed -i s/a/b/ M",
  "sed --in-place s/a/b/ M",
  "sed --in-place=.bak s/a/b/ M",
]) {
  test(command + " fails closed on unmodelled shell syntax or writes", () => {
    expect(runShell(command).unresolved).toBe(true);
  });
}

for (const command of [
  'echo "if true; then tee x; fi"',
  "echo '$(tee x)'",
  "sed -n 1p MEMORY.md",
  "sed s/a/b/ MEMORY.md",
  "env --help",
  "env --version tee x",
]) {
  test(command + " has no shell writes", () => {
    expect(runShell(command)).toEqual({
      targets: [],
      unresolved: false,
      mayWrite: false,
    });
  });
}

for (const command of [
  "time -p tee x",
  "sudo --role=r tee x",
  "sudo --role r tee x",
  ...["r", "t", "u", "g", "h", "p", "C"].map(
    (option) => "sudo -" + option + " 3 tee x",
  ),
]) {
  test(command + " reaches the tee operand", () => {
    expect(runShell(command)).toEqual({
      targets: ["/repo/a/x"],
      unresolved: false,
      mayWrite: true,
    });
  });
}

for (const command of [
  "time -o out.txt ls",
  "time -oout.txt ls",
  "time --output out.txt ls",
  "time --output=out.txt ls",
  "env --help > out.txt",
]) {
  test(command + " writes the output file", () => {
    expect(runShell(command)).toEqual({
      targets: ["/repo/a/out.txt"],
      unresolved: false,
      mayWrite: false,
    });
  });
}

test("env -C child cd preserves the parent directory including unknown state", () => {
  const command = "env -C /tmp cd /x; echo x > report.txt";
  expect(runShell(command)).toEqual({
    targets: ["/repo/a/report.txt"],
    unresolved: false,
    mayWrite: false,
  });
  expect(runShell("cd /unknown; " + command)).toEqual({
    targets: [],
    unresolved: true,
    mayWrite: false,
  });
});
