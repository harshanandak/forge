export interface ReplyCacheKey {
  readonly origin: string;
  readonly identity: string;
  readonly project: string;
}

export interface ReplyCacheEntry {
  readonly result: string;
  readonly fetchedAt: number;
}

export interface ReplyCacheRow {
  readonly op: string;
  readonly input: string;
  readonly result: string;
  readonly fetchedAt: number;
  readonly readAt: number;
}

export interface ReplyCache {
  read(op: string, input: string, readAt: number): ReplyCacheEntry | undefined;
  write(
    op: string,
    input: string,
    result: string,
    fetchedAt: number,
    readAt: number,
    invalidations: number,
  ): boolean;
  confirm(
    op: string,
    input: string,
    fetchedAt: number,
    confirmedAt: number,
  ): boolean;
  hot(since: number, limit: number, ops: readonly string[]): ReplyCacheRow[];
  lastRead(): number;
  invalidate(ops: readonly string[]): void;
  clear(reason?: "revoked"): void;
  invalidations(): number;
  readMeta(name: string): number | undefined;
  writeMeta(name: string, value: number): void;
  close(): void;
}
