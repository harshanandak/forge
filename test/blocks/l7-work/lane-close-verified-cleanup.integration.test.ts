import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { boundLaneRead } from "../../../src/blocks/work/bound-lane.ts";
import {
  laneCommands,
  laneGit,
  laneRepository,
  landFixtureMerge,
} from "./lane-repository-fixture.ts";

setDefaultTimeout(30_000);

const brief = ".worktrees/briefs/lane.md";
const advertised = "https://github.com/example/project.git";

type Lane = {
  issue: string;
  worktree: string;
  branch: string;
};
type Reply = {
  ok: boolean;
  result: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    observed?: { next?: string[][]; note?: string };
  };
};

async function fixture(pullUrl = "https://github.com/example/project/pull/42") {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-verified-close-")),
  );
  const { repo, origin } = laneRepository(root, brief, {
    max: 4,
    base: "main",
    checkExit: 0,
  });
  laneGit(["config", `url.${origin}.insteadOf`, advertised], repo);
  laneGit(["remote", "set-url", "origin", advertised], repo);
  const ghLog = join(root, "gh-args.jsonl");
  writeFileSync(
    join(root, "bin/gh.cjs"),
    `require('node:fs').appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(join(root, "bin/pull.json"))}, 'utf8'));\n`,
  );
  writeFileSync(
    join(root, "bin/gh"),
    `#!/bin/sh\nexec node "${join(root, "bin/gh.cjs").replaceAll("\\", "/")}" "$@"\n`,
  );
  chmodSync(join(root, "bin/gh"), 0o755);
  writeFileSync(
    join(root, "bin/gh.cmd"),
    `@echo off\r\nnode "${join(root, "bin/gh.cjs")}" %*\r\n`,
  );
  const commands = await laneCommands(root, repo);
  const dispose = async () => {
    try {
      await commands.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const id = String(
    (await commands.good("issue.create", { title: "Close" })).id,
  );
  const lane = (await commands.good("lane.start", {
    id,
    branch: `feat/${id}`,
    brief,
  })) as unknown as Lane;
  await commands.good("issue.claim", { id });
  const worktree = String(lane.worktree);
  const head = laneGit(["rev-parse", "HEAD"], worktree);
  const merge = landFixtureMerge(repo, head);
  laneGit(["merge", "--ff-only", merge], repo);
  const pull = {
    state: "MERGED",
    headRefName: lane.branch,
    baseRefName: "main",
    headRefOid: head,
    mergeCommit: { oid: merge },
    url: pullUrl,
  };
  writeFileSync(join(root, "bin/pull.json"), JSON.stringify(pull));
  const receipt = String(
    (await commands.good("check.run", { checks: ["acceptance"] })).id,
  );
  const input = { id, pr: 42, receipt };
  const resume = [
    "forge",
    "lane",
    "close",
    id,
    "--pr",
    "42",
    "--receipt",
    "<receipt>",
  ];
  const resumeNote =
    "The receipt or dropped value must match the value saved in the lane's close journal.";
  const close = (extra = {}) =>
    commands.call("lane.close", { ...input, ...extra }) as Promise<Reply>;
  const registry = () =>
    JSON.parse(
      readFileSync(join(repo, ".git/forge-lanes.json"), "utf8"),
    ) as Lane[];
  const journal = join(repo, `.git/forge-lane-close-${id}.json`);
  const branchLock = join(
    repo,
    ".git/refs/heads",
    `${String(lane.branch)}.lock`,
  );
  const refuseAfterRemoval = async (extra = {}) => {
    writeFileSync(branchLock, "", { flag: "wx" });
    try {
      const failed = await close(extra);
      expect(failed.error?.code, JSON.stringify(failed)).toBe("INPUT_CONFLICT");
    } finally {
      rmSync(branchLock, { force: true });
    }
    expect(existsSync(worktree)).toBe(false);
  };
  const comments = async () =>
    (await commands.good("issue.comments", { id })).records;
  const events = async () =>
    (await commands.good("issue.events", { id })).events;
  const ghArgs = () =>
    readFileSync(ghLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  return {
    commands,
    dispose,
    id,
    lane,
    worktree,
    lanePath: relative(repo, worktree).replaceAll("\\", "/"),
    root,
    receipt,
    resume,
    resumeNote,
    close,
    registry,
    journal,
    refuseAfterRemoval,
    comments,
    events,
    ghArgs,
    repo,
  };
}

test("a nonempty lane directory left after unregistration refuses and resumes once", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    mkdirSync(f.worktree, { recursive: true });
    writeFileSync(join(f.worktree, "held"), "keep this evidence\n");
    const beforeComments = await f.comments();
    const beforeEvents = await f.events();
    const refused = await f.close();
    const lanePath = relative(f.repo, f.worktree).replaceAll("\\", "/");
    const message = refused.error?.message ?? "";
    expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
    expect(message).toContain(`Issue ${f.id} is closed`);
    expect(message).toContain(lanePath);
    expect(message).not.toContain(f.worktree);
    expect(message).not.toContain(f.repo);
    expect(message).not.toContain(f.repo.replaceAll("\\", "/"));
    expect(message).toContain("not proven empty");
    expect(refused.error?.observed?.next).toEqual([f.resume]);
    expect(existsSync(f.journal)).toBe(true);
    expect(f.registry().some((lane) => lane.issue === f.id)).toBe(true);
    expect(laneGit(["branch", "--list", String(f.lane.branch)], f.repo)).toBe(
      String(f.lane.branch),
    );
    unlinkSync(join(f.worktree, "held"));
    const finished = await f.close();
    expect(finished).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      exit: 2,
    });
    expect(finished.result).toMatchObject({
      issue: f.id,
      status: "closed",
      removed: true,
      leftover: {
        path: f.lanePath,
        empty: true,
        next: [["rmdir", f.lanePath]],
      },
    });
    expect(await f.comments()).toEqual(beforeComments);
    expect(await f.events()).toEqual(beforeEvents);
    expect(existsSync(f.journal)).toBe(false);
    expect(f.registry().some((lane) => lane.issue === f.id)).toBe(false);
    expect(laneGit(["branch", "--list", String(f.lane.branch)], f.repo)).toBe(
      "",
    );
    expect(readdirSync(f.worktree)).toEqual([]);
    rmdirSync(f.worktree);
  } finally {
    await f.dispose();
  }
});

