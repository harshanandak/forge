import type { HubCore } from "../contract/core.ts";
import { LIMITS } from "../contract/mcp.ts";
import type { CoreContext } from "./core.ts";
import { delivery, refused } from "./inbox.ts";

type Waiter = {
  person: string;
  session: string;
  tokenId: string;
  signal: AbortSignal;
  project?: string;
  wake: () => void;
};

export function createWaiters(isTokenCurrent: (tokenId: string) => boolean) {
  const pending = new Set<Waiter>();
  const canDeliver = (waiter: Waiter) =>
    !waiter.signal.aborted && isTokenCurrent(waiter.tokenId);
  return {
    pending,
    isParked(sessionId: string) {
      for (const waiter of pending)
        if (waiter.session === sessionId && canDeliver(waiter)) return true;
      return false;
    },
    wake(person: string, project: string, session?: string) {
      let hasEligibleWaiter = false;
      for (const waiter of pending) {
        if (
          waiter.person !== person ||
          (session === undefined
            ? waiter.project !== undefined && waiter.project !== project
            : waiter.session !== session)
        )
          continue;
        waiter.wake();
        hasEligibleWaiter ||= canDeliver(waiter);
      }
      return hasEligibleWaiter;
    },
  };
}

export function createWait(ctx: CoreContext): HubCore["wait"] {
  return async (caller, input, signal) => {
    const timeout = input.timeoutMs ?? LIMITS.waitDefaultMs;
    if (
      !Number.isInteger(timeout) ||
      timeout < LIMITS.waitMinMs ||
      timeout > LIMITS.waitMaxMs
    )
      return refused("INPUT_INVALID", "/timeoutMs");
    const end = performance.now() + timeout;
    for (;;) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      const project = ctx.store.sessions.session(input.sessionId)?.projectId;
      const waiter: Waiter = {
        person: caller.person.personId,
        session: input.sessionId,
        tokenId: caller.tokenId,
        signal,
        wake,
        ...(project === undefined ? {} : { project }),
      };
      try {
        const expired = performance.now() >= end;
        const result = delivery(ctx, caller, input, {
          token: true,
          signal,
          deferEmpty: !expired,
        });
        if (!result.ok) return result;
        const { items, answers, mode } = result.value;
        const ready = items.length > 0 || answers.length > 0;
        if (ready)
          return { ok: true, value: { status: "ready", items, answers, mode } };
        const pending = {
          ok: true,
          value: { status: "pending", items, answers, mode },
        } as const;
        if (signal.aborted || expired) return pending;
        const timer = setTimeout(wake, end - performance.now());
        signal.addEventListener("abort", wake, { once: true });
        ctx.waiters.pending.add(waiter);
        try {
          await promise;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
        }
        if (signal.aborted) return pending;
      } finally {
        ctx.waiters.pending.delete(waiter);
      }
    }
  };
}
