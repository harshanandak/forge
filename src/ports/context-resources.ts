export interface ContextResourceEntry {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
}

export interface ContextResourceProvider {
  list(): Promise<readonly ContextResourceEntry[]>;
  read(uri: string): Promise<string | undefined>;
}
