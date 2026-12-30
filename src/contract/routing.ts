export type Provider =
  "codex" | "claude" | "opencode" | "antigravity" | "acpRegistry_devin" | "pi";
export type Target = {
  readonly provider: Provider;
  readonly model: string;
  readonly options?: Readonly<Record<string, string>>;
  readonly fallbacks?: readonly string[];
  readonly pool?: string;
  readonly explicitOnly?: boolean;
};
export type Route = {
  readonly chain?: readonly string[];
  readonly target: string;
  readonly scope?: {
    readonly user?: string;
    readonly zoneOrOrg?: string;
    readonly project?: string;
  };
};
export type Override = Route & {
  readonly id: string;
  readonly role: string;
  readonly until: string;
  readonly reason?: string;
};
export type MatrixRow = { role: string } & (
  Route | (Target & { effort?: string })
);
export type Routes = {
  readonly targets: Readonly<Record<string, Target>>;
  readonly roles: Readonly<Record<string, Route>>;
  readonly temporary: readonly Override[];
};
export type RoutingPolicy =
  { available: false } | ({ available: true } & Routes);

export type QuotaPool = {
  readonly usedPct?: number;
  readonly windowElapsedPct?: number;
  readonly resetsAt?: string;
  readonly cooldownUntil?: string;
  readonly observedAt?: string;
};

export type QuotaSnapshot = {
  readonly schemaVersion: "forge.quota-snapshot/1";
  readonly observedAt: string;
  readonly pools: Readonly<Record<string, QuotaPool>>;
};

export type PoolTarget = {
  readonly provider: string;
  readonly model: string;
  readonly pool?: string;
};

export type PoolState = "exhausted" | "hot" | "surplus" | "normal" | "unknown";

export type PoolClassification = {
  readonly state: PoolState;
  readonly paceRatio?: number;
  readonly restoreAt?: string;
};

export type SnapshotParse = {
  readonly snapshot?: QuotaSnapshot;
  readonly warning?: string;
};

export type PaceSize = "small" | "normal" | "hard";
export type PaceAction = "kept" | "promoted" | "demoted" | "excluded";

export type PaceCandidate = PoolTarget & {
  readonly state: PoolState;
  readonly paceRatio?: number;
  readonly usedPct?: number;
  readonly windowElapsedPct?: number;
  readonly restoreAt?: string;
  readonly action: PaceAction;
};
