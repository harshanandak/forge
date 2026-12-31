import type { ConfigProblem } from "./config-schema.ts";
export type Provider =
  "codex" | "claude" | "opencode" | "antigravity" | "acpRegistry_devin" | "pi";
export type Target = {
  readonly account?: string;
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
export type Identity = { user: string; zoneOrOrg: string; project: string };
export type Restrictions = {
  readonly deniedProviders?: readonly Target["provider"][];
  readonly deniedTargets?: readonly string[];
};
export type VerifiedScope = Readonly<Identity> & {
  readonly placements: Readonly<
    Record<string, Pick<Target, "provider" | "model"> & { zoneOrOrg: string }>
  >;
  readonly restrictions: Readonly<Record<keyof Identity, Restrictions>>;
};

export type RouteContext = {
  readonly quota?: QuotaSnapshot;
  readonly size?: PaceSize;
  readonly explicit?: readonly string[];
};

export type QuotaDiagnostics = {
  readonly snapshotAt?: string;
  readonly chosenWithoutUsage?: boolean;
  readonly size: PaceSize;
  readonly candidates: readonly PaceCandidate[];
  readonly warning?: string;
};

export type RouteResult =
  | {
      ok: false;
      code:
        | "POLICY_UNAVAILABLE"
        | "UNKNOWN_ROLE"
        | "SCOPE_MISMATCH"
        | "NO_ELIGIBLE_TARGET"
        | "QUOTA_EXHAUSTED";
      retryAt?: string;
    }
  | {
      ok: true;
      provider: Target["provider"];
      model: string;
      account?: string;
      options: Readonly<Record<string, string>>;
    };

export type Choice = Omit<Extract<RouteResult, { ok: true }>, "ok">;

export type Chain =
  | Extract<RouteResult, { ok: false }>
  | {
      ok: true;
      primary: Choice;
      fallbacks: Choice[];
      quota?: QuotaDiagnostics;
    };

export type SingleScope = Omit<VerifiedScope, "restrictions">;
export type Project = Pick<SingleScope, "placements">;
export type RoutingScope =
  | SingleScope
  | (Pick<SingleScope, "user" | "zoneOrOrg"> & {
      readonly projects: Readonly<Record<string, Project>>;
    });

export type CheckedRouting = {
  policy: Extract<RoutingPolicy, { available: true }>;
  scope: VerifiedScope;
};
export interface RoutingHost {
  validateRoutingPolicy(
    value: unknown,
    path: string,
  ): RoutingPolicy | ConfigProblem;
  deniedPlacements(
    scope: RoutingScope,
    denied: readonly string[],
    path: string,
  ): ConfigProblem[];
  selectRoutingScope(
    scope: RoutingScope,
    project: unknown,
  ): SingleScope | undefined;
  restrictRouting(
    policy: CheckedRouting["policy"],
    selected: SingleScope,
    denied: ReadonlySet<string>,
  ): CheckedRouting | undefined;
  parseQuotaSnapshot(value: unknown): SnapshotParse;
  poolKeyFor(target: PoolTarget, snapshot: QuotaSnapshot): string | undefined;
  resolveRouteChain(
    policy: RoutingPolicy,
    scope: VerifiedScope,
    role: string,
    now: number,
    context?: RouteContext,
  ): Chain;
}
