import { createMcpHandlers } from "../surface/mcp.ts";
import { delivery } from "./write-delivery.ts";
import { dispatch, type CallOptions } from "../surface/dispatch.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { mcpToolName } from "../contract/naming.ts";
import { mcpGuide } from "../contract/mcp-guide.ts";
import { isAgentCallable, selectMcpTools } from "../contract/mcp.ts";
import { pathIsDirectory } from "../adapters/store-sqlite/file-ops.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeProjectPathProbe } from "../adapters/fs/project-files.ts";
import type { Unavailable } from "../generated/types.ts";
import type {
  McpServeOptions,
  McpTransportPort,
} from "../ports/mcp-transport.ts";
import type { Assembly } from "./index.ts";
import { randomUUID } from "node:crypto";
import {
  createAssembly,
  localContext,
  localDevices,
  localSession,
} from "./index.ts";
import { StateUnavailable } from "./state.ts";
import { localIdentityResolver } from "./identity.ts";
import { belongsToReport, isReportFiling, REPORT_OP } from "./reports.ts";
import { createProjectContextResources } from "./context-resources.ts";
import { createMcpPrompts } from "./mcp-prompts.ts";

export const COMPACT_MCP_OPERATIONS: readonly string[] = [
  "issue.orient",
  "issue.preflight",
  "issue.comment",
  "issue.claim",
  "issue.renew",
  "issue.release",
  "issue.close",
  "memory.add",
];

