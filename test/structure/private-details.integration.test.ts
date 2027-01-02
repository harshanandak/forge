import { expect, test } from "bun:test";
import {
  isTestFile,
  listRepoFiles,
  readRepoFiles,
  type SourceFile,
} from "./lib/repo.ts";

const ALLOWED_POSIX_HOMES = new Set(
  ".hidden .local a ada albatross-observation alice alice2 alice23 annlee b example fake-user guard-canary me other owner planted-posix remoteperson repo runner someone u unknown x".split(
    " ",
  ),
);
const ALLOWED_HOSTS = new Set(
  "box.tailnet.ts.net box.team.ts.net client.tailnet.ts.net forge.example.workers.dev peer.example.ts.net servebox.tailnet.ts.net".split(
    " ",
  ),
);
const DRIVE_PROJECTS =
  /[A-Za-z]:(?:\\{1,2}|\/)(?:personal-)?projects(?:\\|\/)/i;
const DRIVE_USERS = /[A-Za-z]:(?:\\{1,2}|\/)users(?:\\|\/)/i;
const POSIX_HOME = /\/(?:home|Users)\/([A-Za-z0-9._-]+)\//g;
const T3_THREAD_LINK =
  /(?:t3code:\/\/|t3:\/\/|t3\.codes?\/|https?:\/\/\S*t3\S*thread\S*|\bt3:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const HOST =
  /\b([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:workers\.dev|ts\.net))\b/gi;

function findPrivateDetails(files: readonly SourceFile[]): string[] {
  const found: string[] = [];
  for (const { path, text } of files) {
    if (DRIVE_PROJECTS.test(text)) found.push(`${path}: drive projects path`);
    if (!isTestFile(path) && DRIVE_USERS.test(text))
      found.push(`${path}: drive users path`);
    for (const match of text.matchAll(POSIX_HOME))
      if (!ALLOWED_POSIX_HOMES.has(match[1]!.toLowerCase()))
        found.push(`${path}: home path ${match[0]}`);
    if (T3_THREAD_LINK.test(text)) found.push(`${path}: t3 thread link`);
    for (const match of text.matchAll(HOST))
      if (!ALLOWED_HOSTS.has(match[1]!.toLowerCase()))
        found.push(`${path}: host ${match[1]}`);
  }
  return found;
}

test("tracked files contain no private paths, thread links or hosts", () => {
  expect(findPrivateDetails(readRepoFiles(listRepoFiles()))).toEqual([]);
}, 30_000);

test("private details guard rejects bad paths, links and hosts", () => {
  const bad = [
    { path: "src/a.ts", text: ["E:", "Projects", "app"].join("/") },
    { path: "src/b.ts", text: ["C:", "Users", "private", "file"].join("/") },
    { path: "src/c.ts", text: ["", "home", "realuser", "file"].join("/") },
    { path: "src/d.ts", text: ["t3", "://thread/1"].join("") },
    { path: "src/e.ts", text: ["my-real", "workers", "dev"].join(".") },
    { path: "src/f.ts", text: ["my-box", "tail123", "ts", "net"].join(".") },
  ];
  for (const row of bad) expect(findPrivateDetails([row])).not.toEqual([]);
}, 5_000);
