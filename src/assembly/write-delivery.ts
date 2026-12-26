import { AsyncLocalStorage } from "node:async_hooks";

type Confirm = () => Promise<void>;
export const delivery: AsyncLocalStorage<Confirm[]> = new AsyncLocalStorage<
  Confirm[]
>();

export async function confirmWrite(clear: Confirm): Promise<void> {
  const waiting = delivery.getStore();
  if (waiting) waiting.push(clear);
  else await clear();
}
