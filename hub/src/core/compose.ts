import type { CreateHubCore } from "../contract/runtime.ts";
import { recoverAgentPosts } from "./agent-posts.ts";
import { createCli } from "./cli.ts";
import { createCoreBase, createCoreContext } from "./core.ts";
import { createEffectWorker } from "./effects.ts";
import { postPendingPrompts } from "./holds.ts";
import { createReport } from "./report.ts";
import { recoverReplyIntents, startT3Readers } from "./replies.ts";
import { createHostReply } from "./reply.ts";
import { createStop } from "./stop.ts";

export const createHubCore: CreateHubCore = (deps) => {
  const ctx = createCoreContext(deps, false);
  const { chat } = ctx;
  const telegram = deps.config.chat?.adapter === "telegram";
  const worker = createEffectWorker(ctx);
  const stop = createStop(ctx, createHostReply(ctx));
  let running = false;
  let closed = false;
  let chatAttempted = false;
  let stopReaders: (() => Promise<void>) | undefined;
  let chatStartup: Promise<void> | undefined;
  let startup: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const stopStarting = Promise.withResolvers<void>();

  function drainEffects(): Promise<void> {
    return running && !closed ? worker.drain() : Promise.resolve();
  }

  const base = createCoreBase(ctx, {
    kickEffects() {
      void drainEffects().catch(() => deps.log.warn("effect_drain_failed"));
    },
  });

  function stopResources(): Promise<void> {
    if (cleanup) return cleanup;
    const dispose = async () => {
      try {
        await stopReaders?.();
        if (chatAttempted) await chat?.stop();
      } finally {
        await worker.close();
      }
    };
    if (!telegram) return (cleanup = Promise.resolve().then(dispose));
    const stopped = Promise.withResolvers<void>();
    cleanup = stopped.promise;
    void dispose().then(stopped.resolve, stopped.reject);
    return cleanup;
  }

  function start(): Promise<void> {
    if (closed) return Promise.reject(new Error("Hub core is closed"));
    return (startup ??= Promise.resolve()
      .then(async () => {
        if (closed) return;
        worker.prepare();
        if (chat && !telegram)
          deps.db.exec(
            "UPDATE message_holds SET prompt_state='pending' WHERE state='held' AND prompt_state='posting'",
          );
        if (chat) {
          if (!telegram) recoverAgentPosts(ctx);
          chatStartup = Promise.resolve().then(async () => {
            if (closed) return;
            chatAttempted = true;
            await chat.start(base.chatHandlers);
            if (!closed && !telegram) {
              await recoverReplyIntents(ctx);
              if (!closed) await postPendingPrompts(ctx);
            }
          });
          await chatStartup;
        }
        if (closed) return;
        await Promise.race([
          worker.start({ retainClaimOnFailure: true }),
          stopStarting.promise,
        ]);
        if (!closed) {
          running = true;
          if (chat && !telegram && deps.t3)
            stopReaders = startT3Readers(ctx, deps.t3);
        }
      })
      .catch(async (error: unknown) => {
        closed = true;
        try {
          await stopResources();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Hub startup and cleanup failed",
            { cause: cleanupError },
          );
        }
        throw error;
      }));
  }

  function close(): Promise<void> {
    closed = true;
    stopStarting.resolve();
    if (telegram) return (closing ??= stopResources());
    return (closing ??= Promise.resolve(chatStartup)
      .catch(() => undefined)
      .then(stopResources));
  }

  return {
    ...base,
    ...createCli(ctx),
    report: createReport(ctx, { ...worker, drain: drainEffects }),
    async hookStop(...args) {
      if (startup && !running) await startup;
      return stop(...args);
    },
    start,
    close,
  };
};
