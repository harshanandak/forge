import type { ProcessPort } from "../../ports/process.ts";

declare const fail: (
  code: string,
  message: string,
  details?: { observed?: unknown; repair?: string },
) => never;

interface Adapter {
  readonly id: string;
  readonly detect: readonly string[];
  readonly over?: readonly string[];
  readonly skills?: string;
  readonly prWatch?: "t3-tool" | "monitor" | "watch-block" | "gh-checks";
  readonly memory?:
    | { readonly kind: "none" }
    | { readonly kind: "hook"; readonly file: string; readonly start: string };
  readonly guard?:
    | { readonly kind: "none" }
    | {
        readonly kind: "hook";
        readonly file: string;
        readonly stop: string;
        readonly command: string;
        readonly output?: "claude" | "codex";
      };
}

interface DetectCall {
  readonly config: { readonly adapters: readonly Adapter[] };
  readonly services: {
    readonly commandsFor?: (op: string) => readonly string[];
    readonly environment: {
      select(names: readonly string[]): Readonly<Record<string, string>>;
      readonly nodeExecutable?: string;
      isAbsolute(path: string): boolean;
      readonly packageRoot?: string;
      readonly platform?: NodeJS.Platform;
    };
  };
}

function detected({ config, services }: DetectCall): Adapter | undefined {
  const matches = config.adapters.filter((adapter) =>
    Object.values(services.environment.select(adapter.detect)).some(
      (value) => value.length > 0,
    ),
  );
  const remaining = matches.filter(
    (adapter) =>
      !matches.some(
        (other) => other !== adapter && other.over?.includes(adapter.id),
      ),
  );
  if (remaining.length !== 1) return undefined;
  const winner = remaining[0]!;
  const fallback = winner.over
    ?.map((id) => matches.find((adapter) => adapter.id === id))
    .find((adapter) => adapter !== undefined);
  return { ...fallback, ...winner };
}
const ROUTE_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "FORGE_MODELS_MJS",
];
const ROUTE_TIMEOUT_MS = 4000;
const ROUTE_OUTPUT_BYTES = 65536;

type RouteCall = DetectCall & {
  readonly input: {
    readonly role: string;
    readonly project: string;
    readonly size?: "small" | "normal" | "hard";
    readonly explicit?: readonly string[];
  };
  readonly services: DetectCall["services"] & {
    readonly process: ProcessPort & { readonly cwd: string };
  };
  readonly signal?: AbortSignal;
};

type RouteResult = Readonly<Record<string, unknown>>;

function routeFailure(
  code: "ROUTE_UNAVAILABLE" | "ROUTE_INVALID",
  message: string,
  observed: Readonly<Record<string, unknown>>,
): never {
  const { redactDiagnosticPaths } =
    require("../../contract/rooted-paths.ts") as typeof import("../../contract/rooted-paths.ts");
  fail(code, message, {
    observed: Object.fromEntries(
      Object.entries(observed).map(([key, value]) => [
        key,
        typeof value === "string" ? redactDiagnosticPaths(value) : value,
      ]),
    ),
  });
}

