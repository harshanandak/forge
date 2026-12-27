import { join } from "node:path";
import {
  nodeConfigFiles,
  withTemporaryFolder,
} from "../../adapters/fs/index.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  COMMIT,
  FORMAT,
  GIT_MS,
  KNOWN_COMMITS,
  MESSAGE_BYTES,
  output,
  ownHead,
  profileOfCommit,
  REFUSALS,
  sha256,
  TEMPORARY,
  TOTAL_BYTES,
} from "./device-pull.ts";
import { isolatedGit } from "./git-sync.ts";

const PIECE_BYTES = MESSAGE_BYTES - 1024;
const SEARCHED_COMMITS = 4096;
const OPEN_MS = 120_000;
const OPEN_DOWNLOADS = 4;
const OPEN_PER_CALLER = 2;
const REQUEST = new RegExp(
  `^${FORMAT} ([a-z0-9][a-z0-9-]{0,63}) (0|[1-9]\\d{0,7}) ((?:(?:${COMMIT})(?:,(?:${COMMIT})){0,${KNOWN_COMMITS - 1}})?)$`,
);

type Refusal = keyof typeof REFUSALS;
interface Content {
  readonly line: string;
  readonly bytes: Uint8Array;
}
interface Download {
  readonly caller: string;
  readonly stop: AbortController;
  content?: Content;
  next: number;
}
export interface SetupAnswer {
  readonly root: string;
  readonly allowed?: (profile: string) => readonly string[];
  readonly timeoutMs?: number;
}

const reply = (line: string, piece: Uint8Array = Buffer.alloc(0)) =>
  Buffer.concat([Buffer.from(`${FORMAT} ${line}\n`), piece]);

async function pack(
  root: string,
  profile: string,
  have: readonly string[],
  signal: AbortSignal,
): Promise<Content | Refusal> {
  const git = isolatedGit(root, GIT_MS, signal);
  const commit = await ownHead(git);
  if (!commit) return "no-history";
  if ((await profileOfCommit(root, commit, "pushing", signal)) !== profile)
    return "wrong-profile";
  const describe = (bytes: Uint8Array): Content => ({
    line: `${commit} ${bytes.length} ${sha256(bytes)}`,
    bytes,
  });
  if (have.includes(commit)) return describe(Buffer.alloc(0));
  const recent = `--max-count=${SEARCHED_COMMITS}`;
  const listed = await output(git, "rev-list", recent, commit);
  const own = new Set(listed.split("\n"));
  const known = have.filter((sha) => own.has(sha)).map((sha) => `^${sha}`);
  return withTemporaryFolder(TEMPORARY, async (folder) => {
    const file = join(folder, "bundle");
    await output(git, "bundle", "create", "-q", file, "HEAD", ...known);
    const heads = await output(git, "bundle", "list-heads", file);
    if (heads !== `${commit} HEAD`) return "restart";
    const bytes = nodeConfigFiles(folder, { strict: true }).read(
      "bundle",
      TOTAL_BYTES,
    );
    return bytes ? describe(bytes) : "restart";
  });
}

export function answerSetupPulls({
  root,
  allowed = () => [],
  timeoutMs = OPEN_MS,
}: SetupAnswer): (
  request: Uint8Array,
  peer: Readonly<{ nodeId: string }>,
  signal: AbortSignal,
) => Promise<Uint8Array> {
  const open = new Map<string, Download>();

  async function start(
    key: string,
    caller: string,
    profile: string,
    have: readonly string[],
    signal: AbortSignal,
  ): Promise<Download | Refusal> {
    open.get(key)?.stop.abort();
    const mine = [...open.values()].filter((each) => each.caller === caller);
    if (open.size >= OPEN_DOWNLOADS || mine.length >= OPEN_PER_CALLER)
      return "busy";
    const download: Download = { caller, stop: new AbortController(), next: 0 };
    const over = AbortSignal.any([
      signal,
      download.stop.signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const drop = () => {
      if (open.get(key) === download) open.delete(key);
    };
    over.addEventListener("abort", drop, { once: true });
    open.set(key, download);
    try {
      over.throwIfAborted();
      const content = await pack(root, profile, have, over);
      over.throwIfAborted();
      if (typeof content !== "string") {
        download.content = content;
        return download;
      }
      drop();
      return content;
    } catch (error) {
      drop();
      if (over.aborted || !(error instanceof ForgeFailure)) throw error;
      return error.error.code === "LIMIT_EXCEEDED" ? "too-large" : "not-ready";
    }
  }

  return async (request, { nodeId }, signal) => {
    const match = REQUEST.exec(Buffer.from(request).toString());
    if (!match) throw new Error("Invalid setup request");
    const [, profile = "", offset, commits = ""] = match;
    const at = Number(offset);
    if (!allowed(profile).includes(nodeId)) return reply("refused not-allowed");
    const key = JSON.stringify([nodeId, profile, commits]);
    const have = commits === "" ? [] : commits.split(",");
    const download =
      at === 0
        ? await start(key, nodeId, profile, have, signal)
        : (open.get(key) ?? "restart");
    if (typeof download === "string") return reply(`refused ${download}`);
    const { content, next } = download;
    if (!content || at !== next) return reply("refused restart");
    const piece = content.bytes.subarray(at, at + PIECE_BYTES);
    download.next += piece.length;
    if (download.next === content.bytes.length) download.stop.abort();
    return reply(content.line, piece);
  };
}
