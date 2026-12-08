export interface ReplyCacheKey {
  readonly origin: string;
  readonly identity: string;
  readonly project: string;
}

export interface ReplyCacheEntry {
  readonly result: string;
  readonly fetchedAt: number;
}

export interface ReplyCache {
  read(op: string, input: string): ReplyCacheEntry | undefined;
  write(op: string, input: string, result: string, fetchedAt: number): void;
  invalidate(ops: readonly string[]): void;
  clear(): void;
  invalidations(): number;
  close(): void;
}
