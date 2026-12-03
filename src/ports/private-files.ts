/** Native security boundary; descriptor strings use Windows SDDL. */
export interface PrivateFiles {
  readonly sid: string;
  readonly defaultOwnerGroup?: string;
  /** Aliases natively verified to identify sid. */
  readonly aliases?: readonly string[];
  /** Raw Windows owner SID, without SDDL aliases. */
  owner(path: string): string;
  inspectDirectory?(path: string): {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly owner: string;
    readonly descriptor: string;
    readonly realPath: string;
    close(): void;
  };
  holdDirectory?(path: string): () => void;
  read(path: string): string;
  protect(path: string, descriptor: string): void;
}