/** Hidden, unadmitted names still reach the same runtime refusal through direct MCP calls. */
function providers(assembly: Assembly, options: McpServeOptions) {
  return {
    async prepare(): Promise<
      | { ok: false; unavailable: Unavailable }
      | { ok: true; value: McpServeOptions }
    > {
      try {
        void assembly.exposure;
      } catch (error) {
        if (!(error instanceof ForgeFailure)) throw error;
        return {
          ok: false,
          unavailable: {
            kind: "unavailable",
            reason: error.message,
            remedy: error.error.repair ?? "Check the project config.",
          },
        };
      }
      try {
        await assembly.withTrust(() => undefined);
      } catch (error) {
        return {
          ok: false,
          unavailable:
            error instanceof StateUnavailable
              ? error.unavailable
              : {
                  kind: "unavailable",
                  reason:
                    error instanceof Error
                      ? error.message
                      : "Trust preparation failed",
                  remedy: "Check that the local trust store is readable.",
                },
        };
      }
      const context = localContext(
        assembly,
        { kind: "agent", id: "mcp" },
        localSession(`mcp-${randomUUID()}`),
      );
      const resolveContext = localIdentityResolver(
        assembly.deviceRoot,
        { ...process.env },
        process.stdin.isTTY === true,
      );
      const onReportFailure: NonNullable<CallOptions["onReportFailure"]> = (
        failure,
      ) => {
        if (
          failure.kind !== "missing" &&
          !belongsToReport(assembly.mcpCatalog, failure.op)
        )
          assembly.reportCapture.capture(failure, "mcp");
      };
      const pending = new WeakMap<object, () => Promise<void>>();
      const enabled = process.env.FORGE_MCP_BATCH === "1";
      const buildRequest = () => {
        const metadata = assembly.mcpMetadata();
        const { candidates, exposure, revision } = metadata;
        const catalog = { ...assembly.mcpCatalog, list: () => candidates };
        const options = {
          context,
          resolveContext,
          onReportFailure,
          captureSilentNouns: [REPORT_OP.split(".")[0]!],
          compactOperations: COMPACT_MCP_OPERATIONS,
        };
        const reads = enabled
          ? createMcpHandlers(catalog, { ...exposure, readOnly: true }, options)
          : undefined;
        const handlers = createMcpHandlers(catalog, exposure, {
          ...options,
          ...(reads
            ? {
                batch: {
                  pending,
                  callTool: (...args) => reads.callTool(...args),
                },
              }
            : {}),
        });
        return { revision, candidates, catalog, exposure, handlers };
      };
      let cachedRequest: ReturnType<typeof buildRequest> | undefined;
      const request = () => {
        void assembly.reportCapture.ingest("mcp");
        const revision = assembly.mcpSetupRevision();
        if (
          cachedRequest !== undefined &&
          revision !== undefined &&
          cachedRequest.revision === revision
        )
          return cachedRequest;
        const built = buildRequest();
        cachedRequest =
          revision !== undefined && built.revision === revision
            ? built
            : undefined;
        return built;
      };
      const issueShowOperation = () =>
        assembly.mcpCatalog
          .list()
          .find(
            (entry) =>
              entry.blockId === "forge/work" &&
              entry.declaredOp === "issue.show",
          )?.op;
      const issueSpelling = async (spelling: string) =>
        assembly.withTrust(async () => {
          const op = issueShowOperation();
          if (op === undefined) return undefined;
          const answer = await dispatch(
            assembly.catalog,
            op,
            { id: spelling },
            { caller: "agent", context, resolveContext, readOnly: true },
          );
          if (!answer.ok) throw new ForgeFailure(answer.error);
          const { orientItemFromShow } = await import("./issue-orient.ts");
          return orientItemFromShow(answer.result)?.id;
        });
      const instructions = () => {
        const { candidates, exposure, handlers } = request();
        const listed = new Set(handlers.listTools().map((tool) => tool.name));
        const toolFor = (op: string) => {
          const name = mcpToolName(op, exposure.toolPrefix);
          return name !== undefined && listed.has(name) ? name : undefined;
        };
        const keyedWrites = candidates.some(
          (entry) =>
            entry.declaration.retryKey === true &&
            exposure.readOnly !== true &&
            toolFor(entry.op) !== undefined,
        );
        return mcpGuide({
          orientTool: toolFor("issue.orient"),
          orientAndClaimTool: toolFor("cloud.orient-and-claim"),
          contextOrientTemplate: "forge-context://orient/{issue}",
          routeTool: toolFor("route.get"),
          keyedWrites,
          skills: assembly.mcpSkills !== undefined,
          promptFetch: orient.served()
            ? "prompts/get orient {issue}"
            : undefined,
          hosted: false,
          multiProject: false,
        });
      };
      const orientOperation = () => {
        const { candidates, exposure, handlers } = request();
        const listed = new Set(handlers.listTools().map((tool) => tool.name));
        return candidates.find((entry) => {
          const name = mcpToolName(entry.op, exposure.toolPrefix);
          return (
            entry.blockId === "forge/work" &&
            entry.declaredOp === "issue.orient" &&
            name !== undefined &&
            listed.has(name)
          );
        })?.op;
      };
      const orient = {
        served: () => orientOperation() !== undefined,
        run: async (issue: string) => {
          const op = orientOperation();
          if (op === undefined) throw new Error("Unknown prompt.");
          const answer = await dispatch(
            assembly.catalog,
            op,
            { id: issue },
            { caller: "agent", context, resolveContext, readOnly: true },
          );
          if (!answer.ok) throw new ForgeFailure(answer.error);
          return answer.result;
        },
      };
      const { prompts, initialInstructions } = await assembly.withTrust(
        async () => {
          const created = await createMcpPrompts({
            skills: assembly.mcpSkills,
            orient,
          });
          return { prompts: created, initialInstructions: instructions() };
        },
      );
      const value: McpServeOptions = {
        ...options,
        takeConfirmation: (result) => pending.get(result),
        instructions: () => initialInstructions,
        skills: assembly.mcpSkills,
        contextDocs: createProjectContextResources(
          assembly.root,
          issueSpelling,
        ),
        prompts: {
          list: () => assembly.withTrust(() => prompts.list()),
          get: (name, args) =>
            assembly.withTrust(() => prompts.get(name, args)),
        },
        handlers: {
          listTools: () =>
            assembly.withTrust(() =>
              assembly.warmCall(() => {
                const tools = request().handlers.listTools();
                return enabled
                  ? tools.map(({ title: _title, ...rest }) => rest)
                  : tools;
              }),
            ),
          async callTool(name, args, signal) {
            const waiting: (() => Promise<void>)[] = [];
            const invoke = () =>
              assembly.withTrust(() =>
                assembly.warmCall(async () => {
                  const { candidates, catalog, exposure, handlers } = request();
                  const result = await handlers.callTool(name, args, signal);
                  if (result !== undefined) return result;
                  const compact = exposure.profile === "compact";
                  const reachable = new Set(
                    selectMcpTools(
                      candidates.map((entry) => ({ ...entry, admitted: true })),
                      { ...exposure, budget: 0 },
                    ).overflow,
                  );
                  const allowed = (entry: (typeof candidates)[number]) =>
                    compact
                      ? COMPACT_MCP_OPERATIONS.includes(
                          entry.declaredOp ?? entry.op,
                        )
                      : reachable.has(entry.op);
                  const named = (entry: (typeof candidates)[number]) =>
                    isAgentCallable(entry.declaration) &&
                    mcpToolName(entry.op, exposure.toolPrefix) === name;
                  const exactReadOnlyReport = (
                    entry: (typeof candidates)[number],
                  ) =>
                    entry.admitted &&
                    exposure.readOnly === true &&
                    exposure.expose?.includes(entry.op) === true &&
                    isReportFiling(entry);
                  const candidate =
                    candidates.find(
                      (entry) =>
                        !entry.admitted &&
                        allowed(entry) &&
                        (!exposure.readOnly ||
                          entry.declaration.effects.length === 0) &&
                        named(entry),
                    ) ??
                    (compact
                      ? undefined
                      : candidates.find(
                          (entry) => exactReadOnlyReport(entry) && named(entry),
                        ));
                  return candidate === undefined
                    ? undefined
                    : dispatch(catalog, candidate.op, args, {
                        caller: "agent",
                        context,
                        resolveContext,
                        onReportFailure,
                        captureSilentNouns: [REPORT_OP.split(".")[0]!],
                        ...(signal === undefined ? {} : { signal }),
                        ...(exposure.readOnly === undefined
                          ? {}
                          : { readOnly: exposure.readOnly }),
                      });
                }),
              );
            const answer = await delivery.run(waiting, invoke);
            if (answer?.ok && waiting.length)
              pending.set(answer, async () => {
                for (const confirm of waiting) await confirm();
              });
            return answer;
          },
        },
      };
      return { ok: true, value };
    },
  };
}

