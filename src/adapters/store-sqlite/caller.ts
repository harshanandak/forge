import { tmpdir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";

interface StoreCaller {
  busy?: boolean;
  readonly temp: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}
export const storeCaller: AsyncLocalStorage<StoreCaller> =
  new AsyncLocalStorage();

export const storeRoot = (): string =>
  storeCaller.getStore()?.cwd ?? process.cwd();
export const storeEnvironment = (): NodeJS.ProcessEnv =>
  storeCaller.getStore()?.env ?? process.env;

export const storeTemp = (): string => storeCaller.getStore()?.temp ?? tmpdir();

export function storeTimeout(ms = 5000): number {
  return storeCaller.getStore() ? Math.min(ms, 250) : ms;
}

export function recordContention(error: unknown): void {
  const caller = storeCaller.getStore();
  if (!caller || !error || typeof error !== "object") return;
  const { code, errcode, errno } = error as NodeJS.ErrnoException & {
    errcode?: number;
  };
  const primary = (errcode ?? errno ?? 0) & 255;
  if (
    primary === 5 ||
    primary === 6 ||
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED"
  )
    caller.busy = true;
}