test("a proven-empty lane directory left after unregistration keeps the rmdir result", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    mkdirSync(f.worktree, { recursive: true });
    const beforeComments = await f.comments();
    const beforeEvents = await f.events();
    const finished = await f.close();
    expect(finished).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      exit: 2,
    });
    expect(finished.result).toMatchObject({
      issue: f.id,
      status: "closed",
      removed: true,
      leftover: {
        path: f.lanePath,
        empty: true,
        next: [["rmdir", f.lanePath]],
      },
    });
    expect(await f.comments()).toEqual(beforeComments);
    expect(await f.events()).toEqual(beforeEvents);
    expect(existsSync(f.journal)).toBe(false);
    expect(readdirSync(f.worktree)).toEqual([]);
    rmdirSync(f.worktree);
  } finally {
    await f.dispose();
  }
});

test("lane status reports a pending close until the same close resumes", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const pending = (await f.commands.good("lane.status")).pendingCloses;
    expect(pending).toContainEqual({
      issue: f.id,
      pr: 42,
      worktree: f.lanePath,
      resume: f.resume,
      resumeNote: f.resumeNote,
    });
    const serialized = JSON.stringify(pending);
    expect(serialized).not.toContain(f.repo);
    expect(serialized).not.toContain(f.repo.replaceAll("\\", "/"));
    const finished = await f.close();
    expect(finished.ok, JSON.stringify(finished)).toBe(true);
    expect((await f.commands.good("lane.status")).pendingCloses).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("pending closes keep recorded worktree folders after the display prefix changes", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const attempt = "attempt-2";
    const attemptPath = `${f.lanePath}-${attempt}`;
    writeFileSync(
      join(f.repo, `.git/forge-attempt-close-${f.id}-${attempt}.json`),
      JSON.stringify({
        branch: `feat/${f.id}-${attempt}`,
        worktree: join(f.repo, attemptPath),
        pr: 42,
        receipt: "proof",
      }),
    );
    const current = await f.commands.good("config.show");
    await f.commands.good("config.apply", {
      expectRevision: current.revision,
      patch: [
        { op: "set", path: "/blocks/work/config/idPrefix", value: "changed" },
      ],
    });
    const shown = f.id.replace(/^sample-/, "changed-");
    const pending = (await f.commands.good("lane.status")).pendingCloses as {
      issue: string;
      attempt?: string;
      pr?: number;
      worktree: string;
      resume: string[];
    }[];
    const plain = pending.find(
      (row) => row.issue === shown && row.attempt === undefined,
    );
    const retried = pending.find(
      (row) => row.issue === shown && row.attempt === attempt,
    );
    expect(plain, JSON.stringify(pending)).toMatchObject({
      issue: shown,
      pr: 42,
      worktree: f.lanePath,
      resume: [
        "forge",
        "lane",
        "close",
        shown,
        "--pr",
        "42",
        "--receipt",
        "<receipt>",
      ],
    });
    expect(retried, JSON.stringify(pending)).toMatchObject({
      issue: shown,
      attempt,
      pr: 42,
      worktree: attemptPath,
      resume: [
        "forge",
        "lane",
        "close",
        shown,
        "--attempt",
        attempt,
        "--pr",
        "42",
        "--receipt",
        "<receipt>",
      ],
    });
  } finally {
    await f.dispose();
  }
});

