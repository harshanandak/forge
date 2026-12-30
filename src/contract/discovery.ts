export interface DiscoveryHints {
  readonly id: string;
  readonly leaseLookup?: { readonly op: string; readonly field: string };
  readonly foregroundSkills?: boolean;
  readonly stdin?: { readonly op: string; readonly input: object };
  readonly relayed?: readonly string[];
  readonly searchRange?: readonly [string, string];
  readonly template?: {
    readonly instance: string;
    readonly next: string;
    readonly examples: Readonly<Record<string, object>>;
  };
}
