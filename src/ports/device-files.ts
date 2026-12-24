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

declare const directChildProof: unique symbol;

export interface HandleVerifiedChild<T> {
  readonly [directChildProof]: true;
  readonly name: string;
  readonly value: T;
}

export interface OpenDeviceFolder {
  list(maxEntries: number): Promise<readonly HandleVerifiedChild<"file">[]>;
  read(
    name: string,
    maxBytes: number,
  ): Promise<HandleVerifiedChild<Uint8Array>>;
  close(): Promise<void>;
}

export interface ReadOnlyDeviceFiles {
  openChosenFolder(resolvedLocalPath: string): Promise<OpenDeviceFolder>;
}