async function checkRecordedFolders(
  cases: (
    own: string,
    fallback: string,
  ) => readonly (readonly [string, string])[],
) {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const progress = JSON.parse(readFileSync(f.journal, "utf8")) as Record<
      string,
      unknown
    >;
    const pattern = /^\.worktrees\/[^/\\]+$/;
    const own = `old-${f.id.replace(/^.*-/, "")}`;
    for (const [recorded, expected] of cases(own, f.lanePath)) {
      progress.worktree = recorded;
      writeFileSync(f.journal, JSON.stringify(progress));
      const pending = (await f.commands.good("lane.status")).pendingCloses as {
        issue: string;
        worktree: string;
      }[];
      const row = pending.find((close) => close.issue === f.id);
      expect(row, JSON.stringify(pending)).toBeDefined();
      expect(row!.worktree).toBe(expected);
      expect(row!.worktree).toMatch(pattern);
      expect(row!.worktree).not.toContain("secret-root");
    }
  } finally {
    await f.dispose();
  }
}

test("pending closes show the lane's own recorded folder across path formats", () =>
  checkRecordedFolders((own) => [
    [`C:\\secret-root\\.worktrees\\${own}\\`, `.worktrees/${own}`],
    [`/secret-root/.worktrees/${own}/`, `.worktrees/${own}`],
    [`.worktrees\\${own}`, `.worktrees/${own}`],
  ]));

test("pending closes reject folders outside the worktree directory or with another issue suffix", () =>
  checkRecordedFolders((own, fallback) => [
    [`/secret-root/outside/${own}`, fallback],
    [`C:\\secret-root\\outside\\${own}`, fallback],
    [`/secret-root/.worktrees/${own}9`, fallback],
    [`/secret-root/.worktrees/${own}-attempt-2`, fallback],
  ]));

test("pending closes reject malformed or nested recorded folders", () =>
  checkRecordedFolders((own, fallback) => [
    [`/secret-root/.worktrees/Secret_${own}`, fallback],
    [`/secret-root/.worktrees/lane/${own}`, fallback],
    ["/secret-root/.worktrees/lane", fallback],
    ["/secret-root/.worktrees/..", fallback],
  ]));

