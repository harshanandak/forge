import { tmpdir } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";

interface StoreCaller {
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
