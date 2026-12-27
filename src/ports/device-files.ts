export type PrivateLocation = string | { readonly deviceRoot: string };

export interface ExecutablePin {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}
/** Private device documents, independent of the accepted-state store. */
export interface DeviceFiles {
  read(name: string): string | undefined;
  write(name: string, text: string): void;
  remove(name: string): void;
  scanAudit?(visit: (line: string, terminated: boolean) => void): void;
  appendAudit?(line: string): void;
  lock(): { release(): void };
  pin(path: string, forbidden: readonly string[]): ExecutablePin;
  /** A fresh, empty private directory in the device root; remove() deletes it and its contents. */
  scratch(): { readonly path: string; remove(): void };
}

export interface DeviceChild<T> {
  readonly name: string;
  readonly value: T;
}
type Denied = { readonly ok: false; readonly reason: "denied" };
type ChildResult<T> =
  | Denied
  | { readonly ok: true; readonly value: T; readonly truncated: boolean };
export interface OpenDeviceFolder {
  list(
    maxEntries: number,
  ): Promise<ChildResult<readonly DeviceChild<"file">[]>>;
  read(
    name: string,
    maxBytes: number,
  ): Promise<ChildResult<DeviceChild<Uint8Array>>>;
  close(): Promise<void>;
}
export interface OpenedFolderEvidence {
  readonly resolvedPath: string;
  readonly filesystem: string;
  readonly identity: string;
}
export type ReadOnlyDeviceFiles =
  | { readonly supported: false; readonly reason: "unsupported_system" }
  | {
      readonly supported: true;
      openChosenFolder(
        chosenPath: string,
        eligibleAfterOpen: (handleEvidence: OpenedFolderEvidence) => boolean,
      ): Promise<
        Denied | { readonly ok: true; readonly folder: OpenDeviceFolder }
      >;
    };