test("lane status carries discard-ignored through a pending close resume", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval({ discardIgnored: true });
    const pending = (await f.commands.good("lane.status")).pendingCloses;
    expect(pending).toContainEqual({
      issue: f.id,
      pr: 42,
      worktree: f.lanePath,
      resume: [...f.resume, "--discard-ignored"],
      resumeNote: f.resumeNote,
    });
    const finished = await f.close({ discardIgnored: true });
    expect(finished.ok, JSON.stringify(finished)).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("pending close outputs never copy seeded paths or credentials from journal evidence", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const posixSecret = "/evil-posix-secret/checkout/.worktrees/lane/evidence";
    const windowsBackslashSecret =
      "C:\\evil-win-secret\\checkout\\.worktrees\\lane\\evidence";
    const windowsForwardSecret =
      "C:/evil-win-forward-secret/checkout/.worktrees/lane/evidence";
    const credentialSecret = "https://user:token-secret@example.com/repo";
    const reason = `Preserved ${posixSecret} ${windowsBackslashSecret} ${windowsForwardSecret} ${credentialSecret}`;
    const dropped = `dropped ${reason}`;
    const receipt = `receipt ${reason}`;
    const worktreeSecret = "/evil-posix-secret/.worktrees/evil-lane-secret";
    const progress = JSON.parse(readFileSync(f.journal, "utf8")) as Record<
      string,
      unknown
    >;
    progress.dropped = dropped;
    progress.reason = reason;
    progress.receipt = receipt;
    progress.worktree = worktreeSecret;
    progress.discardIgnored = true;
    writeFileSync(f.journal, JSON.stringify(progress));
    const secrets = [
      "evil-posix-secret",
      "evil-win-secret",
      "evil-win-forward-secret",
      "evil-lane-secret",
      "user:token-secret",
      "token-secret",
      posixSecret,
      windowsBackslashSecret,
      windowsForwardSecret,
      credentialSecret,
      worktreeSecret,
    ];
    const assertClean = (value: unknown) => {
      const serialized = JSON.stringify(value);
      for (const secret of secrets)
        expect(serialized, secret).not.toContain(secret);
    };
    const status = await f.commands.good("lane.status");
    const pending = status.pendingCloses as {
      issue: string;
      worktree: string;
      resume: string[];
      resumeNote?: string;
    }[];
    const row = pending.find((close) => close.issue === f.id);
    expect(row, JSON.stringify(pending)).toBeDefined();
    expect(row!.worktree).toBe(f.lanePath);
    expect(row!.resume).toEqual([
      "forge",
      "lane",
      "close",
      f.id,
      "--pr",
      "42",
      "--dropped",
      "<dropped>",
      "--discard-ignored",
    ]);
    expect(row!.resumeNote).toBe(f.resumeNote);
    assertClean(status);
    const bound = await boundLaneRead(
      "lane.status",
      {},
      {
        origin: "https://example.com/repo",
        identity: "device",
        project: "project",
      },
      undefined,
      () => {
        throw new Error("no bound lanes");
      },
    );
    expect(bound).toMatchObject({ pendingCloses: [] });
    assertClean(bound);
    const refused = (await f.commands.call("lane.close", {
      id: f.id,
      pr: 42,
      dropped,
      discardIgnored: true,
    })) as Reply;
    expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
    expect(refused.error?.observed?.next).toEqual([
      [
        "forge",
        "lane",
        "close",
        f.id,
        "--pr",
        "42",
        "--dropped",
        "<dropped>",
        "--discard-ignored",
      ],
    ]);
    expect(refused.error?.observed?.note).toBe(f.resumeNote);
    assertClean(refused);
    const journalAfter = JSON.parse(readFileSync(f.journal, "utf8")) as {
      dropped?: string;
      reason?: string;
    };
    expect(journalAfter.dropped).toBe(dropped);
    expect(journalAfter.reason).toBe(reason);
  } finally {
    await f.dispose();
  }
});

test("pending close hints map through the CLI mapper and complete with journal values", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const pending = (await f.commands.good("lane.status")).pendingCloses as {
      issue: string;
      resume: string[];
      resumeNote?: string;
    }[];
    const row = pending.find((close) => close.issue === f.id);
    expect(row, JSON.stringify(pending)).toBeDefined();
    expect(row!.resume).toEqual(f.resume);
    expect(row!.resumeNote).toBe(f.resumeNote);
    const mappedStatus = (await f.commands.cli(
      row!.resume.slice(1),
    )) as unknown as Reply;
    expect(JSON.stringify(mappedStatus)).not.toContain("Unknown argument");
    expect(mappedStatus.error?.code, JSON.stringify(mappedStatus)).toBe(
      "INPUT_CONFLICT",
    );
    mkdirSync(f.worktree, { recursive: true });
    writeFileSync(join(f.worktree, "held"), "keep this evidence\n");
    const refused = await f.close();
    const observedHint = refused.error?.observed?.next?.[0];
    expect(observedHint).toEqual(f.resume);
    expect(refused.error?.observed?.note).toBe(f.resumeNote);
    const mappedObserved = (await f.commands.cli(
      observedHint!.slice(1),
    )) as unknown as Reply;
    expect(JSON.stringify(mappedObserved)).not.toContain("Unknown argument");
    expect(mappedObserved.error?.code, JSON.stringify(mappedObserved)).toBe(
      "INPUT_CONFLICT",
    );
    unlinkSync(join(f.worktree, "held"));
    const completed = (await f.commands.cli(
      row!.resume
        .map((token) => (token === "<receipt>" ? f.receipt : token))
        .slice(1),
    )) as unknown as Reply;
    expect(completed, JSON.stringify(completed)).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      exit: 2,
    });
    expect((await f.commands.good("lane.status")).pendingCloses).toEqual([]);
    expect(existsSync(f.journal)).toBe(false);
  } finally {
    await f.dispose();
  }
});

