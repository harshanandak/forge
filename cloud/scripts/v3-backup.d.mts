export type BackupPage = { readonly id: string; readonly body: string };
export type Backup = {
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly pin: string;
  readonly r2Key?: string;
  readonly pages: readonly BackupPage[];
};
export type BackupRequestInit = {
  readonly method: string;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
};
export type BackupReply = { readonly status: number; readonly body: unknown };
export type BackupSend = (
  route: string,
  init: BackupRequestInit,
) => Promise<BackupReply>;
export declare function pageRequest(backup: Backup, i: number): string;
export declare function exportBackup(send: BackupSend): Promise<Backup>;
export declare function uploadBackup(
  send: BackupSend,
  backup: Backup,
  options?: { readonly mode?: string },
): Promise<{ readonly done: true }>;