function processError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function routeGet({ input, services, signal }: RouteCall) {
  const env = services.environment.select(ROUTE_ENV);
  const { envValue } =
    require("../../contract/env-value.ts") as typeof import("../../contract/env-value.ts");
  const models = envValue(
    env,
    "FORGE_MODELS_MJS",
    services.environment.platform,
  );
  if (models === undefined)
    routeFailure(
      "ROUTE_UNAVAILABLE",
      "Set FORGE_MODELS_MJS to the absolute path of a routing script",
      {},
    );
  if (!services.environment.isAbsolute(models))
    routeFailure(
      "ROUTE_UNAVAILABLE",
      "Catalog path must be an absolute path for this platform",
      {},
    );
  const path = services.environment.nodeExecutable;
  if (!path)
    routeFailure("ROUTE_UNAVAILABLE", "Node.js is unavailable for routing", {});
  const node = { kind: "resolved", path } as const;
  const args = [
    models,
    "route",
    input.role,
    "--project",
    input.project,
    ...(input.size === undefined ? [] : ["--size", input.size]),
    ...(input.explicit ?? []).flatMap((id) => ["--explicit", id]),
    "--json",
  ];
  let ran: Awaited<ReturnType<ProcessPort["run"]>>;
  try {
    ran = await services.process.run(node, args, {
      cwd: services.process.cwd,
      env,
      timeoutMs: ROUTE_TIMEOUT_MS,
      maxOutputBytes: ROUTE_OUTPUT_BYTES,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    routeFailure("ROUTE_UNAVAILABLE", "models.mjs could not be started", {
      stderr: "",
      error: processError(error),
    });
  }
  const observed = {
    stderr: ran.stderr,
    exitCode: ran.exitCode,
    signal: ran.signal,
    timedOut: ran.timedOut,
    truncated: ran.truncated,
  };
  if (
    ran.exitCode !== 0 ||
    ran.signal !== null ||
    ran.timedOut ||
    ran.truncated
  )
    routeFailure(
      "ROUTE_UNAVAILABLE",
      "models.mjs route did not complete successfully",
      observed,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    routeFailure("ROUTE_INVALID", "models.mjs stdout is not valid JSON", {
      ...observed,
      stdout: ran.stdout,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    routeFailure("ROUTE_INVALID", "models.mjs stdout is not a JSON object", {
      ...observed,
      stdout: ran.stdout,
    });
  const result = parsed as RouteResult;
  const quota = result.quota as RouteResult | undefined;
  const rows = (value: unknown): RouteResult[] =>
    Array.isArray(value)
      ? value.filter(
          (row: unknown): row is RouteResult =>
            row !== null && typeof row === "object" && !Array.isArray(row),
        )
      : [];
  const candidates = rows(quota?.candidates);
  const targets = [result, ...rows(result.fallbacks)];
  const missing = targets.filter((target) => {
    if (typeof target?.model !== "string") return false;
    const matches = candidates.filter(
      (row) =>
        row.model === target.model &&
        (row.providerInstanceId !== undefined
          ? row.providerInstanceId === target.providerInstanceId
          : (row.provider === undefined ||
              target.provider === undefined ||
              row.provider === target.provider) &&
            targets.filter(
              (item) =>
                item.model === target.model &&
                (row.provider === undefined ||
                  item.provider === undefined ||
                  item.provider === row.provider),
            ).length === 1),
    );
    return (
      matches.length !== 1 ||
      !["normal", "hot", "surplus", "exhausted"].some(
        (state) => state === matches[0]?.state,
      )
    );
  });
  return {
    ...result,
    chosenWithoutUsage: missing.includes(result),
    unknownCandidates: missing.map(({ providerInstanceId, model }) => ({
      providerInstanceId,
      model,
    })),
  };
}

type AgentCall = DetectCall & {
  readonly input: {
    readonly pr?: number;
    readonly done?: boolean;
    readonly sweep?: boolean;
    readonly fallback?: boolean;
    readonly id?: string;
  };
};

module.exports = {
  "route.get": routeGet,
  "agent.wait"(call: AgentCall) {
    const { input } = call;
    const watch = !input.fallback && detected(call)?.prWatch;
    const kind =
      watch === "t3-tool" || watch === "monitor" ? watch : "gh-checks";
    const steps =
      kind === "monitor"
        ? input.done || input.sweep
          ? []
          : [
              `Start Monitor with ${JSON.stringify({
                timeout_ms: 1800000,
                description: `PR #${input.pr}: checks, threads, conflicts`,
                command: `n=${input.pr}; since=\${FORGE_MONITOR_SINCE:-}; fails=\${FORGE_MONITOR_FAILS:-0}
case "$fails" in ''|*[!0-9]*|?????*) fails=0;; esac
while [ "\${fails#0}" != "$fails" ]; do fails=\${fails#0}; done
fails=\${fails:-0}
interval=\${FORGE_MONITOR_INTERVAL:-60}; duration=\${FORGE_MONITOR_DURATION:-1740}
limit=\${FORGE_MONITOR_FAILURE_LIMIT:-15}
stop=$(( $(date +%s) + duration ))
while [ "$(date +%s)" -lt "$stop" ]; do
  set --
  [ -n "$since" ] && set -- --since "$since"
  if line=$(forge pr state "$n" "$@" 2>/dev/null); then
    fails=0
    if [ -n "$line" ]; then
      printf '%s\\n' "$line"
      since=$(printf '%s' "$line" | sed -n 's/.*"next":"\\([^"]*\\)".*/\\1/p')
      case "$line" in *'"end":true'*) exit 0;; esac
    fi
  else
    fails=$((fails + 1))
    if [ "$fails" -ge "$limit" ]; then
      printf '{"pr":%s,"kind":"unreadable","fails":%s,"next":"%s"}\\n' "$n" "$fails" "$since"
      exit 0
    fi
  fi
  wait=$interval
  remaining=$((stop - $(date +%s)))
  [ "$remaining" -le 0 ] && break
  [ "$wait" -gt "$remaining" ] && wait=$remaining
  sleep "$wait"
done
printf '{"pr":%s,"kind":"rearm","next":"%s","fails":%s}\\n' "$n" "$since" "$fails"`,
              })}`,
            ]
        : kind === "gh-checks"
          ? input.done || input.sweep
            ? []
            : [`gh pr checks ${input.pr} --watch --fail-fast --interval 60`]
          : input.sweep
            ? ["list_thread_pull_requests"]
            : input.done
              ? [`unwatch_pull_request with the linked PR ${input.pr} identity`]
              : [
                  `gh pr view ${input.pr} --json url`,
                  "link_pull_request with the URL from stdout's url field",
                  `watch_pull_request with the linked PR ${input.pr} identity`,
                ];
    const then =
      input.sweep && kind === "t3-tool"
        ? "Session resumed: run forge agent wait <n> --done for each merged or closed PR; then read fresh state without re-arming watches."
        : input.done || input.sweep
          ? "Finish cleanup after following these steps."
          : kind === "t3-tool"
            ? `End the turn; T3 wakes this thread on PR events. On wake run forge pr state ${input.pr} for fresh state and act. Only if the harness reports it stopped watching the PR, run forge agent wait ${input.pr} once more and do its steps.`
            : kind === "monitor"
              ? `Reuse the running Monitor for this PR during fixes and after pushes; do not start a duplicate. On news run forge pr state ${input.pr} for fresh state and act. On rearm or Monitor timeout, start the same command with FORGE_MONITOR_SINCE set to the last next token received (empty if none). Carry the last fails value in FORGE_MONITOR_FAILS only from a rearm line of the same PR's continuous watch. After unreadable (15 failed polls), check access before re-arming with FORGE_MONITOR_FAILS=0. After a Monitor timeout, or for any fresh watch, use FORGE_MONITOR_FAILS=0. FORGE_MONITOR_INTERVAL and FORGE_MONITOR_DURATION override seconds for tests; defaults are 60 and 1740. FORGE_MONITOR_FAILURE_LIMIT overrides 15 for tests.`
              : `Run the command in the foreground; then run forge pr state ${input.pr} for fresh state and act. Run forge agent wait ${input.pr} again after each push; a new head needs a new wait.`;
    return { kind, steps, then };
  },
  "agent.guard"(call: AgentCall) {
    const adapter = call.input.id
      ? call.config.adapters.find(({ id }) => id === call.input.id)
      : detected(call);
    if (!adapter)
      fail(
        "INPUT_INVALID",
        call.input.id
          ? `Unknown agent ${call.input.id}; name one: ${call.config.adapters.map(({ id }) => id).join(", ")}`
          : `no agent detected; name one: ${call.config.adapters.map(({ id }) => id).join(", ")}`,
      );
    const guard = adapter.guard?.kind === "hook" ? adapter.guard : undefined;
    const memory = adapter.memory?.kind === "hook" ? adapter.memory : undefined;
    if (!guard && !memory)
      return {
        instruction: `Warning: no done-claim guard for ${adapter.id}, and no command guard; configure memory startup in the underlying harness with ${call.services.commandsFor?.("agent.guard")[0] ?? "forge agent guard"} <harness>; otherwise run ${call.services.commandsFor?.("memory.rules")[0] ?? "forge memory rules"} at session start.`,
      };
    if (guard && memory && guard.file !== memory.file)
      fail(
        "INPUT_INVALID",
        "memory.file and guard.file differ; use one file for both",
      );
    if (guard) {
      if (guard.stop === guard.command)
        fail("INPUT_INVALID", "Stop and command hook events must differ");
      if (guard.output)
        for (const field of ["stop", "command"] as const) {
          const event = guard[field];
          if (
            event === "PostToolUse" ||
            (guard.output === "claude" && event === "PostToolUseFailure")
          )
            fail(
              "INPUT_INVALID",
              `Output hook event ${event} conflicts with guard.${field}; move guard.${field} to another event or drop guard.output`,
            );
        }
    }
    const root = call.services.environment.packageRoot;
    if (!root)
      fail("PROVIDER_MISSING", "Installed package root is unavailable");
    const windows = call.services.environment.platform === "win32";
    const rootPath = (windows ? root.replaceAll("\\", "/") : root).replace(
      /\/$/,
      "",
    );
    const companion = (rel: string) => {
      const path = `${rootPath}/templates/delivery/${rel}`;
      const unsupported = path.match(/[\\$`"'%!\r\n\0]/)?.[0];
      if (unsupported)
        fail("INPUT_INVALID", `Unsupported path character ${unsupported}`);
      return `node "${path}"`;
    };
    const hooks: Record<
      string,
      {
        matcher?: string;
        hooks: { type: string; command: string; timeout?: number }[];
      }[]
    > = {};
    const add = (
      event: string,
      group: {
        matcher?: string;
        hooks: { type: string; command: string; timeout?: number }[];
      },
    ) => {
      (hooks[event] ??= []).push(group);
    };
    if (guard) {
      add(guard.stop, {
        hooks: [
          {
            type: "command",
            command: companion("skills/forge-build/done-claim.mjs"),
          },
        ],
      });
      add(guard.command, {
        matcher: "Bash",
        hooks: [{ type: "command", command: companion("harness/guard.mjs") }],
      });
      if (guard.output) {
        const outputHook = {
          type: "command",
          command: `${companion("harness/output-guard.mjs")} ${guard.output}`,
        };
        add("PostToolUse", { hooks: [outputHook] });
        if (guard.output === "claude")
          add("PostToolUseFailure", { hooks: [outputHook] });
      }
    }
    if (memory) {
      add(memory.start, {
        hooks: [
          {
            type: "command",
            command: companion("harness/memory-start.mjs"),
            timeout: 20,
          },
        ],
      });
    }
    return {
      file: guard?.file ?? memory?.file,
      instruction: guard
        ? `Merge these hooks entries into ${guard.file}, preserving existing settings and hooks.`
        : `Merge this hooks entry into ${memory?.file}, preserving existing settings and hooks.`,
      config: { hooks },
    };
  },
};