test("a failed removal that leaves a nonempty lane directory keeps the pending close", async () => {
  const f = await fixture();
  try {
    await f.refuseAfterRemoval();
    const progress = JSON.parse(readFileSync(f.journal, "utf8")) as Record<
      string,
      unknown
    >;
    progress.cleanup = "remove-attempted";
    writeFileSync(f.journal, JSON.stringify(progress));
    mkdirSync(f.worktree, { recursive: true });
    writeFileSync(join(f.worktree, "held"), "keep this evidence\n");
    const refused = await f.close();
    const message = refused.error?.message ?? "";
    expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
    expect(message).toContain(f.lanePath);
    expect(message).toContain("not proven empty");
    expect(message).not.toContain(f.worktree);
    expect(message).not.toContain(f.repo);
    expect(message).not.toContain(f.repo.replaceAll("\\", "/"));
    const serialized = JSON.stringify(refused);
    expect(serialized).not.toContain(f.worktree);
    expect(serialized).not.toContain(f.repo);
    expect(serialized).not.toContain(f.repo.replaceAll("\\", "/"));
    expect(existsSync(f.worktree)).toBe(true);
    expect(existsSync(f.journal)).toBe(true);
    expect(f.registry().some((lane) => lane.issue === f.id)).toBe(true);
    expect((await f.commands.good("lane.status")).pendingCloses).toContainEqual(
      {
        issue: f.id,
        pr: 42,
        worktree: f.lanePath,
        resume: f.resume,
        resumeNote: f.resumeNote,
      },
    );
    unlinkSync(join(f.worktree, "held"));
    const finished = await f.close();
    expect(finished).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      exit: 2,
    });
    expect(finished.result).toMatchObject({
      removed: true,
      leftover: {
        path: f.lanePath,
        empty: true,
        next: [["rmdir", f.lanePath]],
      },
    });
    expect(existsSync(f.journal)).toBe(false);
    expect(f.registry().some((lane) => lane.issue === f.id)).toBe(false);
    expect(readdirSync(f.worktree)).toEqual([]);
    rmdirSync(f.worktree);
  } finally {
    await f.dispose();
  }
});

test("a non-hosted close pins the origin repository and refuses a wrong-repo PR", async () => {
  const f = await fixture("https://github.com/example/other/pull/42");
  try {
    const refused = await f.close();
    expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
    expect(refused.error?.message).toContain("PR repository");
    expect((await f.commands.good("issue.show", { id: f.id })).status).toBe(
      "open",
    );
    expect(existsSync(f.worktree)).toBe(true);
    expect(existsSync(f.journal)).toBe(false);
    const args = f.ghArgs().flat();
    const pin = args.indexOf("--repo");
    expect(pin).toBeGreaterThanOrEqual(0);
    expect(args[pin + 1]).toBe("github.com/example/project");
  } finally {
    await f.dispose();
  }
});

test("a non-hosted close strips origin credentials from the repository pin", async () => {
  const f = await fixture("https://github.com/example/other/pull/42");
  try {
    laneGit(
      [
        "remote",
        "set-url",
        "origin",
        "https://user:token@github.com/example/project.git",
      ],
      f.repo,
    );
    const refused = await f.close();
    const message = refused.error?.message ?? "";
    expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
    expect(message).toContain("github.com/example/project");
    expect(message).not.toContain("user:token");
    expect(message).not.toContain("token");
    const args = f.ghArgs().flat();
    const pin = args.indexOf("--repo");
    expect(pin).toBeGreaterThanOrEqual(0);
    expect(args[pin + 1]).toBe("github.com/example/project");
    expect(JSON.stringify(refused)).not.toContain("token");
  } finally {
    await f.dispose();
  }
});