function localDirectory(uri: string) {
  try {
    if (!/^file:\/\//i.test(uri)) return;
    const url = new URL(uri);
    if (url.host || url.pathname.startsWith("//")) return;
    const root = nodeProjectPathProbe(fileURLToPath(url)).realRoot();
    if (root && pathIsDirectory(root)) return root;
  } catch {
    return;
  }
}

export function assemblyMcp(
  assembly: Assembly,
  discoverRoots = false,
): McpTransportPort {
  return {
    async open(options) {
      const start = await providers(assembly, options).prepare();
      if (!start.ok) return start;
      const { createMcpTransport } =
        await import("../adapters/mcp-transport/index.ts");
      const initial = start.value;
      if (
        !discoverRoots ||
        nodeProjectPathProbe(assembly.root).realPath(
          join(".forge", "config.yaml"),
        )
      )
        return createMcpTransport().open(initial);
      let selected: Assembly | undefined;
      const ready = Promise.withResolvers<McpServeOptions>();
      const bind = async (uri: string | undefined, reason: string) => {
        const root = uri && localDirectory(uri);
        if (!root) {
          process.stderr.write(
            `Forge MCP: ${reason} Using the start folder.\n`,
          );
          return initial;
        }
        selected = await createAssembly({
          root,
          deviceRoot: assembly.deviceRoot,
          connectDevice: localDevices(assembly.deviceRoot),
          singleFlight: false,
        });
        const result = await providers(selected, options).prepare();
        if (!result.ok) throw new Error("Project preparation failed.");
        return result.value;
      };
      let selectedOptions: McpServeOptions | undefined;
      const project = ready.promise.then((value) => {
        selectedOptions = value;
        return value;
      });
      void project.catch(() => undefined);
      const opened = await createMcpTransport((uri, reason) =>
        ready.resolve(bind(uri, reason)),
      ).open({
        ...initial,
        takeConfirmation: (result) =>
          (selectedOptions ?? initial).takeConfirmation?.(result),
        handlers: {
          listTools: async () => (await project).handlers.listTools(),
          callTool: async (...args) =>
            (await project).handlers.callTool(...args),
        },
        prompts: {
          list: async () => (await project).prompts!.list(),
          get: async (...args) => (await project).prompts!.get(...args),
        },
        skills: {
          catalog: async () => (await project).skills!.catalog(),
          manifests: async (uri) => (await project).skills!.manifests(uri),
        },
        contextDocs: {
          list: async () => (await project).contextDocs!.list(),
          read: async (uri) => (await project).contextDocs!.read(uri),
        },
      });
      if (!opened.ok) return opened;
      let closing: Promise<void> | undefined;
      const close = async () => {
        ready.resolve(initial);
        try {
          await opened.handle.close();
        } finally {
          await project.catch(() => undefined);
          await selected?.close();
        }
      };
      return {
        ok: true,
        handle: { ...opened.handle, close: () => (closing ??= close()) },
      };
    },
  };
}
