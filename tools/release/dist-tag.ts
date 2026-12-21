const requestMs = 10_000;
const pollMs = 10_000;
const propagateMs = 180_000;

class TagFailure extends Error {}

function failure(message: string): never {
  throw new TagFailure(message);
}

export type TagRead =
  | { proven: true; current: string | undefined }
  | { proven: false; detail: string };

export type TagDeps = {
  read: (signal: AbortSignal) => Promise<TagRead>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export async function beforeTag(
  tag: string,
  version: string,
  deps: TagDeps,
): Promise<string | undefined> {
  const seen = await deps.read(AbortSignal.timeout(requestMs));
  if (!seen.proven) failure(seen.detail);
  const current = seen.current;
  if (current !== undefined && Bun.semver.order(current, version) > 0)
    failure(`refusing to downgrade ${tag} from ${current} to ${version}`);
  return current;
}

export async function afterTag(
  tag: string,
  version: string,
  before: string | undefined,
  deps: TagDeps,
): Promise<void> {
  const now = deps.now ?? (() => performance.now());
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const start = now();
  let last: TagRead | undefined;
  while (true) {
    const remaining = Math.ceil(start + propagateMs - now());
    if (remaining <= 0) {
      const elapsed = Math.round(now() - start);
      failure(
        last?.proven
          ? `registry ${tag}: expected ${version}, got ${last.current} after ${elapsed}ms`
          : `registry ${tag}: unproven for ${elapsed}ms${last ? `: ${last.detail}` : ""}`,
      );
    }
    const seen = await deps.read(
      AbortSignal.timeout(Math.min(requestMs, remaining)),
    );
    if (seen.proven) {
      if (seen.current === version) return;
      if (seen.current !== before)
        failure(`registry ${tag}: expected ${version}, got ${seen.current}`);
      deps.log?.(`registry ${tag}: still ${seen.current}`);
    } else deps.log?.(seen.detail);
    last = seen;
    const wait = Math.min(pollMs, start + propagateMs - now());
    if (wait > 0) await sleep(wait);
  }
}
