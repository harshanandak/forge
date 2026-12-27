export interface FtsIndexDoc {
  readonly number: number;
  readonly text: string;
  readonly tags: readonly string[];
  readonly proposalText?: string;
  readonly proposalTags?: readonly string[];
}
export interface FtsSyncPage {
  readonly docs: readonly FtsIndexDoc[];
  readonly lastNumber: number;
  readonly done: boolean;
}
export interface FtsQueryRequest {
  readonly terms: readonly string[];
  readonly maxNumberExclusive?: number;
  readonly limit?: number;
  readonly offset?: number;
}
export interface FtsHit {
  readonly number: number;
  readonly score: number;
  readonly current: boolean;
  readonly pending: boolean;
}
export type FtsSearchOutcome =
  | {
      readonly status: "ok";
      readonly hits: readonly FtsHit[];
      readonly scanned: number;
      readonly maxNumber: number;
      readonly hasMore: boolean;
    }
  | { readonly status: "stale" }
  | { readonly status: "unavailable" };
export interface FtsPurgeOutcome {
  readonly ok: boolean;
  readonly warning?: { readonly code: string; readonly message: string };
}
export interface MemorySearchIndex {
  query(storeKey: string, req: FtsQueryRequest): Promise<FtsSearchOutcome>;
  sync(
    storeKey: string,
    readPage: (
      after: number,
      limit: number,
    ) => FtsSyncPage | Promise<FtsSyncPage>,
  ): Promise<boolean>;
  purge(storeKey: string): Promise<FtsPurgeOutcome>;
}
